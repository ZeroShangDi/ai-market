"""Pipecat audio loop: VAD, ASR, hub dialogue, TTS. No LLM, tasks or history."""
import asyncio
import logging
import sys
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




try:
    from pipecat.transports.smallwebrtc.transport import RawAudioTrack as _RAT
    import numpy as _np
    _orig_add_audio = _RAT.add_audio_bytes
    _shared_audio_queue = deque()
    _orig_recv_audio = _RAT.recv
    def _debug_add_audio(self, audio):
        try:
            arr=_np.frombuffer(audio,dtype='<i2'); peak=int(_np.max(_np.abs(arr))) if arr.size else 0
            print(f'RAW_ADD id={id(self)} bytes={len(audio)} rate={self._sample_rate} peak={peak}', file=sys.stderr, flush=True)
            open('/tmp/voice-debug.log','a').write(f'raw_add bytes={len(audio)} rate={self._sample_rate} peak={peak}\n')
        except Exception: pass
        result = _orig_add_audio(self, audio)
        try:
            print(f'RAW_ADDED id={id(self)} queue={len(self._chunk_queue)}', file=sys.stderr, flush=True)
        except Exception: pass
        return result
    async def _debug_recv_audio(self):
        before = len(getattr(self, '_chunk_queue', []))
        self._chunk_queue = _shared_audio_queue
        frame = await _orig_recv_audio(self)
        after = len(getattr(self, '_chunk_queue', []))
        try:
            arr=frame.to_ndarray(); peak=int(_np.max(_np.abs(arr))) if arr.size else 0
            open('/tmp/voice-debug.log','a').write(f'raw_recv id={id(self)} queue={before}->{after} samples={arr.size} peak={peak}\n')
        except Exception: pass
        return frame
    _RAT.add_audio_bytes = _debug_add_audio
    _RAT.recv = _debug_recv_audio
except Exception: pass

try:
    from pipecat.transports.smallwebrtc.transport import SmallWebRTCClient as _SWC
    _orig_swc_write = _SWC.write_audio_frame
    async def _debug_swc_write(self, frame):
        print(f'SWC_WRITE can={self._can_send()} track={bool(self._audio_output_track)} bytes={len(frame.audio)}', file=sys.stderr, flush=True)
        return await _orig_swc_write(self, frame)
    _SWC.write_audio_frame = _debug_swc_write
except Exception:
    pass


try:
    from aiortc import AudioStreamTrack as _AST
    from av import AudioFrame as _AF
    import fractions as _fractions
    from collections import deque as _deque

    class ManagedAudioTrack(_AST):
        def __init__(self, sample_rate=24000):
            super().__init__()
            self.sample_rate = int(sample_rate or 24000)
            self.frame_samples = self.sample_rate // 100
            self._bits = _deque()
            self._timestamp = 0
            self._start = None

        async def add_audio_bytes(self, audio: bytes):
            # Input is signed 16-bit mono PCM.
            if not audio:
                return
            step = self.frame_samples * 2
            for i in range(0, len(audio), step):
                self._bits.append(audio[i:i+step])
            return True

        async def recv(self):
            import asyncio, time, numpy as np
            if self._start is None:
                self._start = time.time()
            target = self._start + self._timestamp / self.sample_rate
            delay = target - time.time()
            if delay > 0:
                await asyncio.sleep(delay)
            chunk = self._bits.popleft() if self._bits else bytes(self.frame_samples * 2)
            if len(chunk) < self.frame_samples * 2:
                chunk += bytes(self.frame_samples * 2 - len(chunk))
            samples = np.frombuffer(chunk, dtype='<i2')
            frame = _AF.from_ndarray(samples[None, :], layout='mono')
            frame.sample_rate = self.sample_rate
            frame.pts = self._timestamp
            frame.time_base = _fractions.Fraction(1, self.sample_rate)
            self._timestamp += self.frame_samples
            return frame

    from pipecat.transports.smallwebrtc.transport import SmallWebRTCClient as _SWC2
    _orig_setup_swc = _SWC2.setup
    async def _setup_managed(self, params, setup):
        await _orig_setup_swc(self, params, setup)
        if params.audio_out_enabled:
            track = ManagedAudioTrack(getattr(self, '_out_sample_rate', 0) or 24000)
            self._audio_output_track = track
            try:
                self._webrtc_connection.replace_audio_track(track)
            except Exception:
                pass
    _SWC2.setup = _setup_managed
    _orig_connect_swc = _SWC2.connect
    async def _connect_managed(self):
        await _orig_connect_swc(self)
        if getattr(self, '_params', None) is not None and self._params.audio_out_enabled:
            track = ManagedAudioTrack(getattr(self, '_out_sample_rate', 0) or 24000)
            self._audio_output_track = track
            try:
                self._webrtc_connection.replace_audio_track(track)
                print('MANAGED_TRACK_CONNECTED', file=sys.stderr, flush=True)
            except Exception as error:
                print('MANAGED_TRACK_FAIL', repr(error), file=sys.stderr, flush=True)
    _SWC2.connect = _connect_managed
