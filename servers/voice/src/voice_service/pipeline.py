"""Pipecat audio loop: VAD, ASR, hub dialogue, TTS. No LLM, tasks or history."""
import asyncio
import json
import logging
import os

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.processors.audio.vad_processor import VADProcessor
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    UserStartedSpeakingFrame,
    ErrorFrame,
    TranscriptionFrame,
    AggregatedTextFrame,
    LLMFullResponseStartFrame,
    LLMFullResponseEndFrame,
    TextFrame,
    TTSSpeakFrame,
    StartFrame,
    TTSAudioRawFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker, PipelineParams

from pipecat.processors.frame_processor import FrameProcessor, FrameDirection
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport


import httpx

from .providers import create_stt, StreamingPCMService, required



class VoiceTranscripts(FrameProcessor):
    def __init__(self, connection, identity):
        super().__init__()
        self.connection = connection
        self.identity = identity

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and frame.text.strip():
            logging.getLogger(__name__).info("voice_transcript role=user chars=%d", len(frame.text))
            self.connection.send_app_message({"type": "transcript", "role": "user", "text": frame.text[:6000]})
        await self.push_frame(frame, direction)


class Greeting(FrameProcessor):
    def __init__(self, text: str):
        super().__init__()
        self.text = text
        self.sent = False

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame):
            # StartFrame must reach the output transport before TTS audio. If
            # TTSSpeakFrame goes first, its audio is emitted before the WebRTC
            # media sender exists and is silently dropped.
            await self.push_frame(frame, direction)
            if not self.sent and self.text:
                self.sent = True
                async def greet():
                    await asyncio.sleep(2)
                    await self.push_frame(TTSSpeakFrame(self.text), direction)
                asyncio.create_task(greet())
            return
        await self.push_frame(frame, direction)


class VoiceStates(FrameProcessor):
    def __init__(self, connection):
        super().__init__()
        self.connection = connection

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, ErrorFrame):
            self.connection.send_app_message({"type": "voice", "state": "warning", "message": "这次语音处理失败，可以继续说话或让我再说一次"})
        elif direction == FrameDirection.DOWNSTREAM:
            if type(frame) is AggregatedTextFrame and frame.will_be_spoken and frame.text.strip():
                self.connection.send_app_message({"type": "transcript", "role": "assistant", "text": frame.text[:6000]})
            elif isinstance(frame, UserStartedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "listening", "event": "user_started"})
            elif isinstance(frame, BotStartedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "speaking", "event": "bot_started"})
            elif isinstance(frame, BotStoppedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "listening", "event": "bot_stopped"})
        await self.push_frame(frame, direction)


class HubDialogue(FrameProcessor):
    """The only dialogue boundary in voice: forward ASR text to agent-hub, speak its reply."""

    def __init__(self, connection, hub_url: str, hub_token: str, agent: str | None = None):
        super().__init__()
        self.connection = connection
        self.hub_url = hub_url.rstrip("/")
        self.hub_token = hub_token
        self.agent = agent

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and frame.text.strip():
            self.connection.send_app_message({"type": "voice", "state": "thinking"})
            started = False
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(10, read=None), trust_env=False) as client:
                    async with client.stream(
                        "POST", f"{self.hub_url}/api/voice/turn",
                        headers={"Authorization": f"Bearer {self.hub_token}"},
                        json={"text": frame.text, "agent": self.agent, "stream": True},
                    ) as response:
                        response.raise_for_status()
                        complete = False
                        if response.headers.get("content-type", "").startswith("application/x-ndjson"):
                            async for line in response.aiter_lines():
                                if not line.strip():
                                    continue
                                event = json.loads(line)
                                if event.get("type") == "error":
                                    raise RuntimeError("hub stream failed")
                                text = str(event.get("text", ""))
                                if event.get("type") == "done":
                                    complete = True
                                    if started:
                                        continue
                                elif event.get("type") != "delta":
                                    continue
                                if text.strip():
                                    if not started:
                                        await self.push_frame(LLMFullResponseStartFrame(), direction)
                                        started = True
                                    await self.push_frame(TextFrame(text=text), direction)
                            if not complete:
                                raise RuntimeError("hub stream incomplete")
                        else:
                            # Older hubs can still return the complete JSON reply.
                            answer = str(json.loads(await response.aread()).get("text", "")).strip()
                            if answer:
                                await self.push_frame(LLMFullResponseStartFrame(), direction)
                                started = True
                                await self.push_frame(TextFrame(text=answer), direction)
            except Exception as error:
                logging.getLogger("uvicorn.error").warning(
                    "voice_turn_failed exception=%s status=%s",
                    type(error).__name__, getattr(getattr(error, "response", None), "status_code", None),
                )
                self.connection.send_app_message({
                    "type": "voice", "state": "warning", "message": "这次语音回复中断，可以继续说话",
                })
            finally:
                if started:
                    await self.push_frame(LLMFullResponseEndFrame(), direction)
            return
        await self.push_frame(frame, direction)


def build_transport_only(connection):
    """Keep the WebRTC call alive when ASR/LLM/TTS providers are not configured."""
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True, audio_in_sample_rate=16000, audio_out_sample_rate=24000))
    worker = PipelineWorker(
        Pipeline([transport.input(), transport.output()]),
        enable_rtvi=False,
        idle_timeout_secs=None,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
    )

    @transport.event_handler("on_client_disconnected")
    async def disconnected(_transport, _client):
        try:
            await worker.cancel()
        finally:
            try:
                await connection.disconnect()
            except Exception:
                pass

    return worker


def build_pipeline(connection, identity):
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True, audio_in_sample_rate=16000, audio_out_sample_rate=24000))
    stt, tts = create_stt(), StreamingPCMService(voice=identity.get("character") or None)
    hub_url = required("VOICE_HUB_URL")
    hub_token = required("VOICE_HUB_TOKEN")
    worker = PipelineWorker(
        Pipeline([
            transport.input(),
            VADProcessor(vad_analyzer=SileroVADAnalyzer(params=VADParams(start_secs=0.15, stop_secs=0.3))),
            stt,
            VoiceTranscripts(connection, identity),
            HubDialogue(connection, hub_url, hub_token, identity.get("agent")),
            Greeting("你好，我在。" if os.environ.get("VOICE_GREETING", "1") != "0" else ""),
            tts,
            transport.output(),
            VoiceStates(connection),
        ]),
        enable_rtvi=False,
        idle_timeout_secs=None,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
    )

    @worker.event_handler("on_pipeline_error")
    async def pipeline_error(_worker, frame):
        logging.getLogger(__name__).warning(
            "voice_pipeline_error processor=%s exception=%s status=%s category=%s",
            type(frame.processor).__name__, type(frame.exception).__name__,
            getattr(frame.exception, "status_code", None), frame.category,
        )
        connection.send_app_message({
            "type": "voice",
            "state": "error" if frame.fatal else "warning",
            "message": "语音连接已结束，请重新打开" if frame.fatal else "这次语音处理失败，可以继续说话或让我再说一次",
        })

    @transport.event_handler("on_client_disconnected")
    async def disconnected(_transport, _client):
        try:
            await worker.cancel()
        finally:
            try:
                await connection.disconnect()
            except Exception:
                pass

    return worker
