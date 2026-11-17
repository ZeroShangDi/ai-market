"""Pipecat audio loop: VAD, ASR, LLM, TTS, interruption. No tasks, plugins or history."""
import logging

from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import (
    BotStartedSpeakingFrame,
    BotStoppedSpeakingFrame,
    UserStartedSpeakingFrame,
    ErrorFrame,
    TranscriptionFrame,
    AggregatedTextFrame,
)
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.worker import PipelineWorker, PipelineParams
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.processors.frame_processor import FrameProcessor, FrameDirection
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.turns.user_stop import SpeechTimeoutUserTurnStopStrategy

from .character import character_context
from .speech_policy import SPEECH_POLICY
from .providers import create_stt, StreamingPCMService, VoiceLLMService, required, voice_llm_extra

SYSTEM = """你是用户的语音陪伴助手。用自然简短的中文交流，通常一到三句，不使用 Markdown。
不声称执行了未执行的操作，没有结果时不要编造。用户插话后以最新问题为准。
"""


class VoiceTranscripts(FrameProcessor):
    def __init__(self, connection, identity):
        super().__init__()
        self.connection = connection
        self.identity = identity

    async def process_frame(self, frame, direction):
        await super().process_frame(frame, direction)
        if direction == FrameDirection.DOWNSTREAM and isinstance(frame, TranscriptionFrame) and frame.text.strip():
            self.connection.send_app_message({"type": "transcript", "role": "user", "text": frame.text[:6000]})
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


def build_pipeline(connection, identity):
    transport = SmallWebRTCTransport(connection, TransportParams(audio_in_enabled=True, audio_out_enabled=True))
    stt, tts = create_stt(), StreamingPCMService(voice=identity.get("character") or None)
    llm = VoiceLLMService(
        api_key=required("VOICE_LLM_API_KEY"),
        base_url=required("VOICE_LLM_URL"),
        settings=VoiceLLMService.Settings(model=required("VOICE_LLM_MODEL"), max_tokens=600, extra=voice_llm_extra()),
    )
    persona = character_context(identity)
    context = LLMContext(messages=[
        {"role": "system", "content": SYSTEM + SPEECH_POLICY + persona},
    ])
    aggregators = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(params=VADParams(start_secs=0.15, stop_secs=0.3)),
            user_turn_strategies=UserTurnStrategies(stop=[SpeechTimeoutUserTurnStopStrategy(user_speech_timeout=0.6)]),
        ),
    )
    worker = PipelineWorker(
        Pipeline([
            transport.input(),
            stt,
            VoiceTranscripts(connection, identity),
            aggregators.user(),
            llm,
            tts,
            transport.output(),
            VoiceStates(connection),
            aggregators.assistant(),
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
        await worker.cancel()

    return worker
