import pathlib
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from voice_service.turn_vad import TurnVAD


class TurnTests(unittest.IsolatedAsyncioTestCase):
    async def test_silero_boundaries_without_extra_hold(self):
        from pipecat.audio.vad.silero import SileroVADAnalyzer
        vad = TurnVAD()
        self.addAsyncCleanup(vad.cleanup)
        self.assertEqual((vad.params.start_secs, vad.params.stop_secs), (0.15, 0.3))
        self.assertIs(type(vad).analyze_audio, SileroVADAnalyzer.analyze_audio)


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
    async def strategy(self):
        import asyncio
        from pipecat.utils.asyncio.task_manager import TaskManager
        from voice_service.pipeline import turn_stop_strategy

        strategy = turn_stop_strategy()
        await strategy.setup(SimpleNamespace(task_manager=TaskManager(loop=asyncio.get_running_loop())))
        self.addAsyncCleanup(strategy.cleanup)
        strategy.trigger_user_turn_stopped = AsyncMock()
        return strategy

    async def test_no_commit_until_text_and_window_are_ready(self):
        import asyncio
        from pipecat.frames.frames import TranscriptionFrame, VADUserStoppedSpeakingFrame

        strategy = await self.strategy()
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.3))
        await asyncio.sleep(0.7)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(TranscriptionFrame("测试", "user", "", finalized=True))
        strategy.trigger_user_turn_stopped.assert_awaited_once()

    async def test_streaming_preserves_continuation_window(self):
        import asyncio
        from pipecat.frames.frames import TranscriptionFrame, VADUserStoppedSpeakingFrame, VADUserStartedSpeakingFrame

        strategy = await self.strategy()
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.3))
        await strategy.process_frame(TranscriptionFrame("第一段", "user", "", finalized=True))
        await asyncio.sleep(0.52)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(VADUserStartedSpeakingFrame())
        await asyncio.sleep(0.7)
        strategy.trigger_user_turn_stopped.assert_not_awaited()
        await strategy.process_frame(TranscriptionFrame("接着说", "user", "", finalized=True))
        await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.3))
        await asyncio.sleep(0.7)
        strategy.trigger_user_turn_stopped.assert_awaited_once()

    async def test_two_mid_sentence_pauses_can_commit_early(self):
        import asyncio
        from pipecat.frames.frames import TranscriptionFrame, VADUserStoppedSpeakingFrame, VADUserStartedSpeakingFrame

        strategy = await self.strategy()
        for i, text in enumerate(("如果明天下雨的话", "我们就改到")):
            await strategy.process_frame(VADUserStartedSpeakingFrame())
            await strategy.process_frame(VADUserStoppedSpeakingFrame(stop_secs=0.3))
            await strategy.process_frame(TranscriptionFrame(text, "user", "", finalized=True))
            # D3 accepts the risk of a split before speech resumes after 2.6 s.
            await asyncio.sleep(2.3)
            self.assertEqual(strategy.trigger_user_turn_stopped.await_count, i + 1)
            await strategy.reset()
