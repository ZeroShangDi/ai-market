"""Standalone voice service: /health, /session, /offer. No tasks, history or LLM proxy."""
import asyncio
import hmac
import json
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import httpx

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from loguru import logger

from .providers import required, synthesize_local_wav
from .tickets import issue_ticket, verify_ticket

MAX_SESSIONS = 4
ESTABLISH_TIMEOUT = 30
DISCONNECT_GRACE = 15
active_workers = {}


def create_app():
    secret = required("VOICE_TICKET_SECRET")
    if len(secret) < 32:
        raise RuntimeError("VOICE_TICKET_SECRET must be at least 32 characters")
    host_token = os.environ.get("VOICE_HOST_TOKEN", "").strip()
    # Dependency logs can contain SDP, transcriptions and prompts.
    logger.remove()
    used: dict[str, int] = {}
    sessions: dict[str, tuple[object, asyncio.Task]] = {}
    lock = asyncio.Lock()

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    @app.middleware("http")
    async def headers(request: Request, call_next):
        if request.method == "OPTIONS":
            from fastapi.responses import Response
            return Response(status_code=204, headers={
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            })
        response = await call_next(request)
        if request.method == "POST" and request.url.path in ("/session", "/offer"):
            # Record only the handshake stage and HTTP result, never tickets or SDP.
            logging.getLogger("uvicorn.error").info("voice_%s status=%d", request.url.path[1:], response.status_code)
        response.headers.update({
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
        })
        return response

    @app.get("/")
    async def index():
        return FileResponse(Path(__file__).resolve().parent / "web" / "index.html")

    @app.get("/client.js")
    async def client_script():
        web = Path(__file__).resolve().parent / "web"
        return Response("\n".join((web / name).read_text(encoding="utf-8") for name in ("recorder.js", "client.js")), media_type="application/javascript")

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": "ai-market-voice", "sessions": len(sessions), "maxSessions": MAX_SESSIONS}

    @app.post("/transcribe")
    async def transcribe(request: Request):
        if not host_token or len(host_token) < 16:
            raise HTTPException(503, "VOICE_HOST_TOKEN is not configured")
        header = request.headers.get("Authorization", "")
        if not hmac.compare_digest(header.removeprefix("Bearer ").strip(), host_token):
            raise HTTPException(401, "Unauthorized")
        protocol = os.environ.get("VOICE_STT_PROTOCOL", "openai-http")
        stt_url = os.environ.get("VOICE_STT_URL", "").rstrip("/")
        stt_key = os.environ.get("VOICE_STT_API_KEY", "")
        model = os.environ.get("VOICE_STT_MODEL", "")
        if protocol in ("local-whisper", "local-qwen"):
            if not model:
                raise HTTPException(503, "ASR is not configured")
        elif not stt_url or not stt_key or not model:
            raise HTTPException(503, "ASR is not configured")
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > 25 * 1024 * 1024:
                raise HTTPException(413, "VOICE_TOO_LARGE")
        content_type = request.headers.get("Content-Type", "application/octet-stream")
        audio = bytes(raw)
        if protocol in ("local-whisper", "local-qwen"):
            try:
                import io
                import numpy as np
                import av
                container = av.open(io.BytesIO(audio))
                stream = container.streams.audio[0]
                resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
                samples = []
                for frame in container.decode(stream):
                    for item in resampler.resample(frame):
                        samples.append(item.to_ndarray().reshape(-1))
                container.close()
                if not samples:
                    raise ValueError("empty audio")
                pcm = np.concatenate(samples).astype(np.float32) / 32768.0
                if protocol == "local-qwen":
                    from mlx_audio.stt.utils import load_model
                    model_obj = await asyncio.to_thread(load_model, model)
                    result = await asyncio.to_thread(model_obj.generate, pcm, language="Chinese", max_tokens=512, verbose=False)
                    return {"text": str(getattr(result, "text", "")).strip()}
                import mlx_whisper
                result = await asyncio.to_thread(
                    mlx_whisper.transcribe, pcm,
                    path_or_hf_repo=model,
                    language="zh", verbose=False,
                )
                return {"text": str(result.get("text", "")).strip()}
            except Exception:
                raise HTTPException(502, "VOICE_LOCAL_RECOGNITION_FAILED") from None
        converted = None
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            try:
                with tempfile.NamedTemporaryFile(suffix=".input", delete=False) as source:
                    source.write(audio)
                    source_path = source.name
                converted = source_path + ".wav"
                subprocess.run(
                    [ffmpeg, "-y", "-loglevel", "error", "-i", source_path, "-ar", "16000", "-ac", "1", converted],
                    check=True, timeout=20,
                )
                audio = Path(converted).read_bytes()
                content_type = "audio/wav"
                Path(source_path).unlink(missing_ok=True)
            except Exception:
                audio = bytes(raw)
                content_type = request.headers.get("Content-Type", "application/octet-stream")
        try:
            async with httpx.AsyncClient(timeout=60) as client:
                if protocol == "qwen-mlx-http":
                    response = await client.post(
                        f"{stt_url}/audio/transcribe",
                        headers={"Authorization": f"Bearer {stt_key}", "Content-Type": "audio/wav"},
                        content=audio,
                    )
                else:
                    response = await client.post(
                        f"{stt_url}/audio/transcriptions",
                        headers={"Authorization": f"Bearer {stt_key}"},
                        files={"file": ("voice", audio, content_type)},
                        data={"model": model},
                    )
            if response.status_code >= 400:
                raise HTTPException(502, "VOICE_ASR_FAILED")
            body = response.json()
            return {"text": str(body.get("text", "")).strip()}
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(502, "VOICE_RECOGNITION_UNAVAILABLE") from None
        finally:
            if converted:
                try:
                    Path(converted).unlink(missing_ok=True)
                except Exception:
                    pass

    @app.post("/v1/audio/speech")
    async def speech_compat(request: Request):
        # OpenAI-compatible streaming endpoint used by the original voice pipeline.
        body = await request.json()
        text = str(body.get("input") or "").strip()
        if not text:
            raise HTTPException(400, "input is required")
        try:
            wav = await asyncio.to_thread(synthesize_local_wav, text[:1000])
            # Strip the 44-byte PCM WAV header; the client expects raw s16le mono.
            pcm = wav[44:]
            return Response(pcm, media_type="audio/pcm", headers={"Cache-Control": "no-store"})
        except Exception:
            raise HTTPException(503, "TTS is not configured") from None

    @app.post("/tts")
    async def tts(request: Request):
        if not host_token or len(host_token) < 16:
            raise HTTPException(503, "VOICE_HOST_TOKEN is not configured")
        header = request.headers.get("Authorization", "")
        if not hmac.compare_digest(header.removeprefix("Bearer ").strip(), host_token):
            raise HTTPException(401, "Unauthorized")
        body = await request.json()
        text = str(body.get("text") or "").strip()
        if not text:
            raise HTTPException(400, "text is required")
        try:
            audio = await asyncio.to_thread(synthesize_local_wav, text[:1000])
            return Response(audio, media_type="audio/wav", headers={"Cache-Control": "no-store"})
        except Exception:
            raise HTTPException(503, "TTS is not configured") from None

    @app.post("/speak/session")
    @app.post("/speak")
    async def speak(request: Request):
        if not host_token or len(host_token) < 16:
            raise HTTPException(503, "VOICE_HOST_TOKEN is not configured")
        header = request.headers.get("Authorization", "")
        if not hmac.compare_digest(header.removeprefix("Bearer ").strip(), host_token):
            raise HTTPException(401, "Unauthorized")
        body = await request.json()
        text = str(body.get("text") or "").strip()
        key = body.get("noticeId")
        cancel = body.get("cancel") is True
        if key is not None and (not isinstance(key, str) or not 0 < len(key) <= 100):
            raise HTTPException(400, "invalid noticeId")
        if (cancel and not key) or (not cancel and not text):
            raise HTTPException(400, "missing speech or noticeId")
        context_text = body.get("contextText")
        if context_text is not None and (
            request.url.path != "/speak/session" or not key or cancel or not body.get("callId")
            or not isinstance(context_text, str) or not context_text.strip()
        ):
            raise HTTPException(400, "invalid context update")
        for worker, nonce in list(active_workers.items()):
            if request.url.path == "/speak/session" and body.get("callId") != nonce:
                continue
            if cancel:
                worker.call_playback.withdraw(key)
            elif not worker.call_playback.enqueue(text[:1000], key, context_text[:1500] if context_text else None):
                raise HTTPException(429, "playback queue full")
            return {"ok": True, "workers": len(active_workers)}
        raise HTTPException(409, "no active call")

    @app.post("/session")
    async def create_session(request: Request):
        if not host_token or len(host_token) < 16:
            raise HTTPException(503, "VOICE_HOST_TOKEN is not configured")
        header = request.headers.get("Authorization", "")
        if not hmac.compare_digest(header.removeprefix("Bearer ").strip(), host_token):
            raise HTTPException(401, "Unauthorized")
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(400, "Invalid JSON") from None
        identity = {
            "tenant": str(body.get("tenant", "0")),
            "user": str(body.get("user", "0")),
            "device": str(body.get("device", "0")),
        }
        if body.get("agent"):
            identity["agent"] = str(body["agent"])[:40]
        if body.get("character"):
            identity["character"] = str(body["character"])
        token = issue_ticket(secret, identity)
        return {"mode": "webrtc", "ticket": token, "expiresIn": 45}

    @app.post("/offer")
    async def offer(request: Request):
        try:
            identity = verify_ticket(request.headers.get("Authorization", "").removeprefix("Bearer "), secret, used)
        except ValueError:
            raise HTTPException(401, "VOICE_EXPIRED") from None
        async with lock:
            if len(sessions) >= MAX_SESSIONS:
                for stale_id, (stale_connection, stale_task) in list(sessions.items()):
                    if stale_task.done() or stale_connection.pc.connectionState in ("closed", "failed"):
                        stale_task.cancel()
                        try:
                            await stale_connection.disconnect()
                        except Exception:
                            pass
                        sessions.pop(stale_id, None)
                if len(sessions) >= MAX_SESSIONS:
                    raise HTTPException(429, "VOICE_BUSY")
            raw = bytearray()
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > 64000:
                    raise HTTPException(413, "VOICE_REQUEST_TOO_LARGE")
            try:
                data = json.loads(raw)
                if data.get("type") != "offer" or not isinstance(data.get("sdp"), str):
                    raise ValueError("Invalid offer")
            except (ValueError, AttributeError):
                raise HTTPException(400, "VOICE_MALFORMED") from None

            # Lazy imports keep health/session/tests independent of the media stack.
            from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
            from pipecat.workers.runner import WorkerRunner
            from .pipeline import build_pipeline

            connection = SmallWebRTCConnection()
            try:
                await asyncio.wait_for(connection.initialize(sdp=data["sdp"], type="offer"), 15)
            except Exception:
                await connection.disconnect()
                raise HTTPException(503, "VOICE_INITIALIZATION_FAILED") from None
            try:
                worker = build_pipeline(connection, identity)
                active_workers[worker] = identity["nonce"]
            except Exception as error:
                logging.getLogger(__name__).warning("voice_pipeline_unavailable error_type=%s", type(error).__name__)
                await connection.disconnect()
                raise HTTPException(503, "VOICE_UNAVAILABLE") from None

            loop = asyncio.get_running_loop()
            started = loop.time()

            async def run():
                try:
                    runner = WorkerRunner(handle_sigint=False)
                    await runner.add_workers(worker)
                    await runner.run()
                except asyncio.CancelledError:
                    raise
                except Exception as error:
                    logging.getLogger("uvicorn.error").warning(
                        "voice_worker_failed exception=%s", type(error).__name__,
                    )
                    connection.send_app_message({"type": "voice", "state": "error", "code": "ended"})
                finally:
                    active_workers.pop(worker, None)
                    logging.getLogger("uvicorn.error").info(
                        "voice_session_finished state=%s duration_seconds=%d",
                        connection.pc.connectionState, int(loop.time() - started),
                    )
                    try:
                        await worker.cancel()
                    finally:
                        try:
                            await connection.disconnect()
                        finally:
                            sessions.pop(connection.pc_id, None)

            task = asyncio.create_task(run())
            sessions[connection.pc_id] = (connection, task)

            async def watch():
                was_connected = False
                interrupted_since = None
                while connection.pc_id in sessions:
                    await asyncio.sleep(3)
                    if task.done():
                        break
                    now = loop.time()
                    state = getattr(getattr(connection, "pc", None), "connectionState", None)
                    connected = state == "connected" and connection.is_connected()
                    if connected:
                        was_connected = True
                        interrupted_since = None
                        continue
                    if interrupted_since is None:
                        interrupted_since = now
                    reason = None
                    if state in ("closed", "failed"):
                        reason = state
                    elif was_connected and now - interrupted_since >= DISCONNECT_GRACE:
                        reason = "media_interrupted"
                    elif not was_connected and now - started >= ESTABLISH_TIMEOUT:
                        reason = "connection_timeout"
                    if reason:
                        logging.getLogger("uvicorn.error").info(
                            "voice_session_ended reason=%s duration_seconds=%d", reason, int(now - started),
                        )
                        task.cancel()
                        break

            asyncio.create_task(watch())
            return JSONResponse(connection.get_answer())

    @app.on_event("shutdown")
    async def shutdown():
        pending = list(sessions.values())
        for connection, task in pending:
            task.cancel()
        await asyncio.gather(*(task for _, task in pending), return_exceptions=True)

    return app


def main():
    import uvicorn

    options = {
        "host": os.environ.get("VOICE_BIND_HOST", "127.0.0.1"),
        "port": int(os.environ.get("VOICE_PORT", "48083")),
        "access_log": False,
    }
    cert = os.environ.get("VOICE_TLS_CERT", "").strip()
    key = os.environ.get("VOICE_TLS_KEY", "").strip()
    if cert and key:
        options["ssl_certfile"] = cert
        options["ssl_keyfile"] = key
    uvicorn.run(create_app(), **options)


if __name__ == "__main__":
    main()
