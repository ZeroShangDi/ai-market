"""Pipecat audio loop: VAD, ASR, hub dialogue, TTS. Only temporary call context."""
import json
import logging
import os

from .turn_vad import TurnVAD
from .playback import CallPlayback
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    VADUserStartedSpeakingFrame,
    ErrorFrame,
    LLMContextFrame,
    AggregatedTextFrame,
    LLMFullResponseStartFrame,
    LLMFullResponseEndFrame,
    TextFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker, PipelineParams

from pipecat.processors.frame_processor import FrameProcessor, FrameDirection
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport

import httpx

from .providers import create_stt, StreamingPCMService, required


class VoiceStates(FrameProcessor):
    def __init__(self, connection):
        super().__init__()
        self.connection = connection

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, ErrorFrame):
            self.connection.send_app_message({"type": "voice", "state": "warning", "code": "processingFailed"})
        elif direction == FrameDirection.DOWNSTREAM:
            if type(frame) is AggregatedTextFrame and frame.will_be_spoken and frame.text.strip():
                self.connection.send_app_message({"type": "transcript", "eventId": str(frame.id), "role": "assistant", "text": frame.text[:6000]})
            elif isinstance(frame, VADUserStartedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "listening", "event": "user_started"})
            elif isinstance(frame, BotStartedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "speaking", "event": "bot_started"})
            elif isinstance(frame, BotStoppedSpeakingFrame):
                self.connection.send_app_message({"type": "voice", "state": "listening", "event": "bot_stopped"})
        await self.push_frame(frame, direction)


class HubDialogue(FrameProcessor):
    """The only dialogue boundary in voice: forward ASR text to agent-hub, speak its reply."""

    def __init__(self, connection, hub_url: str, hub_token: str, agent: str | None = None, call_id: str | None = None, playback=None):
        super().__init__()
        self.connection = connection
        self.call_id = call_id
        self.playback = playback
        self.hub_url = hub_url.rstrip("/")
        self.hub_token = hub_token
        self.agent = agent

    @staticmethod
    def history(messages):
        # Bound the transport without losing the opening user turn on overflow.
        rows = [{"role": m["role"], "content": m["content"][:1500]}
                for m in messages if m.get("role") in ("user", "assistant")
                and isinstance(m.get("content"), str) and m["content"].strip()]
        first = next((i for i, row in enumerate(rows) if row["role"] == "user"), 0)
        rows = rows[first:]
        if not rows:
            return []
        budget = 24000 - len(rows[0]["content"])
        tail = []
        for row in reversed(rows[1:]):
            budget -= len(row["content"])
            if budget < 0 or len(tail) >= 255:
                break
            tail.append(row)
        return [rows[0], *reversed(tail)]

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, LLMContextFrame):
            messages = frame.context.get_messages()
            if not messages or messages[-1].get("role") != "user":
                return
            text = messages[-1]["content"].strip()
            if not text:
                return
            updates = self.playback.take_context() if self.playback else []
            history = self.history([*messages[:-1], *updates])
            frame.context.set_messages(history + [{"role": "user", "content": text}])
            self.connection.send_app_message({"type": "transcript", "eventId": str(frame.id), "role": "user", "text": text[:6000]})
            self.connection.send_app_message({"type": "voice", "state": "thinking"})
            if self.playback:
                self.playback.waiting = True
            started = False
            stage = "request"
            try:
                async with httpx.AsyncClient(timeout=httpx.Timeout(10, read=90), trust_env=False) as client:
                    async with client.stream(
                        "POST", f"{self.hub_url}/api/voice/turn",
                        headers={"Authorization": f"Bearer {self.hub_token}"},
                        json={"text": text, "history": history, "agent": self.agent, "stream": True, "callId": self.call_id},
                    ) as response:
                        response.raise_for_status()
                        stage = "decode"
                        complete = False
                        if response.headers.get("content-type", "").startswith("application/x-ndjson"):
                            async for line in response.aiter_lines():
                                if not line.strip():
                                    continue
                                event = json.loads(line)
                                if event.get("type") == "error":
                                    stage = {
                                        "VOICE_MODEL_FAILED": "hub_model",
                                        "VOICE_ROUTE_FAILED": "hub_route",
                                        "VOICE_OUTCOME_UNKNOWN": "outcome_unknown",
                                    }.get(event.get("error"), "hub_error")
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
                                stage = "missing_done"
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
                    "voice_turn_failed exception=%s status=%s stage=%s started=%s",
                    type(error).__name__, getattr(getattr(error, "response", None), "status_code", None), stage, started,
                )
                self.connection.send_app_message({
                    "type": "voice", "state": "warning",
                    "code": "unknown" if stage == "outcome_unknown" else "interrupted",
                })
            finally:
                if self.playback:
                    self.playback.waiting = False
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


def turn_stop_strategy():
    return SpeechTimeoutUserTurnStopStrategy(
        user_speech_timeout=0.6,
        wait_for_transcript=True,
    )


def build_pipeline(connection, identity):
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True, audio_in_sample_rate=16000, audio_out_sample_rate=24000))
    stt, tts = create_stt(), StreamingPCMService(voice=identity.get("character") or None)
    turns = LLMContextAggregatorPair(LLMContext(messages=[]), user_params=LLMUserAggregatorParams(
        vad_analyzer=TurnVAD(),
        user_turn_strategies=UserTurnStrategies(stop=[turn_stop_strategy()]),
    ))
    playback = CallPlayback("")
    hub_url = required("VOICE_HUB_URL")
    hub_token = required("VOICE_HUB_TOKEN")
    worker = PipelineWorker(
        Pipeline([
            transport.input(),
            stt,
            turns.user(),
            HubDialogue(connection, hub_url, hub_token, identity.get("agent"), identity.get("nonce"), playback),
            playback,
            tts,
            transport.output(),
            VoiceStates(connection),
            turns.assistant(),
        ]),
        enable_rtvi=False,
        idle_timeout_secs=None,
        params=PipelineParams(audio_in_sample_rate=16000, audio_out_sample_rate=24000),
    )

    worker.call_playback = playback

    @transport.event_handler("on_client_connected")
    async def connected(_transport, _client):
        if os.environ.get("VOICE_GREETING", "1") == "0" or playback.conversation_started:
            return
        try:
            async with httpx.AsyncClient(timeout=3, trust_env=False) as client:
                response = await client.post(
                    f"{hub_url}/api/voice/greeting",
                    headers={"Authorization": f"Bearer {hub_token}"},
                    json={"agent": identity.get("agent")},
                )
                response.raise_for_status()
                text = response.json()["text"]
            if not playback.conversation_started and not playback.pending and isinstance(text, str):
                playback.greeting = text.strip()
                playback.changed.set()
        except Exception:
            logging.getLogger(__name__).info("voice_greeting_unavailable")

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
            "code": "ended" if frame.fatal else "processingFailed",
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
