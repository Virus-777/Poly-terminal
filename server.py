"""FastAPI server: hosts the BotEngine, exposes /ws and /api/*, serves web/."""
from __future__ import annotations

import sys
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except (AttributeError, ValueError):
        pass

from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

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


app = FastAPI(title="BTC 5M Monitor", lifespan=lifespan)


@app.get("/api/health")
async def health() -> dict:
    return {"ok": True, "uptime_seconds": engine.uptime_seconds}


@app.get("/api/state")
async def state_snapshot() -> JSONResponse:
    snap = engine.snapshot()
    return JSONResponse(snap)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    queue = engine.subscribe()
    try:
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


import os as _os
_dist_dir = "web/dist"
if _os.path.isdir(_dist_dir):
    app.mount("/", StaticFiles(directory=_dist_dir, html=True), name="web")
else:
    print(f"[server] {_dist_dir!s} not found — skipping static mount. "
          "Run `cd web && npm run build` (or `npm run dev` in another terminal).")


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
