"""Loopback only. Synthetic microphone -> Qwen ASR -> real isolated Hub -> TTS -> received audio."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import sys

import httpx
import numpy as np
from aiortc import RTCPeerConnection, RTCConfiguration, RTCSessionDescription

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / "servers/voice/scripts"))
sys.path.insert(0, str(ROOT / "servers/voice/src"))
from smoke_turns import Microphone, speech, create_app


async def main():
    auth = json.loads(sys.stdin.readline())
    config = Path(os.environ.get('VOICE_ENV_FILE', ROOT / "servers/voice/.env"))
    for line in config.read_text().splitlines():
        key, _, value = line.partition("=")
        if key in ("VOICE_STT_MODEL", "VOICE_TTS_MODEL_PATH", "VOICE_TTS_REFERENCE_AUDIO", "VOICE_TTS_REFERENCE_TEXT"):
            os.environ[key] = value.strip().strip('"').strip("'")
    token = secrets.token_hex(24)
    os.environ.update(VOICE_HOST_TOKEN=token, VOICE_TICKET_SECRET=secrets.token_hex(32),
                      VOICE_HUB_TOKEN=auth["token"], VOICE_HUB_URL=auth["baseUrl"],
                      VOICE_GREETING="0", VOICE_STT_PROTOCOL="local-qwen", VOICE_TTS_BACKEND="local-qwen")
    samples = [speech(s) for s in ["请记住本次测试的代号是蓝色海洋。", "你有什么功能？简单说一句。", "本次测试的代号是什么？"]]
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    mic = Microphone()
    pc.addTrack(mic)
    channel = pc.createDataChannel("chat")
    events = []

    @channel.on("message")
    def receive(message):
        events.append(json.loads(message))

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://test",
                                 headers={"Authorization": "Bearer " + token}) as client:
        try:
            await pc.setLocalDescription(await pc.createOffer())
            ticket = (await client.post("/session", json={"agent": "lab"})).raise_for_status().json()["ticket"]
            answer = (await client.post("/offer", headers={"Authorization": "Bearer " + ticket},
                      json={"sdp": pc.localDescription.sdp, "type": "offer"})).raise_for_status().json()
            await pc.setRemoteDescription(RTCSessionDescription(sdp=answer["sdp"], type="answer"))
            async with asyncio.timeout(150):
                while channel.readyState != "open":
                    await asyncio.sleep(.05)
                track = pc.getReceivers()[0].track
                for i, sample in enumerate(samples):
                    start = len(events)
                    mic.samples.extend(bytes(12000) + sample)
                    audible = False
                    while True:
                        frame = await track.recv()
                        segment = events[start:]
                        audible |= bool(np.max(np.abs(frame.to_ndarray())) > 300)
                        assert not any(e.get('state') == 'warning' for e in segment), 'hub warning'
                        if audible and any(e.get('event') == 'bot_stopped' for e in segment):
                            break
                    said = ''.join(e.get('text','') for e in segment if e.get('role')=='user')
                    reply = ''.join(e.get('text','') for e in segment if e.get('role')=='assistant')
                    assert said and reply, 'missing transcript'
                    if i == 0:
                        assert '蓝色海洋' in said, 'ASR marker mismatch'
                    if i == 2:
                        assert '蓝色海洋' not in said and '蓝色海洋' in reply, 'context recall failed'
                    print('PASS audio turn', i+1, flush=True)
        finally:
            await pc.close()
            await asyncio.sleep(1)


if __name__ == "__main__":
    asyncio.run(main())
