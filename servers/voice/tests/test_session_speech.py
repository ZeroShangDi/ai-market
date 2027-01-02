import os
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from voice_service.playback import CallPlayback
from voice_service.server import active_workers, create_app


class SessionSpeechTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_the_original_call_can_receive_speech(self):
        first, second = AsyncMock(), AsyncMock()
        first.call_playback, second.call_playback = CallPlayback(""), CallPlayback("")
        token = "t" * 32
        with patch.dict(os.environ, VOICE_HOST_TOKEN=token, VOICE_TICKET_SECRET="s" * 40):
            app = create_app()
        with patch.dict(active_workers, {first: "first", second: "second"}, clear=True):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                data = {"callId": "second", "noticeId": "id", "text": "任务有新进展"}
                self.assertEqual((await client.post("/speak/session", json=data)).status_code, 401)
                client.headers["Authorization"] = "Bearer " + token
                self.assertEqual((await client.post("/speak/session", json=data)).status_code, 200)
                await client.post("/speak/session", json=data)
                self.assertEqual(list(second.call_playback.pending), ["id"])
                self.assertEqual(second.call_playback.pending["id"].text, data["text"])
                await client.post("/speak/session", json={**data, "cancel": True})
                self.assertFalse(second.call_playback.pending)
                del active_workers[second]
                self.assertEqual((await client.post("/speak/session", json=data)).status_code, 409)
                self.assertFalse(first.call_playback.pending)

    def test_speech_waits_for_quiet_and_user_supersedes_greeting(self):
        from pipecat.frames.frames import (
            UserStartedSpeakingFrame, UserStoppedSpeakingFrame, BotStartedSpeakingFrame,
            BotStoppedSpeakingFrame, InterruptionFrame, LLMFullResponseStartFrame,
        )
        with patch('voice_service.playback.monotonic', return_value=0) as clock:
            playback = CallPlayback('你好')
            playback.observe(UserStartedSpeakingFrame())
            playback.enqueue('第一条', 'one')
            playback.enqueue('第二条', 'two')
            clock.return_value = 10
            self.assertIsNone(playback.next_speech())
            playback.observe(UserStoppedSpeakingFrame())
            playback.waiting = True
            clock.return_value = 20
            self.assertIsNone(playback.next_speech())
            playback.waiting = False
            playback.observe(LLMFullResponseStartFrame())
            self.assertIsNone(playback.next_speech())
            playback.observe(InterruptionFrame())
            clock.return_value = 22
            self.assertEqual(playback.next_speech().text, '第一条')
            playback.observe(BotStartedSpeakingFrame())
            clock.return_value = 40
            self.assertIsNone(playback.next_speech())
            playback.observe(BotStoppedSpeakingFrame())
            self.assertIsNone(playback.next_speech())
            clock.return_value = 42
            self.assertEqual(playback.next_speech().text, '第二条')
            clock.return_value = 60
            self.assertIsNone(playback.next_speech())

    def test_cancel_can_precede_delivery_and_queue_is_bounded(self):
        playback = CallPlayback('')
        playback.withdraw("expired")
        playback.enqueue("不应播放", "expired")
        self.assertFalse(playback.pending)
        for i in range(10):
            self.assertTrue(playback.enqueue("通知", str(i)))
        self.assertFalse(playback.enqueue("额外通知", "overflow"))

    async def test_result_visible_before_speech_and_not_reappended(self):
        worker = AsyncMock()
        playback = worker.call_playback = CallPlayback('')
        token = 's' * 32
        with patch.dict(os.environ, VOICE_HOST_TOKEN=token, VOICE_TICKET_SECRET=token):
            app = create_app()
        with patch.dict(active_workers, {worker: 'a'}, clear=True):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test',
                                         headers={'Authorization': 'Bearer ' + token}) as client:
                data = dict(callId='a', noticeId='one', text='短句', contextText='完整回执')
                self.assertEqual((await client.post('/speak', json=data)).status_code, 400)
                self.assertEqual((await client.post('/speak/session', json={**data, 'callId':'b'})).status_code, 409)
                playback.user = True
                for _ in range(2):
                    self.assertEqual((await client.post('/speak/session', json=data)).status_code, 200)
                self.assertIsNone(playback.next_speech())
                self.assertEqual(playback.take_context(), [{'role':'assistant', 'content':'完整回执'}])
                playback.user = False
                playback.ready_at = 0
                frame = playback.next_speech()
                self.assertFalse(frame.append_to_context)
                self.assertEqual(frame.text, '短句')
                await client.post('/speak/session', json=data)
                self.assertFalse(playback.take_context())
                self.assertFalse(playback.pending)

    async def test_delivery_wakes_on_state_change_without_polling(self):
        import asyncio
        playback = CallPlayback('')
        playback.waiting = True
        playback.ready_at = 0
        delivered = asyncio.Event()
        frames = []

        async def capture(frame):
            frames.append(frame.text)
            delivered.set()

        playback.push_frame = capture
        worker = asyncio.create_task(playback.drain())
        try:
            playback.enqueue('结果', 'notice', '结果')
            await asyncio.sleep(0)
            self.assertFalse(frames)
            playback.waiting = False
            await asyncio.wait_for(delivered.wait(), 1)
            for i in range(150):
                playback.withdraw(str(i))
            playback.enqueue('结果', 'notice', '结果')
            self.assertFalse(playback.pending)
            self.assertEqual(frames, ['结果'])
        finally:
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)
