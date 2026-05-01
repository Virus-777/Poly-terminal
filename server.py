"""FastAPI server: hosts the BotEngine, exposes /ws and /api/*, serves web/."""
from __future__ import annotations

import asyncio
import time
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from config import SERVER_HOST, SERVER_PORT
from engine import BotEngine

engine = BotEngine()


@asynccontextmanager
async def lifespan(app: FastAPI):
    await engine.start()
    try:
        yield
    finally:
        await engine.stop()


app = FastAPI(title="BTC 5M Bot", lifespan=lifespan)


# ── Health ────────────────────────────────────────────────────────────────────
@app.get("/api/health")
async def health() -> dict:
    return {"ok": True, "uptime_seconds": engine.uptime_seconds}


# ── State snapshot (debug) ────────────────────────────────────────────────────
@app.get("/api/state")
async def state_snapshot() -> JSONResponse:
    snap = engine.snapshot()
    return JSONResponse(snap)


# ── WebSocket ─────────────────────────────────────────────────────────────────
@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    queue = engine.subscribe()
    try:
        # Initial snapshot
        await ws.send_json(engine.snapshot())
        while True:
            ev = await queue.get()
            if ev.get("type") == "shutdown":
                break
            await ws.send_json(ev)
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        engine.unsubscribe(queue)


# ── Static files (frontend) ───────────────────────────────────────────────────
app.mount("/", StaticFiles(directory="web", html=True), name="web")


def main() -> None:
    import uvicorn
    uvicorn.run(
        "server:app",
        host=SERVER_HOST,
        port=SERVER_PORT,
        reload=False,
        log_level="info",
    )


if __name__ == "__main__":
    main()
