"""FastAPI server: hosts the BotEngine, exposes /ws and /api/*, serves web/."""
from __future__ import annotations

import sys
# Windows console default is cp1252 — emoji and box-drawing chars in log
# messages (▶ ✓ ✗ 📝 …) raise UnicodeEncodeError from print() and crash
# the task that emitted them. Reconfigure stdout/stderr to utf-8 with a
# replace fallback so logs are always writable.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    except (AttributeError, ValueError):
        pass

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


class AutoToggleBody(BaseModel):
    enabled: bool | None = None


class AutoConfigBody(BaseModel):
    size:       float | None = None
    order_type: str   | None = None


class ManualBuyBody(BaseModel):
    direction:  str
    size_usd:   float
    order_type: str = "FOK"


class ManualSellBody(BaseModel):
    direction:  str
    shares:     float
    order_type: str = "FOK"


def _require_clob() -> None:
    # Paper mode simulates fills in-process — no CLOB authentication needed.
    from config import STRAT_PAPER_MODE
    if STRAT_PAPER_MODE:
        return
    if engine._clob is None:
        raise HTTPException(status_code=503, detail="CLOB not authenticated")


@app.post("/api/auto/toggle")
async def auto_toggle(body: AutoToggleBody | None = None) -> dict:
    if body is not None and body.enabled is not None:
        engine.state.auto.enabled = body.enabled
        engine._broadcast_auto_state()
        engine.log("auto",
                   "Auto-trade ENABLED" if body.enabled else "Auto-trade DISABLED")
        from dataclasses import asdict
        return asdict(engine.state.auto)
    return engine.toggle_auto()


@app.post("/api/auto/config")
async def auto_config(body: AutoConfigBody) -> dict:
    return engine.set_auto_config(size=body.size, order_type=body.order_type)


@app.post("/api/manual/buy")
async def manual_buy(body: ManualBuyBody) -> dict:
    _require_clob()
    if engine.state.auto.busy:
        raise HTTPException(status_code=409, detail="Another order is in flight")
    direction = body.direction.upper()
    if direction not in ("UP", "DOWN"):
        raise HTTPException(status_code=400, detail="direction must be UP or DOWN")
    m = engine.state.market
    if not m:
        raise HTTPException(status_code=409, detail="No active market")
    token   = m.up_token if direction == "UP" else m.down_token
    book    = engine.state.up_asks if direction == "UP" else engine.state.down_asks
    price   = min(book.keys()) if book else 0.0
    if price <= 0:
        raise HTTPException(status_code=409, detail="No ask liquidity")
    await engine._place_buy(direction, token, price, body.size_usd, body.order_type, "Manual")
    return {"ok": True, "error": None}


@app.post("/api/manual/sell")
async def manual_sell(body: ManualSellBody) -> dict:
    _require_clob()
    if engine.state.auto.busy:
        raise HTTPException(status_code=409, detail="Another order is in flight")
    direction = body.direction.upper()
    if direction not in ("UP", "DOWN"):
        raise HTTPException(status_code=400, detail="direction must be UP or DOWN")
    m = engine.state.market
    if not m:
        raise HTTPException(status_code=409, detail="No active market")
    token   = m.up_token if direction == "UP" else m.down_token
    book    = engine.state.up_bids if direction == "UP" else engine.state.down_bids
    price   = max(book.keys()) if book else 0.0
    if price <= 0:
        raise HTTPException(status_code=409, detail="No bid liquidity")
    await engine._place_sell(direction, token, price, body.shares, body.order_type, "Manual")
    return {"ok": True, "error": None}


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
