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
        self.assertEqual(await self.feed(VADState.QUIET, 28), VADState.QUIET)
        self.assertEqual(self.predict.await_count, 2)

    async def test_model_failure_uses_bounded_wait(self):
        self.predict.side_effect = RuntimeError()
        await self.feed(VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 32), VADState.SPEAKING)
        self.assertEqual(await self.feed(VADState.QUIET, 30), VADState.QUIET)
        self.predict.assert_awaited_once()
