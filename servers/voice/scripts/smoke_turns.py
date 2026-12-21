"""Local Qwen + WebRTC regression. Uses synthetic audio and a loopback-only fake Hub."""
import asyncio
import io
import json
import os
from pathlib import Path
import secrets

from aiohttp import web
from aiohttp.test_utils import TestServer
from aiortc import AudioStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
import httpx
import numpy as np
import soundfile as sf

from voice_service.providers import synthesize_local_wav
from voice_service.server import create_app


class Microphone(AudioStreamTrack):
    def __init__(self):
        super().__init__()
        self.samples = bytearray()

    async def recv(self):
        frame = await super().recv()
        size = frame.samples * 2
        frame.planes[0].update(bytes(self.samples[:size]).ljust(size, b'\0'))
        del self.samples[:size]
        return frame


def speech(text):
    audio, rate = sf.read(io.BytesIO(synthesize_local_wav(text)))
    indices = np.flatnonzero(abs(audio) > .01)
    audio = audio[indices[0]:indices[-1]+1]
    samples = np.interp(np.arange(0, len(audio), rate / 8000), np.arange(len(audio)), audio)
    return (samples * 31000).astype('<i2').tobytes()


async def main():
    for line in Path('.env').read_text().splitlines():
        key, _, value = line.partition('=')
        if key in ('VOICE_STT_MODEL', 'VOICE_TTS_MODEL_PATH', 'VOICE_TTS_REFERENCE_AUDIO', 'VOICE_TTS_REFERENCE_TEXT'):
            os.environ.setdefault(key, value.strip().strip('"').strip("'"))
    token = secrets.token_hex(24)
    os.environ.update(VOICE_HOST_TOKEN=token, VOICE_TICKET_SECRET=secrets.token_hex(32),
                      VOICE_HUB_TOKEN=token, VOICE_GREETING='0', VOICE_STT_PROTOCOL='local-qwen',
                      VOICE_TTS_BACKEND='local-qwen')
    first = speech('我想让你帮我把那个') + bytes(16000) + speech('演示项目的名字读一遍。')
    second = speech('等一下，换个话题吧。')
    turns = []
    interrupted = asyncio.Event()

    async def hub(request):
        turns.append(await request.json())
        if len(turns) > 1:
            return web.json_response({'text': '好的，我们换个话题。'})
        stream = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson'})
        await stream.prepare(request)
        delta = {'type': 'delta', 'text': '我先介绍一下这个演示项目。项目有三个部分，我会从头到尾详细地讲一遍。'}
        await stream.write((json.dumps(delta) + '\n').encode())
        try:
            while request.transport and not request.transport.is_closing():
                await asyncio.sleep(.05)
        finally:
            # aiohttp TestServer cancels the handler on peer disconnect.
            interrupted.set()
        return stream

    stub = web.Application()
    stub.router.add_post('/api/voice/turn', hub)
    async with TestServer(stub, host='127.0.0.1') as server:
        os.environ['VOICE_HUB_URL'] = str(server.make_url('/'))
        pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        mic = Microphone()
        pc.addTrack(mic)
        channel = pc.createDataChannel('chat')
        events = []

        @channel.on('message')
        def receive(message):
            events.append(json.loads(message).get('event'))

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url='http://test',
                                     headers={'Authorization': 'Bearer ' + token}) as client:
            try:
                await pc.setLocalDescription(await pc.createOffer())
                ticket = (await client.post('/session', json={'agent': 'fixture'})).raise_for_status().json()['ticket']
                answer = (await client.post('/offer', headers={'Authorization': 'Bearer ' + ticket},
                          json={'sdp': pc.localDescription.sdp, 'type': 'offer'})).raise_for_status().json()
                await pc.setRemoteDescription(RTCSessionDescription(sdp=answer['sdp'], type='answer'))
                async with asyncio.timeout(90):
                    while channel.readyState != 'open':
                        await asyncio.sleep(.05)
                    mic.samples.extend(bytes(8000) + first)
                    track = pc.getReceivers()[0].track
                    bursts = 0
                    last = -999999
                    while bursts < 4:
                        frame = await track.recv()
                        if np.max(np.abs(frame.to_ndarray())) <= 300:
                            continue
                        gap = frame.pts - last
                        last = frame.pts
                        if gap <= frame.sample_rate * 1.25:
                            continue
                        bursts += 1
                        if bursts == 1:
                            assert len(turns) == 1 and '演示' in turns[0]['text']
                            mic.samples.extend(bytes(9600) + second)
                        elif bursts == 2:
                            assert interrupted.is_set() and len(turns) == 2, (interrupted.is_set(), len(turns), events)
                            notice = {'callId': turns[0]['callId'], 'noticeId': 'one', 'text': '后台测试通过。'}
                            for _ in range(2):
                                (await client.post('/speak/session', json=notice)).raise_for_status()
                        elif bursts == 3:
                            assert events.count('bot_stopped') >= 2
                            mic.samples.extend(bytes(70000) + second)
                    assert len(turns) == 3
                    history = [m['content'] for m in turns[-1]['history'] if m['role'] == 'assistant']
                    assert history.count('后台测试通过。') == 1 and '好的，我们换个话题。' in history
                    print('PASS: pause, interruption, queued notice, follow-up context')
            finally:
                await pc.close()
                await asyncio.sleep(1)


if __name__ == '__main__':
    asyncio.run(main())
