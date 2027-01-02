"""Provider details stay inside the optional voice capability."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import logging
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from collections.abc import AsyncGenerator

import httpx
from pipecat.frames.frames import ErrorFrame, Frame, TTSAudioRawFrame, TTSStartedFrame, TTSStoppedFrame, TranscriptionFrame
from pipecat.services.tts_service import TTSService
from pipecat.services.settings import TTSSettings, STTSettings
from pipecat.services.stt_service import SegmentedSTTService
from pipecat.utils.time import time_now_iso8601
from pipecat.services.openai.stt import OpenAISTTService, OpenAIRealtimeSTTService
import numpy as np
from pipecat.services.openai.llm import OpenAILLMService
from pipecat.transcriptions.language import Language


def required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing {name}")
    return value


def voice_llm_extra():
    # This low-latency speech adapter does not retain provider reasoning fields.
    # DeepSeek now enables thinking by default and rejects tool continuations
    # without reasoning_content. Keep this provider detail out of the pipeline.
    if urlsplit(required("VOICE_LLM_URL")).hostname == "api.deepseek.com":
        return {"extra_body": {"thinking": {"type": "disabled"}}}
    return {}


class VoiceLLMService(OpenAILLMService):
    """Keep provider wire compatibility out of the shared conversation state."""
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        # Deferred tool results use developer messages in Pipecat. DeepSeek
        # rejects that role, poisoning every subsequent request in the session.
        # The adapter copies messages at the API boundary; user_turn() must
        # never mistake a tool result for the user's latest authorization.
        self.supports_developer_role = urlsplit(kwargs.get('base_url', '')).hostname != 'api.deepseek.com'


class LocalWhisperSTT(SegmentedSTTService):
    """Local MLX Whisper; model files live under servers/voice/.models."""

    def __init__(self):
        self.model_path = required("VOICE_STT_MODEL")
        self.model = None
        super().__init__(sample_rate=16000, settings=STTSettings(model="whisper-small", language=Language.ZH))

    @property
    def wants_wav_segments(self) -> bool:
        return False

    async def run_stt(self, audio: bytes):
        import mlx_whisper
        try:
            samples = np.frombuffer(audio, dtype=np.int16).astype(np.float32) / 32768.0
            result = await asyncio.to_thread(
                mlx_whisper.transcribe,
                samples,
                path_or_hf_repo=self.model_path,
                language="zh",
                verbose=False,
            )
            text = str(result.get("text", "")).strip()
            if text:
                yield TranscriptionFrame(text, self._user_id, time_now_iso8601(), finalized=True)
        except Exception as error:
            logging.getLogger(__name__).warning("local_asr_failed error_type=%s", type(error).__name__)
            yield ErrorFrame("VOICE_RECOGNITION_FAILED")


def compact_quiet_pcm(samples: np.ndarray) -> np.ndarray:
    """Shorten only sustained near-silence in 16 kHz mono ASR input, after VAD."""
    block = 320  # 20 ms
    end = samples.size // block * block
    if end < 40 * block:
        return samples
    quiet = np.max(np.abs(samples[:end].reshape(-1, block)), axis=1) < 0.002
    edges = np.flatnonzero(np.diff(np.r_[False, quiet, False]))
    parts, cursor = [], 0
    for start, stop in edges.reshape(-1, 2):
        if stop - start >= 40:
            # Preserve 160 ms on both sides for soft onsets and consonants.
            parts.append(samples[cursor:(start + 8) * block])
            cursor = (stop - 8) * block
    return np.concatenate([*parts, samples[cursor:]]) if parts else samples


class LocalQwenASR(SegmentedSTTService):
    """Local MLX Qwen3-ASR; model files live under servers/voice/.models."""

    def __init__(self):
        self.model_path = required("VOICE_STT_MODEL")
        self.model = None
        super().__init__(sample_rate=16000, settings=STTSettings(model="qwen3-asr", language=Language.ZH))

    @property
    def wants_wav_segments(self) -> bool:
        return False

    async def run_stt(self, audio: bytes):
        import numpy as np
        try:
            if self.model is None:
                from mlx_audio.stt.utils import load_model
                self.model = await asyncio.to_thread(load_model, self.model_path)
            samples = np.frombuffer(audio, dtype=np.int16).astype(np.float32) / 32768.0
            result = await asyncio.to_thread(
                self.model.generate, compact_quiet_pcm(samples), language="Chinese", max_tokens=512, verbose=False
            )
            text = str(getattr(result, "text", "")).strip()
            if text:
                yield TranscriptionFrame(text, self._user_id, time_now_iso8601(), finalized=True)
        except Exception as error:
            logging.getLogger(__name__).warning("local_asr_failed error_type=%s", type(error).__name__)
            yield ErrorFrame("VOICE_RECOGNITION_FAILED")


def create_stt():
    mode = os.environ.get("VOICE_STT_PROTOCOL", "openai-http")
    if mode == "local-whisper":
        return LocalWhisperSTT()
    if mode == "local-qwen":
        return LocalQwenASR()
    if mode == "qwen-mlx-http":
        return MlxASRService()
    options = dict(api_key=required("VOICE_STT_API_KEY"), base_url=required("VOICE_STT_URL"))
    if mode == "openai-realtime":
        return OpenAIRealtimeSTTService(**options, settings=OpenAIRealtimeSTTService.Settings(
            model=required("VOICE_STT_MODEL"), language=Language.ZH))
    if mode != "openai-http":
        raise RuntimeError("Unsupported VOICE_STT_PROTOCOL")
    # HTTP providers receive VAD-delimited utterances; this is not streaming recognition.
    return OpenAISTTService(**options, settings=OpenAISTTService.Settings(
        model=required("VOICE_STT_MODEL"), language=Language.ZH))


class MlxASRService(SegmentedSTTService):
    def __init__(self):
        self.url=required('VOICE_STT_URL').rstrip('/')+'/audio/transcribe'
        self.key=required('VOICE_STT_API_KEY')
        super().__init__(sample_rate=16000,settings=STTSettings(model=required('VOICE_STT_MODEL'),language=Language.ZH))

    async def run_stt(self,audio:bytes):
        try:
            async with httpx.AsyncClient(timeout=httpx.Timeout(45,connect=3),follow_redirects=False, trust_env=False) as client:
                response=await client.post(self.url,content=audio,headers={'Authorization':'Bearer '+self.key,'Content-Type':'audio/wav'})
                response.raise_for_status()
                text=response.json()['text']
                if not isinstance(text,str) or len(text)>6000:
                    raise ValueError()
                if text.strip():
                    yield TranscriptionFrame(text.strip(),self._user_id,time_now_iso8601(),finalized=True)
        except (httpx.HTTPError,ValueError,KeyError) as error:
            logging.getLogger(__name__).warning('asr_failed error_type=%s status=%s',
                type(error).__name__, error.response.status_code if isinstance(error, httpx.HTTPStatusError) else None)
            yield ErrorFrame("VOICE_RECOGNITION_FAILED")


def speech_segments(text: str):
    for sentence in re.findall(r'[^。！？!?；;]+[。！？!?；;]?|[。！？!?；;]', text):
        sentence = sentence.strip()
        if not any(char.isalnum() for char in sentence):
            continue
        while len(sentence) > 120:
            head = sentence[:120]
            boundary = max(head.rfind(mark) for mark in '，,、：:')
            cut = boundary + 1 if boundary >= 40 else 120
            if any(char.isalnum() for char in sentence[:cut]):
                yield sentence[:cut]
            sentence = sentence[cut:]
        if any(char.isalnum() for char in sentence):
            yield sentence


class StreamingPCMService(TTSService):
    """OpenAI-compatible speech endpoint, mono signed 16-bit little-endian PCM.

    Qwen model hosting is independent; voice cloning is configured on that server.
    Sentence aggregation and interruption cancellation belong to Pipecat.
    """
    def __init__(self, voice: str | None = None):
        self.voice = voice or os.environ.get("VOICE_TTS_VOICE", "default")
        self.local_model = None
        self.local_reference = os.environ.get("VOICE_TTS_REFERENCE_AUDIO") or None
        self.local_reference_text = os.environ.get("VOICE_TTS_REFERENCE_TEXT") or None
        if os.environ.get("VOICE_TTS_BACKEND") == "local-qwen":
            from mlx_audio.tts.utils import load_model
            self.local_model = load_model(Path(required("VOICE_TTS_MODEL_PATH")))
            self.model = "qwen3-tts"
            self.url = ""
            self.key = ""
        else:
            self.url = required("VOICE_TTS_URL").rstrip("/") + "/audio/speech"
            self.key = required("VOICE_TTS_API_KEY")
            self.model = required("VOICE_TTS_MODEL")
        logging.getLogger(__name__).info("tts_service_ready backend=%s model=%s", "local" if self.local_model is not None else "http", self.model)
        super().__init__(sample_rate=int(os.environ.get("VOICE_TTS_SAMPLE_RATE", "24000")),
                         settings=TTSSettings(model=self.model, voice=self.voice, language=Language.ZH))

        self.synthesis_pool = ThreadPoolExecutor(max_workers=1) if self.local_model is not None else None

    def _local_chunks(self, segment):
        results = self.local_model.generate(
            text=segment,
            ref_audio=self.local_reference,
            ref_text=self.local_reference_text,
            lang_code="chinese",
            stream=True,
            verbose=False,
            temperature=0.7,
            top_p=0.9,
            repetition_penalty=1.1,
            max_tokens=768,
        )
        try:
            for result in results:
                samples = np.asarray(result.audio).reshape(-1)
                if samples.size and np.isfinite(samples).all():
                    yield (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()
        finally:
            results.close()

    async def cleanup(self):
        if self.synthesis_pool:
            self.synthesis_pool.shutdown(wait=False)
        await super().cleanup()

    async def run_tts(self, text: str, context_id: str) -> AsyncGenerator[Frame, None]:
        logging.getLogger(__name__).info("tts_run chars=%d", len(text))
        yield TTSStartedFrame(context_id=context_id)
        if self.local_model is not None:
            logging.getLogger(__name__).info("local_tts_start chars=%d", len(text))
            try:
                for segment in speech_segments(text):
                    chunks = self._local_chunks(segment)
                    loop = asyncio.get_running_loop()
                    try:
                        while True:
                            pcm = await loop.run_in_executor(self.synthesis_pool, next, chunks, None)
                            if pcm is None:
                                break
                            yield TTSAudioRawFrame(pcm, self.sample_rate, 1, context_id=context_id)
                    finally:
                        # Serialize close behind any in-flight MLX call, even on interruption.
                        self.synthesis_pool.submit(chunks.close)
            except Exception as error:
                logging.getLogger(__name__).warning("local_tts_failed error_type=%s", type(error).__name__)
                yield ErrorFrame("VOICE_SYNTHESIS_FAILED")
            # Closing or cancelling a generator must not enqueue a stale stop frame.
            yield TTSStoppedFrame(context_id=context_id)
            return
        try:
            # Bound the whole utterance, including an upstream that keeps sending bad audio.
            async with asyncio.timeout(90), httpx.AsyncClient(timeout=httpx.Timeout(30, connect=5),
                    follow_redirects=False, trust_env=False) as client:
                for segment in speech_segments(text):
                    for attempt in range(9):
                        async with client.stream("POST", self.url, headers={"Authorization": f"Bearer {self.key}"},
                                json={"model": self.model, "voice": self.voice, "input": segment,
                                      "response_format": "pcm", "stream": True}) as response:
                            # An interrupted GPU generator needs time to release its lock. Retry only
                            # explicit busy responses, never a partially played sentence.
                            if response.status_code == 429 and attempt < 8:
                                await asyncio.sleep(0.25 * (attempt + 1))
                                continue
                            response.raise_for_status()
                            if response.headers.get("content-type", "").split(";")[0] not in {
                                    "audio/pcm", "audio/raw", "application/octet-stream"}:
                                raise ValueError("Expected raw PCM")
                            pending, received = b"", 0
                            max_bytes = int(min(45, max(8, len(segment) * 0.6)) * self.sample_rate * 2)
                            async for chunk in response.aiter_bytes(chunk_size=4800):
                                pending += chunk
                                size = len(pending) // 2 * 2
                                if size:
                                    received += size
                                    if received > max_bytes:
                                        raise ValueError("Speech exceeded duration budget")
                                    yield TTSAudioRawFrame(pending[:size], self.sample_rate, 1, context_id=context_id)
                                    pending = pending[size:]
                            if pending or not received:
                                raise ValueError("Incomplete PCM")
                            break
        except (httpx.HTTPError, ValueError, TimeoutError) as error:
            status = error.response.status_code if isinstance(error, httpx.HTTPStatusError) else None
            logging.getLogger(__name__).warning('tts_failed error_type=%s status=%s', type(error).__name__, status)
            yield ErrorFrame("VOICE_SYNTHESIS_FAILED")
        # Closing or cancelling a generator must not enqueue a stale stop frame.
        yield TTSStoppedFrame(context_id=context_id)

_local_tts_model = None


def synthesize_local_wav(text: str) -> bytes:
    """Standalone TTS for chat replies; voice calls use StreamingPCMService."""
    global _local_tts_model
    import io
    import wave
    import numpy as np
    from mlx_audio.tts.utils import load_model
    if _local_tts_model is None:
        _local_tts_model = load_model(Path(required("VOICE_TTS_MODEL_PATH")))
    reference = os.environ.get("VOICE_TTS_REFERENCE_AUDIO") or None
    reference_text = os.environ.get("VOICE_TTS_REFERENCE_TEXT") or None
    chunks = []
    results = _local_tts_model.generate(
        text=text,
        ref_audio=reference,
        ref_text=reference_text,
        lang_code="chinese",
        stream=True,
        verbose=False,
        temperature=0.7,
        top_p=0.9,
        repetition_penalty=1.1,
        max_tokens=768,
    )
    try:
        for result in results:
            samples = np.asarray(result.audio).reshape(-1)
            if np.isfinite(samples).all():
                chunks.append((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    finally:
        results.close()
    pcm = b"".join(chunks)
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(24000)
        wav.writeframes(pcm)
    return output.getvalue()
