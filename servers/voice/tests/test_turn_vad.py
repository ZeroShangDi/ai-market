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
