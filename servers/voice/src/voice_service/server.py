"""Standalone voice service: /health, /session, /offer. No tasks, history or LLM proxy."""
import asyncio
import hmac
import json
import os

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from loguru import logger

from .providers import required
from .tickets import issue_ticket, verify_ticket

MAX_SESSIONS = 4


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
        response = await call_next(request)
        response.headers.update({
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
        })
        return response

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": "ai-market-voice", "sessions": len(sessions), "maxSessions": MAX_SESSIONS}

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
        if body.get("character"):
            identity["character"] = str(body["character"])
        token = issue_ticket(secret, identity)
        return {"mode": "webrtc", "ticket": token, "expiresIn": 45}

    @app.post("/offer")
    async def offer(request: Request):
        try:
            identity = verify_ticket(request.headers.get("Authorization", "").removeprefix("Bearer "), secret, used)
        except ValueError:
            raise HTTPException(401, "语音会话凭据已失效，请重新打开") from None
        async with lock:
            if len(sessions) >= MAX_SESSIONS:
                raise HTTPException(429, "语音会话较多，请稍后重试")
            raw = bytearray()
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > 64000:
                    raise HTTPException(413, "请求过大")
            try:
                data = json.loads(raw)
                if data.get("type") != "offer" or not isinstance(data.get("sdp"), str):
                    raise ValueError("Invalid offer")
            except (ValueError, AttributeError):
                raise HTTPException(400, "会话请求格式不正确") from None

            # Lazy imports keep health/session/tests independent of the media stack.
            from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
            from pipecat.workers.runner import WorkerRunner
            from .pipeline import build_pipeline

            connection = SmallWebRTCConnection()
            try:
                await asyncio.wait_for(connection.initialize(sdp=data["sdp"], type="offer"), 15)
                worker = build_pipeline(connection, identity)
            except Exception:
                await connection.disconnect()
                raise HTTPException(503, "语音服务尚未就绪，请稍后重试") from None

            async def run():
                try:
                    runner = WorkerRunner(handle_sigint=False)
                    await runner.add_workers(worker)
                    await runner.run()
                except asyncio.CancelledError:
                    raise
                except Exception:
                    connection.send_app_message({"type": "voice", "state": "error", "message": "语音连接已结束，请重新打开"})
                finally:
                    try:
                        await worker.cancel()
                    finally:
                        try:
                            await connection.disconnect()
                        finally:
                            sessions.pop(connection.pc_id, None)

            task = asyncio.create_task(run())
            sessions[connection.pc_id] = (connection, task)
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

    uvicorn.run(
        create_app(),
        host=os.environ.get("VOICE_BIND_HOST", "127.0.0.1"),
        port=int(os.environ.get("VOICE_PORT", "48083")),
        access_log=False,
    )
