import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from voice_service.turn_vad import SileroVADAnalyzer, TurnVAD, VADState


class TurnTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.vad = TurnVAD()
        self.vad.set_sample_rate(16000)
        self.addAsyncCleanup(self.vad.cleanup)
        self.assertIsNotNone(self.vad.turn)
        self.silero = self.enterContext(patch.object(SileroVADAnalyzer, 'analyze_audio', new_callable=AsyncMock))
        self.predict = self.enterContext(patch.object(self.vad.turn, 'analyze_end_of_turn', new_callable=AsyncMock))

    async def feed(self, state, frames=1):
        self.silero.return_value = state
        for _ in range(frames):
            result = await self.vad.analyze_audio(bytes(640))
        return result

    async def test_continuation_does_not_emit_an_intermediate_stop(self):
        self.predict.return_value = (None, SimpleNamespace(probability=0.15))
        await self.feed(VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 32), VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.STARTING), VADState.SPEAKING)
        await self.feed(VADState.SPEAKING)
        self.predict.return_value = (None, SimpleNamespace(probability=0.95))
        self.assertEqual(await self.feed(VADState.QUIET, 125), VADState.QUIET)
        self.assertEqual(self.predict.await_count, 2)

    async def test_model_failure_uses_bounded_wait(self):
        self.predict.side_effect = RuntimeError()
        await self.feed(VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 32), VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 105), VADState.QUIET)
        self.predict.assert_awaited_once()

    async def test_two_mid_sentence_pauses_even_with_confident_endpoint(self):
        self.predict.return_value = (None, SimpleNamespace(probability=0.99))
        for _ in range(2):
            await self.feed(VADState.SPEAKING)
            # Silero already waited 400 ms. Keep 2.2 s more for a resumed onset.
            self.assertEqual(await self.feed(VADState.QUIET, 110), VADState.SPEAKING)
            self.assertEqual(await self.feed(VADState.STARTING, 6), VADState.SPEAKING)
        await self.feed(VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 125), VADState.QUIET)
        self.assertEqual(self.predict.await_count, 3)

class QuietAudioTests(unittest.TestCase):
    def test_long_gaps_are_shortened_without_loss_of_speech_or_tail(self):
        import numpy as np
        from voice_service.providers import compact_quiet_pcm
        voice = np.full(3200, 0.01, dtype=np.float32)
        short = np.zeros(3200, dtype=np.float32)
        gap = np.zeros(32000, dtype=np.float32)
        tail = voice[:17]
        original = np.concatenate([voice, short, voice, gap, voice, gap, tail])
        expected = np.concatenate([voice, short, voice, gap[:5120], voice, gap[:5120], tail])
        np.testing.assert_array_equal(compact_quiet_pcm(original), expected)
        np.testing.assert_array_equal(compact_quiet_pcm(voice), voice)


class TurnStopTests(unittest.IsolatedAsyncioTestCase):
    async def strategy(self, provider):
        import asyncio
        from pipecat.utils.asyncio.task_manager import TaskManager
        from voice_service.pipeline import turn_stop_strategy

        strategy = turn_stop_strategy(provider)
        await strategy.setup(SimpleNamespace(task_manager=TaskManager(loop=asyncio.get_running_loop())))
        self.addAsyncCleanup(strategy.cleanup)
        strategy.trigger_user_turn_stopped = AsyncMock()
        return strategy

    async def test_segmented_waits_for_text_without_extra_half_second(self):
        import asyncio
        from unittest.mock import Mock
        from pipecat.frames.frames import TranscriptionFrame, VADUserStoppedSpeakingFrame
        from pipecat.services.stt_service import SegmentedSTTService

        strategy = await self.strategy(Mock(spec=SegmentedSTTService))
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.4))
        await asyncio.sleep(0.02)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(TranscriptionFrame("测试", "user", "", finalized=True))
        strategy.trigger_user_turn_stopped.assert_awaited_once()

    async def test_streaming_preserves_continuation_window(self):
        import asyncio
        from pipecat.frames.frames import TranscriptionFrame, VADUserStoppedSpeakingFrame, VADUserStartedSpeakingFrame

        strategy = await self.strategy(object())
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.4))
        await strategy.process_frame(TranscriptionFrame("第一段", "user", "", finalized=True))
        await asyncio.sleep(0.02)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(VADUserStartedSpeakingFrame())
        await asyncio.sleep(0.55)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(TranscriptionFrame("接着说", "user", "", finalized=True))
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.4))
        await asyncio.sleep(0.55)
        strategy.trigger_user_turn_stopped.assert_awaited_once()