except Exception:
    pass

# Temporary audio diagnostics; removed when the WebRTC path is verified.
try:
    from pipecat.transports.base_output import BaseOutputTransport as _BOT
    _orig_write_audio = _BOT.MediaSender._internal_write_audio_frame
    async def _debug_write_audio(self, frame):
        try:
            open('/tmp/voice-debug.log','a').write(
                f"media_write bytes={len(frame.audio)} rate={frame.sample_rate} ch={frame.num_channels} "
                f"first={frame.audio[:8].hex()}\n")
        except Exception:
            pass
        result = await _orig_write_audio(self, frame)
        try:
            open('/tmp/voice-debug.log','a').write(f'media_write_result {result}\n')
        except Exception:
            pass
        return result
    _BOT.MediaSender._internal_write_audio_frame = _debug_write_audio
except Exception:
    pass

class VoiceTranscripts(FrameProcessor):
    def __init__(self, connection, identity):
        super().__init__()
        self.connection = connection
        self.identity = identity

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and frame.text.strip():
            open('/tmp/voice-debug.log','a').write('voice_transcript chars='+str(len(frame.text))+'\n')
            logging.getLogger(__name__).info("voice_transcript role=user chars=%d", len(frame.text))
            self.connection.send_app_message({"type": "transcript", "role": "user", "text": frame.text[:6000]})
        await self.push_frame(frame, direction)


class AudioTap(FrameProcessor):
    def __init__(self, transport=None):
        super().__init__()
        self.transport = transport

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, TTSAudioRawFrame):
            try:
                out = getattr(self.transport, '_output', None)
                sender_rate = getattr(getattr(out, '_media_senders', {}).get(None), '_sample_rate', None)
                open('/tmp/voice-debug.log','a').write(f'audio_out bytes={len(frame.audio)} rate={frame.sample_rate} ch={frame.num_channels} dest={frame.transport_destination!r} type={type(frame).__name__} sender_rate={sender_rate}\n')
            except Exception:
                pass
        await self.push_frame(frame, direction)


class Greeting(FrameProcessor):
    def __init__(self, text: str):
        super().__init__()
        self.text = text
        self.sent = False

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if isinstance(frame, StartFrame):
            open('/tmp/voice-debug.log','a').write('StartFrame seen text='+repr(self.text)+'\n')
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

    def __init__(self, connection, hub_url: str, hub_token: str):
        super().__init__()
        self.connection = connection
        self.hub_url = hub_url.rstrip("/")
        self.hub_token = hub_token

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and frame.text.strip():
            try:
                async with httpx.AsyncClient(timeout=60) as client:
                    response = await client.post(
                        f"{self.hub_url}/api/voice/turn",
                        headers={"Authorization": f"Bearer {self.hub_token}"},
                        json={"text": frame.text},
                    )
                response.raise_for_status()
                answer = str(response.json().get("text", "")).strip()
                open('/tmp/voice-debug.log','a').write('hub_reply chars='+str(len(answer))+'\n')
            except Exception as error:
                open('/tmp/voice-debug.log','a').write('hub_error '+repr(error)+'\n')
                self.connection.send_app_message({"type": "voice", "state": "error", "message": "暂时连不上桌面 Agent"})
                return
            logging.getLogger(__name__).info("voice_hub_reply chars=%d", len(answer))
            if not answer:
                return
            await self.push_frame(LLMFullResponseStartFrame(), direction)
            await self.push_frame(TextFrame(text=answer), direction)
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
    open('/tmp/voice-debug.log','a').write(f'transport_params in={transport._params.audio_in_sample_rate} out={transport._params.audio_out_sample_rate} out_proc={transport.output().sample_rate}\n')
    hub_url = required("VOICE_HUB_URL")
    hub_token = required("VOICE_HUB_TOKEN")
    worker = PipelineWorker(
        Pipeline([
            transport.input(),
            VADProcessor(vad_analyzer=SileroVADAnalyzer(params=VADParams(start_secs=0.15, stop_secs=0.3))),
            stt,
            VoiceTranscripts(connection, identity),
            HubDialogue(connection, hub_url, hub_token),
            Greeting("你好，我在。" if os.environ.get("VOICE_GREETING", "1") != "0" else ""),
            tts,
            AudioTap(transport),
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
