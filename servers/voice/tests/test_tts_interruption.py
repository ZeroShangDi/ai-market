import unittest
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from voice_service.providers import StreamingPCMService, TTSStartedFrame, TTSAudioRawFrame, TTSStoppedFrame


class InterruptionTest(unittest.IsolatedAsyncioTestCase):
    async def check_turns(self, service):
        for index in range(3):
            stream = StreamingPCMService.run_tts(service, "测试。", str(index))
            self.assertIsInstance(await anext(stream), TTSStartedFrame)
            self.assertIsInstance(await anext(stream), TTSAudioRawFrame)
            if index < 2:
                await stream.aclose()
            else:
                frames = [frame async for frame in stream]
                self.assertEqual(len(frames), 1)
                self.assertIsInstance(frames[0], TTSStoppedFrame)
                self.assertEqual(frames[0].context_id, str(index))

    async def test_local_interrupt_twice_then_finish(self):
        with ThreadPoolExecutor(1) as pool:
            service = SimpleNamespace(local_model=True, synthesis_pool=pool, sample_rate=24000,
                                      _local_chunks=lambda text: (x for x in [bytes(4800)]))
            await self.check_turns(service)

    async def test_remote_interrupt_twice_then_finish(self):
        async def audio(**kwargs):
            yield bytes(4800)
        response = MagicMock(status_code=200, headers={"content-type": "audio/pcm"})
        response.aiter_bytes = audio
        client = MagicMock()
        client.stream.return_value.__aenter__.return_value = response
        with patch("voice_service.providers.httpx.AsyncClient") as factory:
            factory.return_value.__aenter__.return_value = client
            await self.check_turns(SimpleNamespace(local_model=None, url="test", key="test",
                                                   model="test", voice="test", sample_rate=24000))
            self.assertEqual(client.stream.return_value.__aexit__.await_count, 3)
