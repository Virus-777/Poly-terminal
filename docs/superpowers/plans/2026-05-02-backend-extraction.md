# Backend Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Textual TUI with a headless FastAPI service that exposes the existing trading bot's live state over a WebSocket and a small REST surface, so a future React frontend can render a Polymarket-style chart on top of unchanged trading logic.

**Architecture:** Single asyncio process. A new `BotEngine` class owns all live state (`EngineState` dataclass) and runs the existing workers (Pyth SSE, Polymarket WS, Chainlink, market poll, CLOB, positions/orders, preflight, auto-trade tick) as `asyncio.create_task` jobs. A new FastAPI app in `server.py` constructs the engine, mounts `/ws` for typed streaming events, exposes `/api/*` REST endpoints for actions, and serves a stub `web/index.html` at `/`. Existing `terminal.py` and `widgets.py` are deleted at cutover.

**Tech Stack:** Python 3.13, asyncio, FastAPI, Uvicorn, websockets, httpx, py-clob-client, python-dotenv, pytest.

**Reference spec:** [docs/superpowers/specs/2026-05-02-backend-extraction-design.md](../specs/2026-05-02-backend-extraction-design.md)

---

## Task 1: Project scaffolding

**Files:**
- Modify: `requirements.txt`
- Create: `tests/__init__.py`
- Create: `tests/conftest.py`
- Create: `web/index.html`
- Create: `engine.py` (empty placeholder, real content in Task 2)
- Modify: `config.py` (append SERVER_HOST, SERVER_PORT)
- Modify: `.gitignore` (ensure `.superpowers/` ignored if not already)

- [ ] **Step 1: Update requirements.txt**

Replace the contents of `requirements.txt` with:

```
fastapi>=0.115
uvicorn[standard]>=0.32
websockets>=12.0
httpx>=0.27.0
python-dotenv>=1.0.0
py-clob-client>=0.34.0
pytest>=8.0
pytest-asyncio>=0.24
```

(`textual` and `rich` are removed; `pytest` and `pytest-asyncio` are added for unit tests. The `rich` dependency was only used inside Textual rendering paths, which are deleted in Task 17.)

- [ ] **Step 2: Install dependencies**

Run: `pip install -r requirements.txt`
Expected: succeeds. `pip show fastapi uvicorn pytest pytest-asyncio` confirms presence.

- [ ] **Step 3: Add SERVER_HOST and SERVER_PORT to config.py**

Append to `config.py` after line 22 (`STRAT_IDLE_BELOW_SECS = ...`):

```python
# ── Server ────────────────────────────────────────────────────────────────────
SERVER_HOST  = os.getenv("SERVER_HOST", "127.0.0.1")
SERVER_PORT  = int(os.getenv("SERVER_PORT", "8000"))
```

- [ ] **Step 4: Create tests directory**

Create `tests/__init__.py` empty.

Create `tests/conftest.py`:

```python
import pytest


@pytest.fixture
def anyio_backend():
    return "asyncio"
```

- [ ] **Step 5: Create web/ directory with stub index.html**

Create `web/index.html`:

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>BTC 5M Bot</title>
  <style>
    body { font-family: ui-sans-serif, system-ui; background: #0d0d0d; color: #ddd;
           padding: 2rem; line-height: 1.5; }
    code { background: #1a1a2a; padding: 0.1rem 0.4rem; border-radius: 3px; }
  </style>
</head>
<body>
  <h1>BTC 5M Bot — backend running</h1>
  <p>The trading service is live. The browser UI ships in sub-project #2.</p>
  <p>Connect a WebSocket client to <code>ws://127.0.0.1:8000/ws</code> to see
     live price, orderbook, position, and log events.</p>
  <p>REST endpoints under <code>/api/</code>: <code>GET /api/health</code>,
     <code>GET /api/state</code>, <code>POST /api/auto/toggle</code>,
     <code>POST /api/auto/config</code>, <code>POST /api/manual/buy</code>,
     <code>POST /api/manual/sell</code>.</p>
</body>
</html>
```

- [ ] **Step 6: Verify .gitignore includes .superpowers/**

Run: `grep -F '.superpowers' .gitignore`
If absent, append to `.gitignore`:

```
.superpowers/
```

- [ ] **Step 7: Create empty engine.py placeholder**

Create `engine.py`:

```python
"""BotEngine — headless trading core. Real implementation in Task 2."""
```

- [ ] **Step 8: Commit**

```bash
git add requirements.txt config.py tests/__init__.py tests/conftest.py web/index.html engine.py .gitignore
git commit -m "Add scaffolding for backend extraction (deps, tests/, web/, engine.py stub)"
```

---

## Task 2: Engine state dataclasses

**Files:**
- Modify: `engine.py`
- Create: `tests/test_engine_state.py`

- [ ] **Step 1: Write failing test for EngineState defaults**

Create `tests/test_engine_state.py`:

```python
from engine import AutoState, EngineState, Holding


def test_engine_state_defaults():
    s = EngineState()
    assert s.btc_price == 0.0
    assert s.btc_prev == 0.0
    assert s.target_price == 0.0
    assert s.pyth_connected is False
    assert s.poly_connected is False
    assert s.clob_authenticated is False
    assert s.balance == -1.0
    assert s.market is None
    assert s.up_bids == {}
    assert s.up_asks == {}
    assert s.down_bids == {}
    assert s.down_asks == {}
    assert s.spot_history == []
    assert s.positions == []
    assert s.open_orders == []


def test_auto_state_defaults():
    a = AutoState()
    assert a.enabled is False
    assert a.order_type == "FOK"
    assert a.busy is False
    assert a.signal_pending is False
    assert a.buy_count == 0
    assert a.holding_up is None
    assert a.holding_down is None


def test_holding_construction():
    h = Holding(direction="UP", token="0xabc", entry_price=0.78, shares=12.5, ts="01-15 14:32")
    assert h.direction == "UP"
    assert h.shares == 12.5
```

- [ ] **Step 2: Run failing tests**

Run: `pytest tests/test_engine_state.py -v`
Expected: ImportError (AutoState/EngineState/Holding not defined).

- [ ] **Step 3: Implement dataclasses**

Replace the contents of `engine.py` with:

```python
"""BotEngine — headless trading core."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from config import AUTO_SIZE_DEFAULT
from models import BtcMarket, OpenOrder, Position


@dataclass
class Holding:
    direction:    str          # "UP" or "DOWN"
    token:        str
    entry_price:  float
    shares:       float
    ts:           str          # display timestamp, "MM-DD HH:MM"


@dataclass
class AutoState:
    enabled:        bool  = False
    size:           float = AUTO_SIZE_DEFAULT
    order_type:     str   = "FOK"
    busy:           bool  = False
    signal_pending: bool  = False
    buy_count:      int   = 0
    holding_up:     Optional[Holding] = None
    holding_down:   Optional[Holding] = None


@dataclass
class EngineState:
    # ── Price feeds ─────────────────────────────────────────────────────────
    btc_price:        float = 0.0
    btc_prev:         float = 0.0
    target_price:     float = 0.0
    chainlink_price:  float = 0.0
    chainlink_ts:     float = 0.0
    spot_history:     list  = field(default_factory=list)   # [(ts, price), ...]
    # ── Connections ─────────────────────────────────────────────────────────
    pyth_connected:      bool = False
    poly_connected:      bool = False
    clob_authenticated:  bool = False
    # ── Market window ───────────────────────────────────────────────────────
    market:    Optional[BtcMarket] = None
    target_ts: float = 0.0
    # ── Order book ──────────────────────────────────────────────────────────
    up_bids:    dict = field(default_factory=dict)
    up_asks:    dict = field(default_factory=dict)
    down_bids:  dict = field(default_factory=dict)
    down_asks:  dict = field(default_factory=dict)
    # ── Wallet ──────────────────────────────────────────────────────────────
    balance:        float = -1.0
    portfolio_val:  float = 0.0
    # ── Polymarket positions / open orders ──────────────────────────────────
    positions:    list = field(default_factory=list)
    open_orders:  list = field(default_factory=list)
    # ── Auto-trade ──────────────────────────────────────────────────────────
    auto: AutoState = field(default_factory=AutoState)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_engine_state.py -v`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_state.py
git commit -m "Add EngineState, AutoState, Holding dataclasses"
```

---

## Task 3: BotEngine skeleton — start/stop, log ring buffer, log markup stripping

**Files:**
- Modify: `engine.py`
- Create: `tests/test_engine_log.py`

- [ ] **Step 1: Write failing tests for log helpers**

Create `tests/test_engine_log.py`:

```python
import pytest

from engine import BotEngine, _strip_markup, _infer_level_and_source


def test_strip_markup_removes_rich_tags():
    assert _strip_markup("[cyan]Pyth[/cyan] Connected") == "Pyth Connected"
    assert _strip_markup("[bold red]✗ FAILED[/bold red]: nope") == "✗ FAILED: nope"
    assert _strip_markup("plain text") == "plain text"


def test_infer_level_and_source():
    src, lvl = _infer_level_and_source("[cyan]Pyth[/cyan] Connecting…")
    assert src == "pyth"
    assert lvl == "info"

    src, lvl = _infer_level_and_source("[yellow]Auto[/yellow] CLOB not ready")
    assert src == "auto"
    assert lvl == "warn"

    src, lvl = _infer_level_and_source("[bold red]✗ BUY UP FAILED[/bold red]")
    assert src is None
    assert lvl == "error"


@pytest.mark.asyncio
async def test_engine_log_ring_buffer():
    eng = BotEngine()
    eng.log("test", "first")
    eng.log("test", "second")
    eng.log("test", "third")
    history = eng.recent_logs()
    assert len(history) == 3
    assert history[0]["msg"] == "first"
    assert history[2]["source"] == "test"
    assert history[2]["level"] == "info"
```

- [ ] **Step 2: Run failing tests**

Run: `pytest tests/test_engine_log.py -v`
Expected: ImportError or AttributeError for `BotEngine`, `_strip_markup`, `_infer_level_and_source`.

- [ ] **Step 3: Implement the helpers and BotEngine skeleton**

Append to `engine.py`:

```python
import asyncio
import re
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from typing import Awaitable, Callable, Optional


# ── Log helpers ───────────────────────────────────────────────────────────────
_MARKUP_RE = re.compile(r"\[/?[^\[\]]*\]")
_KNOWN_SOURCES = {
    "pyth", "poly", "polyws", "auto", "clob", "market", "chainlink",
    "preflight", "approve", "engine",
}


def _strip_markup(s: str) -> str:
    """Remove Rich markup tags like [cyan]…[/cyan]."""
    return _MARKUP_RE.sub("", s)


def _infer_level_and_source(raw_msg: str) -> tuple[Optional[str], str]:
    """Look at the original Rich-markup string and infer (source, level).

    Source: first known tag-name found inside any [color]TAG[/color] segment.
    Level: keywords in the markup or stripped text.
    """
    # Try to find a known source word inside the first markup pair
    src: Optional[str] = None
    for m in re.finditer(r"\[([^\[\]/]+)\]([^\[\]]+)\[/[^\[\]]+\]", raw_msg):
        candidate = m.group(2).strip().lower()
        if candidate in _KNOWN_SOURCES:
            src = candidate
            break
        # Sometimes the tag wraps a noun like "PolyWS"
        if candidate.lower() == "polyws":
            src = "poly"
            break

    plain = _strip_markup(raw_msg).lower()
    markup = raw_msg.lower()
    if "red" in markup or "error" in plain or "failed" in plain or "✗" in plain:
        lvl = "error"
    elif "yellow" in markup or "warn" in plain or "missing" in plain:
        lvl = "warn"
    else:
        lvl = "info"
    return src, lvl


# ── Engine ────────────────────────────────────────────────────────────────────
class BotEngine:
    """Headless trading core. No HTTP/WebSocket awareness."""

    LOG_BUFFER_SIZE = 500

    def __init__(self) -> None:
        self.state = EngineState()
        self._lock = asyncio.Lock()
        self._tasks: list[asyncio.Task] = []
        self._subscribers: list[asyncio.Queue] = []
        self._log_buffer: deque[dict] = deque(maxlen=self.LOG_BUFFER_SIZE)
        self._started_at: float = 0.0
        self._stopped: bool = False

    # ── Lifecycle ─────────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Launch all worker tasks. Returns immediately; workers run in background."""
        self._started_at = time.time()
        # Workers attach themselves in subsequent tasks. For now, start() is a no-op
        # placeholder. Each worker port (Tasks 5-13) appends its task here.
        self.log("engine", "BotEngine started")

    async def stop(self) -> None:
        """Cancel all worker tasks and disconnect subscribers."""
        self._stopped = True
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            try:
                await t
            except (asyncio.CancelledError, Exception):
                pass
        self._tasks.clear()
        # Signal subscribers to terminate
        for q in self._subscribers:
            try:
                q.put_nowait({"type": "shutdown", "ts": time.time(), "data": {}})
            except asyncio.QueueFull:
                pass
        self.log("engine", "BotEngine stopped")

    @property
    def uptime_seconds(self) -> float:
        return time.time() - self._started_at if self._started_at else 0.0

    # ── Logging ───────────────────────────────────────────────────────────────
    def log(self, source: str, msg: str, level: str = "info") -> None:
        """Append a structured log entry, broadcast it, and print to stdout.

        If `source` is empty, infer it from Rich-markup in `msg`.
        """
        ts = time.time()
        if not source:
            inferred_src, inferred_lvl = _infer_level_and_source(msg)
            source = inferred_src or "engine"
            if level == "info":
                level = inferred_lvl
        clean = _strip_markup(msg)
        entry = {"ts": ts, "source": source, "level": level, "msg": clean}
        self._log_buffer.append(entry)
        print(f"[{datetime.fromtimestamp(ts).strftime('%H:%M:%S')}] "
              f"{source:>9}  {clean}")
        self.broadcast({"type": "log", "ts": ts, "data": entry})

    def log_markup(self, raw_msg: str) -> None:
        """Backwards-compat for call sites that still pass Rich markup.

        Infers source and level from the markup, then strips and logs.
        """
        src, lvl = _infer_level_and_source(raw_msg)
        self.log(src or "engine", raw_msg, lvl)

    def recent_logs(self) -> list[dict]:
        return list(self._log_buffer)

    # ── Daily trade log ──────────────────────────────────────────────────────
    def log_trade(self, msg: str) -> None:
        """Append a plain-text line to logs/YYYY-MM-DD.log (strips Rich markup)."""
        try:
            log_dir = Path("logs")
            log_dir.mkdir(exist_ok=True)
            date_str = datetime.now().strftime("%Y-%m-%d")
            log_path = log_dir / f"{date_str}.log"
            clean = _strip_markup(msg)
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(f"{ts}  {clean}\n")
        except Exception:
            pass

    # ── Pub/sub (real implementation in Task 4) ──────────────────────────────
    def broadcast(self, event: dict) -> None:
        """Fan out an event to every subscriber. Implementation in Task 4."""
        for q in self._subscribers:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                # drop oldest, then enqueue
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    q.put_nowait(event)
                except asyncio.QueueFull:
                    pass
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_engine_log.py -v`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_log.py
git commit -m "Add BotEngine skeleton with structured logging"
```

---

## Task 4: Subscriber pattern with bounded queues

**Files:**
- Modify: `engine.py`
- Create: `tests/test_engine_pubsub.py`

- [ ] **Step 1: Write failing tests for subscribe/unsubscribe and backpressure**

Create `tests/test_engine_pubsub.py`:

```python
import asyncio

import pytest

from engine import BotEngine


@pytest.mark.asyncio
async def test_subscribe_receives_events():
    eng = BotEngine()
    q = eng.subscribe()
    eng.broadcast({"type": "test", "ts": 1.0, "data": {"x": 42}})
    ev = await asyncio.wait_for(q.get(), timeout=0.5)
    assert ev["type"] == "test"
    assert ev["data"]["x"] == 42


@pytest.mark.asyncio
async def test_unsubscribe_stops_receiving():
    eng = BotEngine()
    q = eng.subscribe()
    eng.unsubscribe(q)
    eng.broadcast({"type": "test", "ts": 1.0, "data": {}})
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(q.get(), timeout=0.05)


@pytest.mark.asyncio
async def test_full_queue_drops_oldest():
    eng = BotEngine(subscriber_queue_size=2)
    q = eng.subscribe()
    eng.broadcast({"type": "a", "ts": 1.0, "data": {}})
    eng.broadcast({"type": "b", "ts": 2.0, "data": {}})
    eng.broadcast({"type": "c", "ts": 3.0, "data": {}})  # forces drop
    received = []
    while not q.empty():
        received.append(await q.get())
    types = [e["type"] for e in received]
    # oldest ("a") was dropped
    assert types == ["b", "c"]


@pytest.mark.asyncio
async def test_initial_snapshot_has_recent_logs():
    eng = BotEngine()
    eng.log("test", "hello")
    eng.log("test", "world")
    snap = eng.snapshot()
    assert snap["type"] == "snapshot"
    assert "logs" in snap["data"]
    assert any(l["msg"] == "hello" for l in snap["data"]["logs"])
    assert "state" in snap["data"]
```

- [ ] **Step 2: Run failing tests**

Run: `pytest tests/test_engine_pubsub.py -v`
Expected: AttributeError on `subscribe`, `unsubscribe`, `snapshot`, or constructor argument.

- [ ] **Step 3: Implement subscribe/unsubscribe/snapshot**

In `engine.py`, modify `BotEngine.__init__` to accept queue size, add `subscribe`, `unsubscribe`, and `snapshot` methods. Replace the existing `__init__` with:

```python
    def __init__(self, subscriber_queue_size: int = 256) -> None:
        self.state = EngineState()
        self._lock = asyncio.Lock()
        self._tasks: list[asyncio.Task] = []
        self._subscribers: list[asyncio.Queue] = []
        self._subscriber_queue_size = subscriber_queue_size
        self._log_buffer: deque[dict] = deque(maxlen=self.LOG_BUFFER_SIZE)
        self._started_at: float = 0.0
        self._stopped: bool = False
```

Add these methods (right after the existing `broadcast` method):

```python
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self._subscriber_queue_size)
        self._subscribers.append(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        try:
            self._subscribers.remove(q)
        except ValueError:
            pass

    def snapshot(self) -> dict:
        """Build a one-shot snapshot of the full engine state for new subscribers."""
        from dataclasses import asdict
        return {
            "type": "snapshot",
            "ts":   time.time(),
            "data": {
                "state": asdict(self.state),
                "logs":  list(self._log_buffer),
            },
        }
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_engine_pubsub.py -v`
Expected: 4 passed.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_pubsub.py
git commit -m "Add pub/sub with bounded queues and snapshot support to BotEngine"
```

---

## Task 5: Port Pyth SSE worker

**Files:**
- Modify: `engine.py`

This task ports [terminal.py:329-388](../../../terminal.py#L329-L388) into `BotEngine`. The new method drops widget access and writes to `state` directly. Behavior parity is required.

- [ ] **Step 1: Add Pyth worker method to BotEngine**

Add to `engine.py` (top of file, additional imports):

```python
import json
import socket

import httpx
import websockets

from config import (
    PYTH_BTC_ID,
    STRAT_MOMENTUM_WINDOW,
)
from models import _btc_slug
```

Add to `BotEngine` class (anywhere after `broadcast`, before `start`):

```python
    # ── Worker: Pyth SSE price feed ──────────────────────────────────────────
    async def _worker_pyth(self) -> None:
        url = f"https://hermes.pyth.network/v2/updates/price/stream?ids[]={PYTH_BTC_ID}"
        self.log("pyth", "Connecting (SSE)…")
        while not self._stopped:
            try:
                async with httpx.AsyncClient(timeout=None) as c:
                    async with c.stream(
                        "GET", url,
                        timeout=httpx.Timeout(connect=8, read=None, write=8, pool=8),
                    ) as resp:
                        self._set_pyth_connected(True)
                        self.log("pyth", "Connected")
                        async for line in resp.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            data = json.loads(line[5:])
                            parsed = data.get("parsed", [])
                            if not parsed:
                                continue
                            p = parsed[0]["price"]
                            price = float(p["price"]) * (10 ** int(p["expo"]))
                            self._on_pyth_tick(price)
            except Exception as e:
                self._set_pyth_connected(False)
                self.log("pyth", f"Disconnected – {e}", level="warn")
                await asyncio.sleep(3)

    def _set_pyth_connected(self, ok: bool) -> None:
        if self.state.pyth_connected != ok:
            self.state.pyth_connected = ok
            self.broadcast({
                "type": "connection",
                "ts":   time.time(),
                "data": {
                    "pyth": self.state.pyth_connected,
                    "poly": self.state.poly_connected,
                    "clob": self.state.clob_authenticated,
                },
            })

    def _on_pyth_tick(self, price: float) -> None:
        prev = self.state.btc_price or price
        self.state.btc_prev  = prev
        self.state.btc_price = price

        now = time.time()
        self.state.spot_history.append((now, price))
        cutoff = now - 310
        self.state.spot_history = [(t, p) for t, p in self.state.spot_history if t >= cutoff]

        # btc_tick — high frequency
        self.broadcast({
            "type": "btc_tick",
            "ts":   now,
            "data": {"price": price, "prev": prev},
        })

        # Compute momentum over configured window (used by strategy in Task 13)
        _p2s = next(
            (p for t, p in reversed(self.state.spot_history)
             if now - t >= STRAT_MOMENTUM_WINDOW),
            None,
        )
        change_2s = (price - _p2s) if _p2s is not None else 0.0

        # Strategy hook — populated in Task 13
        if hasattr(self, "_on_price_tick"):
            self._on_price_tick(price, change_2s)
```

- [ ] **Step 2: Wire the worker into start()**

Replace the body of `BotEngine.start()` with:

```python
    async def start(self) -> None:
        self._started_at = time.time()
        self._tasks.append(asyncio.create_task(self._worker_pyth(), name="pyth"))
        self.log("engine", "BotEngine started")
```

- [ ] **Step 3: Smoke test the worker manually**

Run a quick scratch script:

```bash
python -c "
import asyncio
from engine import BotEngine

async def main():
    e = BotEngine()
    q = e.subscribe()
    await e.start()
    seen = 0
    while seen < 3:
        ev = await asyncio.wait_for(q.get(), timeout=15)
        if ev['type'] == 'btc_tick':
            print('tick', ev['data']['price'])
            seen += 1
    await e.stop()

asyncio.run(main())
"
```

Expected: prints three BTC prices within ~5-10 seconds.

- [ ] **Step 4: Commit**

```bash
git add engine.py
git commit -m "Port Pyth SSE worker into BotEngine"
```

---

## Task 6: Port market rotation worker

**Files:**
- Modify: `engine.py`

Ports [terminal.py:389-439](../../../terminal.py#L389-L439).

- [ ] **Step 1: Add market loop method**

Add to `engine.py` (additional import at top):

```python
from api import fetch_market
```

Add the method to `BotEngine`:

```python
    # ── Worker: Market rotation every 30s ────────────────────────────────────
    async def _worker_market_loop(self) -> None:
        last_slug = ""
        while not self._stopped:
            slug   = _btc_slug()
            market = await fetch_market(slug)
            if market:
                if slug != last_slug:
                    self.log("market", slug)
                    last_slug = slug
                    await self._on_market_rotation(market)
                self.state.market = market
                self.broadcast({
                    "type": "market",
                    "ts":   time.time(),
                    "data": {
                        "slug":       market.slug,
                        "end_ts":     market.end_ts,
                        "up_token":   market.up_token,
                        "down_token": market.down_token,
                        "up_price":   market.up_price,
                        "down_price": market.down_price,
                    },
                })
            else:
                self.log("market", f"Not found: {slug}", level="warn")
            await asyncio.sleep(30)

    async def _on_market_rotation(self, market) -> None:
        async with self._lock:
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # Reset auto-trade position state on rotation
            self.state.auto.holding_up   = None
            self.state.auto.holding_down = None
            self.state.auto.buy_count    = 0
            # Strategy resets prev price for momentum calc
            self.state.spot_history = []
        self.broadcast({
            "type": "chart_history",
            "ts":   time.time(),
            "data": {"points": []},
        })
        self.broadcast({
            "type": "auto_state",
            "ts":   time.time(),
            "data": _auto_state_dict(self.state.auto),
        })
```

Add a top-level helper at the bottom of `engine.py`:

```python
def _auto_state_dict(a: AutoState) -> dict:
    from dataclasses import asdict
    return asdict(a)
```

- [ ] **Step 2: Register the worker in start()**

Update `BotEngine.start()`:

```python
    async def start(self) -> None:
        self._started_at = time.time()
        self._tasks.append(asyncio.create_task(self._worker_pyth(),         name="pyth"))
        self._tasks.append(asyncio.create_task(self._worker_market_loop(),  name="market-loop"))
        self.log("engine", "BotEngine started")
```

- [ ] **Step 3: Write a unit test for market rotation reset**

Create `tests/test_market_rotation.py`:

```python
import pytest

from engine import BotEngine, Holding
from models import BtcMarket


@pytest.mark.asyncio
async def test_market_rotation_clears_state():
    eng = BotEngine()
    eng.state.up_bids[0.5]   = 100.0
    eng.state.up_asks[0.5]   = 100.0
    eng.state.down_bids[0.5] = 100.0
    eng.state.down_asks[0.5] = 100.0
    eng.state.target_price = 78000.0
    eng.state.spot_history.append((1.0, 78000.0))
    eng.state.auto.holding_up = Holding("UP", "0x1", 0.78, 12.0, "01-15 14:00")
    eng.state.auto.buy_count  = 2

    market = BtcMarket(
        slug="btc-updown-5m-1234567890",
        condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1234567890.0 + 300,
    )
    await eng._on_market_rotation(market)

    assert eng.state.up_bids   == {}
    assert eng.state.up_asks   == {}
    assert eng.state.down_bids == {}
    assert eng.state.down_asks == {}
    assert eng.state.target_price == 0.0
    assert eng.state.spot_history == []
    assert eng.state.auto.holding_up is None
    assert eng.state.auto.buy_count  == 0
```

- [ ] **Step 4: Run test**

Run: `pytest tests/test_market_rotation.py -v`
Expected: 1 passed.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_market_rotation.py
git commit -m "Port market rotation worker; reset state on window change"
```

---

## Task 7: Port Polymarket price-to-beat worker

**Files:**
- Modify: `engine.py`

Ports [terminal.py:441-486](../../../terminal.py#L441-L486).

- [ ] **Step 1: Add the worker method**

Add at top of `engine.py`:

```python
from datetime import datetime, timezone

from models import _fmt_usd
```

Add to `BotEngine`:

```python
    # ── Worker: Polymarket price-to-beat (openPrice) ─────────────────────────
    async def _worker_poly_price_to_beat(self) -> None:
        """Poll polymarket.com/api/crypto/crypto-price for openPrice (target)."""
        last_slug = ""
        while not self._stopped:
            await asyncio.sleep(3)
            m = self.state.market
            if not m or self.state.target_price:
                continue
            if m.slug != last_slug:
                last_slug = m.slug
            start_ts  = m.end_ts - 300
            end_iso   = datetime.fromtimestamp(m.end_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            start_iso = datetime.fromtimestamp(start_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            url = (
                "https://polymarket.com/api/crypto/crypto-price"
                f"?symbol=BTC&eventStartTime={start_iso}"
                f"&variant=fiveminute&endDate={end_iso}"
            )
            try:
                async with httpx.AsyncClient(timeout=8) as c:
                    r = await c.get(url)
                    if r.status_code != 200:
                        continue
                    data = r.json()
                    open_price = data.get("openPrice")
                    if open_price:
                        self.state.target_price = float(open_price)
                        self.log("market", f"Price-to-beat {_fmt_usd(float(open_price))}")
                        self.broadcast({
                            "type": "target",
                            "ts":   time.time(),
                            "data": {"price": float(open_price)},
                        })
            except Exception as e:
                self.log("market", f"Price-to-beat fetch error: {e}", level="warn")
```

- [ ] **Step 2: Register in start()**

Update `BotEngine.start()`:

```python
    async def start(self) -> None:
        self._started_at = time.time()
        self._tasks.append(asyncio.create_task(self._worker_pyth(),                name="pyth"))
        self._tasks.append(asyncio.create_task(self._worker_market_loop(),         name="market-loop"))
        self._tasks.append(asyncio.create_task(self._worker_poly_price_to_beat(),  name="price-to-beat"))
        self.log("engine", "BotEngine started")
```

- [ ] **Step 3: Commit**

```bash
git add engine.py
git commit -m "Port Polymarket price-to-beat worker"
```

---

## Task 8: Port Chainlink live worker

**Files:**
- Modify: `engine.py`

Ports [terminal.py:488-534](../../../terminal.py#L488-L534).

- [ ] **Step 1: Add the worker method to BotEngine**

```python
    # ── Worker: Live Chainlink BTC/USD (P_current) ───────────────────────────
    async def _worker_chainlink_live(self) -> None:
        sub = {"action": "subscribe", "subscriptions": [{
            "topic":   "crypto_prices_chainlink",
            "type":    "*",
            "filters": "{\"symbol\":\"btc/usd\"}",
        }]}
        retry_delay = 3
        while not self._stopped:
            try:
                async with websockets.connect(
                    "wss://ws-live-data.polymarket.com",
                    ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    retry_delay = 3
                    await ws.send(json.dumps(sub))
                    last_ping = 0.0
                    while not self._stopped:
                        now = time.time()
                        if now - last_ping >= 5.0:
                            await ws.send("PING")
                            last_ping = now
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=6)
                        except asyncio.TimeoutError:
                            continue
                        if raw in ("PONG", "PING"):
                            continue
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            continue
                        if msg.get("topic") != "crypto_prices_chainlink":
                            continue
                        payload = msg.get("payload") or {}
                        if str(payload.get("symbol", "")).lower() != "btc/usd":
                            continue
                        val = payload.get("value")
                        if val:
                            self.state.chainlink_price = float(val)
                            self.state.chainlink_ts    = time.time()
                            self.broadcast({
                                "type": "chainlink",
                                "ts":   self.state.chainlink_ts,
                                "data": {"price": self.state.chainlink_price},
                            })
            except Exception as e:
                self.log("chainlink", f"live error: {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)
```

- [ ] **Step 2: Register in start()**

Append to `BotEngine.start()`:

```python
        self._tasks.append(asyncio.create_task(self._worker_chainlink_live(),  name="chainlink"))
```

- [ ] **Step 3: Commit**

```bash
git add engine.py
git commit -m "Port Chainlink live worker"
```

---

## Task 9: Port Polymarket orderbook WS worker (with coalescing)

**Files:**
- Modify: `engine.py`
- Create: `tests/test_orderbook_coalesce.py`

Ports [terminal.py:536-669](../../../terminal.py#L536-L669) plus adds coalescing.

- [ ] **Step 1: Add config import**

Add to `engine.py`:

```python
from config import POLY_WS_URL
```

- [ ] **Step 2: Add the worker and coalescing helper**

Add to `BotEngine.__init__` (right after `self._stopped = False`):

```python
        self._ob_dirty: bool = False
        self._ob_flusher_task: Optional[asyncio.Task] = None
```

Add the methods to `BotEngine`:

```python
    # ── Worker: Polymarket WS orderbook ──────────────────────────────────────
    async def _worker_poly_ws(self) -> None:
        self.log("poly", "Waiting for market…")
        current_up_token = ""
        retry_delay = 3
        while not self._stopped:
            if not self.state.market:
                await asyncio.sleep(1)
                continue
            market     = self.state.market
            up_token   = market.up_token
            down_token = market.down_token
            token_ids  = [up_token, down_token]
            if up_token == current_up_token:
                await asyncio.sleep(1)
                continue
            current_up_token = up_token
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.log("poly", "Subscribing…")
            try:
                async with websockets.connect(
                    POLY_WS_URL, ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    await ws.send(json.dumps({
                        "assets_ids":             token_ids,
                        "type":                   "market",
                        "initial_dump":           True,
                        "level":                  2,
                        "custom_feature_enabled": True,
                    }))
                    self._set_poly_connected(True)
                    retry_delay = 3
                    self.log("poly", "Connected")
                    while not self._stopped:
                        if self.state.market and self.state.market.up_token != current_up_token:
                            break
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=12)
                        except asyncio.TimeoutError:
                            await ws.send("PING")
                            continue
                        if raw == "PONG":
                            continue
                        events = json.loads(raw)
                        if isinstance(events, dict):
                            events = [events]
                        for ev in events:
                            self._apply_poly_ws_event(ev, up_token, down_token)
            except Exception as e:
                self._set_poly_connected(False)
                self.log("poly", f"Error – {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)
                current_up_token = ""

    def _set_poly_connected(self, ok: bool) -> None:
        if self.state.poly_connected != ok:
            self.state.poly_connected = ok
            self.broadcast({
                "type": "connection",
                "ts":   time.time(),
                "data": {
                    "pyth": self.state.pyth_connected,
                    "poly": self.state.poly_connected,
                    "clob": self.state.clob_authenticated,
                },
            })

    def _apply_poly_ws_event(self, ev: dict, up_token: str, down_token: str) -> None:
        asset = ev.get("asset_id", "")
        is_up   = (asset == up_token)
        is_down = (asset == down_token)
        if not is_up and not is_down:
            return
        etype = ev.get("event_type", "")

        if etype == "book":
            bids = {float(b["price"]): float(b["size"]) for b in ev.get("bids", []) if float(b["size"]) > 0}
            asks = {float(a["price"]): float(a["size"]) for a in ev.get("asks", []) if float(a["size"]) > 0}
            if is_up:
                self.state.up_bids = bids
                self.state.up_asks = asks
            else:
                self.state.down_bids = bids
                self.state.down_asks = asks
            self._mark_ob_dirty()

        elif etype == "price_change":
            price = float(ev.get("price", 0))
            size  = float(ev.get("size", 0))
            side  = ev.get("side", "")
            if is_up:
                book = self.state.up_bids if side == "BUY" else self.state.up_asks
            else:
                book = self.state.down_bids if side == "BUY" else self.state.down_asks
            if size == 0:
                book.pop(price, None)
            else:
                book[price] = size
            self._mark_ob_dirty()

        elif etype == "last_trade_price":
            lp = float(ev.get("price", 0))
            m = self.state.market
            if m and lp > 0:
                if is_up:
                    m.up_price   = lp
                    m.down_price = round(1.0 - lp, 4)
                else:
                    m.down_price = lp
                    m.up_price   = round(1.0 - lp, 4)
                self.broadcast({
                    "type": "market",
                    "ts":   time.time(),
                    "data": {
                        "slug":       m.slug,
                        "end_ts":     m.end_ts,
                        "up_token":   m.up_token,
                        "down_token": m.down_token,
                        "up_price":   m.up_price,
                        "down_price": m.down_price,
                    },
                })

    # ── Orderbook coalescing (100 ms) ────────────────────────────────────────
    def _mark_ob_dirty(self) -> None:
        self._ob_dirty = True
        if self._ob_flusher_task is None or self._ob_flusher_task.done():
            self._ob_flusher_task = asyncio.create_task(self._ob_flusher())

    async def _ob_flusher(self) -> None:
        await asyncio.sleep(0.1)
        if not self._ob_dirty:
            return
        self._ob_dirty = False
        s = self.state
        up_buy    = min(s.up_asks.keys())   if s.up_asks   else 0.0
        up_sell   = max(s.up_bids.keys())   if s.up_bids   else 0.0
        down_buy  = min(s.down_asks.keys()) if s.down_asks else 0.0
        down_sell = max(s.down_bids.keys()) if s.down_bids else 0.0
        self.broadcast({
            "type": "orderbook",
            "ts":   time.time(),
            "data": {
                "up_bids":   list(s.up_bids.items()),
                "up_asks":   list(s.up_asks.items()),
                "down_bids": list(s.down_bids.items()),
                "down_asks": list(s.down_asks.items()),
                "up_buy":    up_buy,
                "up_sell":   up_sell,
                "down_buy":  down_buy,
                "down_sell": down_sell,
            },
        })
```

- [ ] **Step 3: Register the worker in start()**

Append to `start()`:

```python
        self._tasks.append(asyncio.create_task(self._worker_poly_ws(),  name="poly-ws"))
```

- [ ] **Step 4: Write coalescing test**

Create `tests/test_orderbook_coalesce.py`:

```python
import asyncio

import pytest

from engine import BotEngine


@pytest.mark.asyncio
async def test_burst_collapses_to_one_orderbook_event():
    eng = BotEngine()
    q = eng.subscribe()

    eng.state.up_bids = {0.40: 100.0}
    eng.state.up_asks = {0.45: 100.0}

    # Three fast updates within the 100 ms coalesce window
    eng._mark_ob_dirty()
    await asyncio.sleep(0.02)
    eng.state.up_asks = {0.46: 50.0}
    eng._mark_ob_dirty()
    await asyncio.sleep(0.02)
    eng.state.up_asks = {0.47: 25.0}
    eng._mark_ob_dirty()

    await asyncio.sleep(0.15)

    events = []
    while not q.empty():
        events.append(await q.get())
    ob_events = [e for e in events if e["type"] == "orderbook"]
    # Should be exactly 1 (all three dirty marks coalesced)
    assert len(ob_events) == 1
    # And it reflects the latest state (0.47 ask)
    assert dict(ob_events[0]["data"]["up_asks"]) == {0.47: 25.0}
```

- [ ] **Step 5: Run test**

Run: `pytest tests/test_orderbook_coalesce.py -v`
Expected: 1 passed.

- [ ] **Step 6: Commit**

```bash
git add engine.py tests/test_orderbook_coalesce.py
git commit -m "Port Polymarket WS orderbook worker with 100ms coalescing"
```

---

## Task 10: Port CLOB init worker

**Files:**
- Modify: `engine.py`

Ports [terminal.py:671-695](../../../terminal.py#L671-L695). The CLOB client is sync; we run init in a thread.

- [ ] **Step 1: Add config imports**

Add at top of `engine.py`:

```python
from config import (
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    PRIVATE_KEY,
    SIG_TYPE,
)
```

Replace the existing `PYTH_BTC_ID` / `STRAT_MOMENTUM_WINDOW` import line by extending it; the import block at top of `engine.py` should now be a single block. (After this task the imports look like the snippet above plus the existing `PYTH_BTC_ID, STRAT_MOMENTUM_WINDOW, POLY_WS_URL, AUTO_SIZE_DEFAULT` already added in earlier tasks.)

- [ ] **Step 2: Add CLOB worker method to BotEngine**

```python
    # ── Worker: CLOB client auth ─────────────────────────────────────────────
    async def _worker_clob_init(self) -> None:
        if not CLOB_OK:
            self.log("clob", "py-clob-client missing → read-only", level="warn")
            return
        if not PRIVATE_KEY:
            self.log("clob", "No PRIVATE_KEY in .env → read-only", level="warn")
            return
        try:
            await asyncio.to_thread(self._clob_init_sync)
        except Exception as e:
            self.log("clob", f"Auth failed – {e}", level="error")

    def _clob_init_sync(self) -> None:
        kwargs: dict = {"key": PRIVATE_KEY, "chain_id": CHAIN_ID}
        if SIG_TYPE:
            kwargs["signature_type"] = SIG_TYPE
        if FUNDER_ADDR and SIG_TYPE:
            kwargs["funder"] = FUNDER_ADDR
        client = ClobClient(CLOB_HOST, **kwargs)
        client.set_api_creds(client.create_or_derive_api_creds())
        self._clob = client
        self.state.clob_authenticated = True
        self.log("clob", "Authenticated ✓")
        self.broadcast({
            "type": "connection",
            "ts":   time.time(),
            "data": {
                "pyth": self.state.pyth_connected,
                "poly": self.state.poly_connected,
                "clob": self.state.clob_authenticated,
            },
        })
```

Add to `BotEngine.__init__` (right after `self._ob_flusher_task = None`):

```python
        self._clob = None  # Optional[ClobClient]
```

- [ ] **Step 3: Register in start()**

Append to `start()`:

```python
        self._tasks.append(asyncio.create_task(self._worker_clob_init(),  name="clob-init"))
```

- [ ] **Step 4: Commit**

```bash
git add engine.py
git commit -m "Port CLOB client auth worker"
```

---

## Task 11: Port positions, orders, and balance refresh loop

**Files:**
- Modify: `engine.py`

Ports [terminal.py:697-787](../../../terminal.py#L697-L787) plus the positions/orders rendering. In the new world, "rendering" becomes "broadcast positions/orders/balance events."

- [ ] **Step 1: Add imports**

At top of `engine.py`:

```python
from config import (
    OUTCOME_TOKEN_DECIMALS,
    POLYGON_RPCS,
    WALLET_ADDR,
    AssetType,
    BalanceAllowanceParams,
    OpenOrderParams,
)
from api import fetch_positions
from models import OpenOrder, Position
```

(`AssetType` and `BalanceAllowanceParams` are already exported from `config.py` — they're defined there in the existing code. `OpenOrderParams` likewise.)

- [ ] **Step 2: Add the positions/orders/balance worker**

```python
    # ── Worker: positions + orders + balance refresh loop ────────────────────
    async def _worker_positions_loop(self) -> None:
        while not self._stopped:
            await asyncio.sleep(10)
            address = WALLET_ADDR
            if not address and self._clob:
                try:
                    address = self._clob.get_address()
                except Exception:
                    pass
            if address:
                positions = await fetch_positions(address)
                self.state.positions = positions
                portfolio = sum(p.size * p.cur_price for p in positions)
                self.state.portfolio_val = portfolio
                self.broadcast({
                    "type": "positions",
                    "ts":   time.time(),
                    "data": {
                        "positions": [self._position_to_dict(p) for p in positions],
                    },
                })
                self.broadcast({
                    "type": "balance",
                    "ts":   time.time(),
                    "data": {
                        "balance":       self.state.balance,
                        "portfolio_val": portfolio,
                    },
                })
            if self._clob:
                await asyncio.to_thread(self._refresh_orders)
                await asyncio.to_thread(self._refresh_balance)

    @staticmethod
    def _position_to_dict(p: Position) -> dict:
        return {
            "label":      p.label,
            "size":       p.size,
            "avg_price":  p.avg_price,
            "cur_price":  p.cur_price,
            "pnl":        p.pnl,
            "pnl_pct":    p.pnl_pct,
            "created_at": p.created_at,
        }

    @staticmethod
    def _open_order_to_dict(o: OpenOrder) -> dict:
        return {
            "order_id":      o.order_id,
            "label":         o.label,
            "side":          o.side,
            "price":         o.price,
            "original_size": o.original_size,
            "size_matched":  o.size_matched,
            "status":        o.status,
            "created_at":    o.created_at,
        }

    def _refresh_orders(self) -> None:
        try:
            raw = self._clob.get_orders(OpenOrderParams()) or []
            orders: list[OpenOrder] = []
            m = self.state.market
            for o in raw:
                if not m:
                    continue
                asset = o.get("asset_id", "")
                label = ("UP"   if asset == m.up_token else
                         "DOWN" if asset == m.down_token else "?")
                raw_ts = o.get("created_at") or o.get("createdAt") or ""
                created_at = ""
                if raw_ts:
                    try:
                        created_at = datetime.fromtimestamp(
                            int(raw_ts), tz=timezone.utc
                        ).strftime("%m-%d %H:%M")
                    except Exception:
                        try:
                            dt = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
                            created_at = dt.strftime("%m-%d %H:%M")
                        except Exception:
                            created_at = str(raw_ts)[:16]
                orders.append(OpenOrder(
                    order_id      = o.get("id", "")[-10:],
                    label         = label,
                    side          = o.get("side", ""),
                    price         = float(o.get("price", 0)),
                    original_size = float(o.get("original_size", 0)),
                    size_matched  = float(o.get("size_matched", 0)),
                    status        = o.get("status", ""),
                    created_at    = created_at,
                ))
            self.state.open_orders = orders
            self.broadcast({
                "type": "orders",
                "ts":   time.time(),
                "data": {"orders": [self._open_order_to_dict(o) for o in orders]},
            })
        except Exception as e:
            self.log("clob", f"Orders refresh error: {e}", level="warn")

    def _refresh_balance(self) -> None:
        _USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174"
        try:
            addr = WALLET_ADDR
            if not addr and self._clob:
                addr = self._clob.get_address()
            if not addr:
                return
            addr_padded = addr.lower().replace("0x", "").zfill(64)
            payload = {
                "jsonrpc": "2.0", "method": "eth_call", "id": 1,
                "params": [{"to": _USDC, "data": f"0x70a08231{addr_padded}"}, "latest"],
            }
            result = None
            with httpx.Client(timeout=8) as c:
                for rpc in POLYGON_RPCS:
                    try:
                        r = c.post(rpc, json=payload)
                        result = r.json().get("result")
                        if result:
                            break
                    except Exception:
                        continue
            if not result:
                return
            bal = int(result, 16) / 1_000_000
            self.state.balance = bal
            self.broadcast({
                "type": "balance",
                "ts":   time.time(),
                "data": {
                    "balance":       bal,
                    "portfolio_val": self.state.portfolio_val,
                },
            })
        except Exception as e:
            self.log("clob", f"Balance fetch error: {e}", level="warn")
```

- [ ] **Step 3: Register in start()**

Append to `start()`:

```python
        self._tasks.append(asyncio.create_task(self._worker_positions_loop(),  name="positions-loop"))
```

- [ ] **Step 4: Commit**

```bash
git add engine.py
git commit -m "Port positions, orders, and balance refresh worker"
```

---

## Task 12: Port preflight worker

**Files:**
- Modify: `engine.py`

Ports [terminal.py:838-902](../../../terminal.py#L838-L902).

- [ ] **Step 1: Add the worker method**

```python
    # ── Worker: bullpen preflight + approve --check ──────────────────────────
    async def _worker_preflight(self) -> None:
        for _ in range(30):
            if self._clob:
                break
            await asyncio.sleep(1)
        self.log("preflight", "Running bullpen checks…")
        try:
            proc = await asyncio.create_subprocess_exec(
                "bullpen", "polymarket", "preflight",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
            text = out.decode(errors="replace").strip()
            for line in text.splitlines():
                self.log("preflight", line)
            if proc.returncode != 0:
                self.log("preflight", "⚠ Checks failed — review above before trading", level="error")
            else:
                self.log("preflight", "All checks passed ✓")
        except FileNotFoundError:
            self.log("preflight", "bullpen CLI not installed — skipping", level="warn")
            return
        except asyncio.TimeoutError:
            self.log("preflight", "Timed out", level="error")
            return
        except Exception as e:
            self.log("preflight", f"error: {e}", level="error")
            return

        try:
            proc = await asyncio.create_subprocess_exec(
                "bullpen", "polymarket", "approve", "--check",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
            text = out.decode(errors="replace").strip()
            tl = text.lower()
            approved = "approved" in tl and "not approved" not in tl and "not set" not in tl
            if approved:
                self.log("approve", "ERC-1155 sell approval verified ✓")
            else:
                self.log("approve",
                         "⚠ ERC-1155 sell approval missing — run: bullpen polymarket approve --yes",
                         level="warn")
                for line in text.splitlines():
                    self.log("approve", f"  {line}", level="warn")
        except asyncio.TimeoutError:
            self.log("approve", "Check timed out", level="error")
        except Exception as e:
            self.log("approve", f"check error: {e}", level="warn")
```

- [ ] **Step 2: Register in start()**

```python
        self._tasks.append(asyncio.create_task(self._worker_preflight(),  name="preflight"))
```

- [ ] **Step 3: Commit**

```bash
git add engine.py
git commit -m "Port preflight + approve check worker"
```

---

## Task 13: Refactor strategy.py to use engine.state

**Files:**
- Modify: `strategy.py`

Existing [strategy.py](../../../strategy.py) is a `StrategyMixin` that reads state via `self.query_one(...)` widget lookups. Convert it to a standalone class composed into `BotEngine`.

- [ ] **Step 1: Read the existing strategy.py for context**

Run: `cat strategy.py | head -50`
The relevant existing logic is in `_check_main_signal`, `_place_buy`, `_place_sell`, `_show_bot_position`, `_log_trade`, `_conditional_balance_shares`, `_cap_sell_shares`, `_parse_raw_balance_from_clob_error`, `_submit_order`. None of the trading rules change; only state access and logging change.

- [ ] **Step 2: Replace strategy.py with the refactored version**

Replace the entire contents of `strategy.py` with:

```python
"""Auto-trade strategy. Composed into BotEngine — no Textual dependencies."""
from __future__ import annotations

import asyncio
import math
import re
import time
from datetime import datetime
from typing import Optional

from config import (
    AssetType,
    AUTO_SIZE_DEFAULT,
    BalanceAllowanceParams,
    CLOB_OK,
    MarketOrderArgs,
    OrderArgs,
    OrderType,
    OUTCOME_TOKEN_DECIMALS,
    STRAT_DELTA_THRESHOLD,
    STRAT_IDLE_BELOW_SECS,
    STRAT_LAST_WINDOW_PRICE,
    STRAT_LAST_WINDOW_SECS,
    STRAT_MOMENTUM_THRESHOLD,
    STRAT_MOMENTUM_WINDOW,
    STRAT_PRICE_CAP,
    STRAT_PROFIT_TARGET,
    _BUY,
    _SELL,
)


class StrategyMixin:
    """Auto-trade logic. Mixed into BotEngine.

    Reads state via `self.state` (an EngineState).
    Emits user-facing log lines via `self.log(source, msg, level)`.
    Emits trade activity via `self._emit_trade(...)`.
    Submits orders via `self._submit_order(...)` (synchronous; runs in `asyncio.to_thread`).
    """

    # ── Emit a trade event (used by buy/sell paths) ──────────────────────────
    def _emit_trade(
        self, *, action: str, direction: str, reason: str,
        price: float, size: float, status: str, error: Optional[str] = None,
    ) -> None:
        self.broadcast({
            "type": "trade",
            "ts":   time.time(),
            "data": {
                "action":    action,      # "buy" | "sell"
                "direction": direction,   # "UP"  | "DOWN"
                "reason":    reason,
                "price":     price,
                "size":      size,
                "status":    status,      # "submitted" | "confirmed" | "failed"
                "error":     error,
            },
        })

    # ── Auto-trade toggle / config / stop ────────────────────────────────────
    def toggle_auto(self) -> dict:
        self.state.auto.enabled = not self.state.auto.enabled
        if self.state.auto.enabled:
            self.log("auto", "Auto-trade ENABLED – watching acceleration…")
        else:
            self.log("auto", "Auto-trade DISABLED")
        return self._broadcast_auto_state()

    def set_auto_config(self, *, size: Optional[float], order_type: Optional[str]) -> dict:
        if size is not None and size > 0:
            self.state.auto.size = float(size)
        if order_type in ("FOK", "GTC"):
            self.state.auto.order_type = order_type
        return self._broadcast_auto_state()

    def _auto_stop(self, reason: str) -> None:
        self.state.auto.enabled = False
        self.state.auto.busy    = False
        self._broadcast_auto_state()
        self.log("auto", f"⛔ AUTO STOPPED  {reason}", level="error")

    def _broadcast_auto_state(self) -> dict:
        from dataclasses import asdict
        d = asdict(self.state.auto)
        self.broadcast({
            "type": "auto_state",
            "ts":   time.time(),
            "data": d,
        })
        return d

    # ── Hook called from Pyth tick ───────────────────────────────────────────
    def _on_price_tick(self, price: float, change_2s: float) -> None:
        if not self.state.auto.enabled or self.state.auto.busy or self.state.auto.signal_pending:
            return
        self.state.auto.signal_pending = True
        asyncio.ensure_future(self._check_main_signal(price, change_2s))

    # ── Main signal check (every Pyth tick ~400ms) ───────────────────────────
    async def _check_main_signal(self, btc_price: float, change_2s: float) -> None:
        self.state.auto.signal_pending = False
        THRESHOLD    = STRAT_MOMENTUM_THRESHOLD
        PRICE_CAP    = STRAT_PRICE_CAP
        PROFIT_TICKS = STRAT_PROFIT_TARGET

        m = self.state.market
        if not m or not CLOB_OK or not self._clob:
            return
        T = m.end_ts - time.time()
        if T <= 0 or T > 300:
            return

        # Balance guard
        if self.state.balance >= 0 and self.state.balance < 1.0:
            self._auto_stop(f"Insufficient balance: ${self.state.balance:.2f}")
            return

        size = self.state.auto.size if self.state.auto.size > 0 else AUTO_SIZE_DEFAULT

        if self.state.balance >= 0 and self.state.balance < size:
            self._auto_stop(f"Insufficient balance ${self.state.balance:.2f} < ${size:.2f}")
            return

        order_type = self.state.auto.order_type
        target = self.state.target_price

        up_ask  = min(self.state.up_asks.keys())  if self.state.up_asks  else 0.0
        up_bid  = max(self.state.up_bids.keys())  if self.state.up_bids  else 0.0
        dn_ask  = min(self.state.down_asks.keys()) if self.state.down_asks else 0.0
        dn_bid  = max(self.state.down_bids.keys()) if self.state.down_bids else 0.0

        # ── Exit checks (T > 30s only, always before entry/delta) ────────────
        if T > STRAT_IDLE_BELOW_SECS:
            holding_up = self.state.auto.holding_up
            if holding_up and up_bid:
                momentum_exit = (change_2s < -THRESHOLD and up_bid > holding_up.entry_price)
                profit_exit   = (up_bid - holding_up.entry_price) >= PROFIT_TICKS
                if momentum_exit or profit_exit:
                    reason = "ProfitTarget" if profit_exit else "MomRev"
                    await self._place_sell(
                        "UP", m.up_token, up_bid, holding_up.shares, order_type, reason,
                    )
            holding_down = self.state.auto.holding_down
            if holding_down and dn_bid:
                momentum_exit = (change_2s > THRESHOLD and dn_bid > holding_down.entry_price)
                profit_exit   = (dn_bid - holding_down.entry_price) >= PROFIT_TICKS
                if momentum_exit or profit_exit:
                    reason = "ProfitTarget" if profit_exit else "MomRev"
                    await self._place_sell(
                        "DOWN", m.down_token, dn_bid, holding_down.shares, order_type, reason,
                    )

        if btc_price <= 0:
            return

        # ── High-priority Δ ≥ STRAT_DELTA_THRESHOLD ─────────────────────────
        if target and self.state.auto.buy_count < 3:
            delta = btc_price - target
            if delta > STRAT_DELTA_THRESHOLD and not self.state.auto.holding_up and up_ask:
                await self._place_buy(
                    "UP", m.up_token, up_ask, size, order_type, f"Delta+{STRAT_DELTA_THRESHOLD:.0f}",
                )
                return
            if delta < -STRAT_DELTA_THRESHOLD and not self.state.auto.holding_down and dn_ask:
                await self._place_buy(
                    "DOWN", m.down_token, dn_ask, size, order_type, f"Delta-{STRAT_DELTA_THRESHOLD:.0f}",
                )
                return

        # ── Last-10s rule ────────────────────────────────────────────────────
        if T <= STRAT_LAST_WINDOW_SECS:
            if not target or btc_price <= 0:
                return
            if btc_price > target:
                if (not self.state.auto.holding_up
                        and up_ask and up_ask > STRAT_LAST_WINDOW_PRICE):
                    await self._place_buy(
                        "UP", m.up_token, up_ask, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s",
                    )
            elif btc_price < target:
                if (not self.state.auto.holding_down
                        and dn_ask and dn_ask > STRAT_LAST_WINDOW_PRICE):
                    await self._place_buy(
                        "DOWN", m.down_token, dn_ask, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s",
                    )
            return

        # ── Idle zone: 10s < T < 30s ─────────────────────────────────────────
        if T < STRAT_IDLE_BELOW_SECS:
            return

        # ── Momentum entries ─────────────────────────────────────────────────
        if self.state.auto.buy_count >= 3 or not target:
            return

        if (btc_price > target and change_2s > THRESHOLD
                and not self.state.auto.holding_up
                and up_ask and up_ask <= PRICE_CAP):
            await self._place_buy("UP", m.up_token, up_ask, size, order_type, "Accel")
        elif (btc_price < target and change_2s < -THRESHOLD
                and not self.state.auto.holding_down
                and dn_ask and dn_ask <= PRICE_CAP):
            await self._place_buy("DOWN", m.down_token, dn_ask, size, order_type, "Accel")

    # ── Place buy ────────────────────────────────────────────────────────────
    async def _place_buy(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, label: str,
    ) -> None:
        self.state.auto.busy = True
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        bp  = self.state.btc_price
        tgt = self.state.target_price
        if tgt and bp:
            if direction == "UP" and bp <= tgt:
                self.log("auto", f"▷ BUY UP skipped — BTC ${bp:,.2f} not above target ${tgt:,.2f} [{label}]")
                self.state.auto.busy = False
                return
            if direction == "DOWN" and bp >= tgt:
                self.log("auto", f"▷ BUY DOWN skipped — BTC ${bp:,.2f} not below target ${tgt:,.2f} [{label}]")
                self.state.auto.busy = False
                return

        ask_book = self.state.up_asks if direction == "UP" else self.state.down_asks
        available_usdc = sum(p * s for p, s in ask_book.items()) if ask_book else 0.0
        actual_size = min(size, available_usdc)

        if actual_size < 1.0:
            self.log("auto", f"▷ BUY {direction} skipped — ask liquidity ${available_usdc:.2f} < $1")
            self.state.auto.busy = False
            return

        self.log(
            "auto",
            f"▶ BUY {direction} [{label}] @ {token_price:.3f} size=${actual_size:.2f} T={T}s"
            + (f" (capped from ${size:.2f}, liq=${available_usdc:.2f})" if actual_size < size else "")
        )
        self._emit_trade(
            action="buy", direction=direction, reason=label,
            price=token_price, size=actual_size, status="submitted",
        )
        price_arg: Optional[float] = None
        if order_type == "GTC":
            price_arg = min(ask_book.keys()) if ask_book else token_price
        self.log_trade(
            f"→ BUY {direction}  @ {token_price:.3f}  size=${actual_size:.2f}  "
            f"liq=${available_usdc:.2f}  T={T}s  [{label}]"
        )
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
            )
            if ok:
                shares = round(actual_size / token_price, 6) if token_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                from engine import Holding
                holding = Holding(
                    direction=direction, token=token_id,
                    entry_price=token_price, shares=shares, ts=ts_now,
                )
                if direction == "UP":
                    self.state.auto.holding_up = holding
                else:
                    self.state.auto.holding_down = holding
                self.state.auto.buy_count += 1
                self._broadcast_auto_state()
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="failed", error=err,
                )
        finally:
            self.state.auto.busy = False

    # ── Place sell ───────────────────────────────────────────────────────────
    async def _place_sell(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, reason: str = "",
    ) -> None:
        self.state.auto.busy = True
        size = self._cap_sell_shares(token_id, size)
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        holding = (self.state.auto.holding_up if direction == "UP"
                   else self.state.auto.holding_down)
        entry = holding.entry_price if holding else 0.0
        pnl = (token_price - entry) * size
        self.log(
            "auto",
            f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f}"
            f"  PnL≈${pnl:+.2f}  T={T}s"
        )
        self._emit_trade(
            action="sell", direction=direction, reason=reason,
            price=token_price, size=size, status="submitted",
        )
        price_arg: Optional[float] = None
        if order_type == "GTC":
            book = self.state.up_bids if direction == "UP" else self.state.down_bids
            price_arg = max(book.keys()) if book else token_price
        self.log_trade(
            f"→ SELL {direction}  entry={entry:.3f}  sell={token_price:.3f}  "
            f"PnL≈${pnl:+.2f}  T={T}s"
        )
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
            )
            if ok:
                if direction == "UP":
                    self.state.auto.holding_up = None
                else:
                    self.state.auto.holding_down = None
                if not self.state.auto.holding_up and not self.state.auto.holding_down:
                    self.state.auto.buy_count = 0
                self._broadcast_auto_state()
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="failed", error=err,
                )
        finally:
            self.state.auto.busy = False

    # ── Conditional balance helpers (verbatim from old strategy.py) ──────────
    def _conditional_balance_shares(self, token_id: str) -> Optional[float]:
        if not self._clob or not CLOB_OK or AssetType is None or BalanceAllowanceParams is None:
            return None
        try:
            r = self._clob.get_balance_allowance(BalanceAllowanceParams(
                asset_type=AssetType.CONDITIONAL,
                token_id=token_id,
            ))
            if not isinstance(r, dict):
                return None
            raw = r.get("balance")
            if raw is None:
                return None
            units = int(float(str(raw)))
            return units / (10**OUTCOME_TOKEN_DECIMALS)
        except Exception:
            return None

    def _cap_sell_shares(self, token_id: str, tracked_shares: float) -> float:
        tracked_shares = max(0.0, float(tracked_shares))
        on_chain = self._conditional_balance_shares(token_id)
        if on_chain is not None and on_chain > 0:
            cap = min(tracked_shares, on_chain * 0.998)
        else:
            cap = tracked_shares * 0.99
        cap = math.floor(max(0.0, cap) * 1_000_000) / 1_000_000
        return cap

    @staticmethod
    def _parse_raw_balance_from_clob_error(err: str) -> Optional[int]:
        m = re.search(r"balance:\s*(\d+)", err, re.I)
        return int(m.group(1)) if m else None

    # ── Order submission (sync, runs in thread) — returns (ok, err_msg) ──────
    def _submit_order(
        self, token_id: str, direction: str, order_type: str,
        price: Optional[float], size: float, side: str,
    ) -> tuple[bool, Optional[str]]:
        side_label = "BUY" if side == _BUY else "SELL"
        work_size  = size
        for attempt in range(2):
            try:
                amt = self._cap_sell_shares(token_id, work_size) if side == _SELL else work_size
                if side == _SELL and amt <= 0:
                    self.log("auto", f"✗ SELL {direction} FAILED: no spendable shares", level="error")
                    return False, "no spendable shares"

                if order_type == "FOK":
                    order = self._clob.create_market_order(MarketOrderArgs(
                        token_id=token_id, amount=amt, side=side,
                    ))
                    resp = self._clob.post_order(order, OrderType.FOK)
                else:
                    order = self._clob.create_order(OrderArgs(
                        token_id=token_id, price=price, size=amt, side=side,
                    ))
                    resp = self._clob.post_order(order, OrderType.GTC)

                oid    = (resp.get("orderID", "") or "")[:16] if isinstance(resp, dict) else ""
                status = resp.get("status", "")               if isinstance(resp, dict) else str(resp)
                filled = resp.get("size_matched", "")         if isinstance(resp, dict) else ""
                msg = (
                    f"✓ {side_label} {direction} CONFIRMED  id={oid}  status={status}"
                    + (f"  filled={filled}" if filled else "")
                )
                self.log("auto", msg)
                sz_log = f"${amt:.2f}" if side == _BUY else f"{amt:.6f} sh"
                self.log_trade(
                    f"✓ {side_label} {direction}  size={sz_log}  price={price}  "
                    f"id={oid}  status={status}"
                )
                return True, None

            except Exception as e:
                raw = e.args[0] if e.args else e
                if hasattr(raw, "text"):
                    err = raw.text or str(raw)
                elif hasattr(raw, "content"):
                    err = raw.content.decode(errors="replace")
                else:
                    err = (getattr(e, "error", None) or getattr(e, "message", None)
                           or str(e) or repr(e))
                err = str(err).strip()
                self.log_trade(
                    f"✗ {side_label} {direction}  attempt={attempt+1}  size={work_size:.6f}  error={err}"
                )

                if side == _BUY and any(k in err.lower() for k in
                                        ("insufficient", "not enough", "balance", "allowance")):
                    self._auto_stop(f"Insufficient USDC – BUY {direction} ${work_size:.2f}: {err}")
                    return False, err

                if side == _SELL and attempt == 0:
                    raw_bal = self._parse_raw_balance_from_clob_error(err)
                    if raw_bal is not None and raw_bal > 0:
                        work_size = (raw_bal / (10**OUTCOME_TOKEN_DECIMALS)) * 0.998
                        work_size = math.floor(work_size * 1_000_000) / 1_000_000
                        self.log("auto", "↻ Retrying SELL (size capped to CLOB-reported balance)")
                        continue

                if attempt == 0:
                    self.log("auto", f"↻ Retrying {side_label} {direction}… {err[:160]}", level="warn")
                    continue

                self.log("auto", f"✗ {side_label} {direction} FAILED: {err}", level="error")
                return False, err

        return False, "exhausted attempts"
```

- [ ] **Step 3: Compose StrategyMixin into BotEngine**

Modify `engine.py`:

Add at the top of the file:

```python
from strategy import StrategyMixin
```

Change the class declaration of `BotEngine`:

```python
class BotEngine(StrategyMixin):
    """Headless trading core. No HTTP/WebSocket awareness."""
```

- [ ] **Step 4: Verify imports compile**

Run: `python -c "from engine import BotEngine; print('ok')"`
Expected: prints `ok` with no exceptions.

- [ ] **Step 5: Commit**

```bash
git add strategy.py engine.py
git commit -m "Refactor strategy.py to read from engine.state and emit structured events"
```

---

## Task 14: Auto-trade tick worker

**Files:**
- Modify: `engine.py`

The original [terminal.py:923-983](../../../terminal.py#L923-L983) `_worker_auto_trade` ran a 1-second loop that handled status display and balance guard. The status display is now redundant (the frontend computes it), so this worker shrinks to: (1) sync size from REST/WS config, (2) one-second balance guard.

The size sync is no longer needed — the frontend posts to `/api/auto/config` to update `state.auto.size`. We just need a balance guard tick.

- [ ] **Step 1: Add the auto-tick worker to BotEngine**

```python
    # ── Worker: auto-trade balance guard (1s tick) ───────────────────────────
    async def _worker_auto_tick(self) -> None:
        while not self._stopped:
            await asyncio.sleep(1)
            if not self.state.auto.enabled:
                continue
            if not CLOB_OK:
                self._auto_stop("py-clob-client not installed")
                continue
            if not self._clob:
                self.log("auto", "CLOB not ready – check .env", level="warn")
                continue
            if self.state.balance >= 0 and self.state.balance < 1.0:
                self._auto_stop(f"Insufficient balance: ${self.state.balance:.2f}")
```

- [ ] **Step 2: Register in start()**

```python
        self._tasks.append(asyncio.create_task(self._worker_auto_tick(),  name="auto-tick"))
```

- [ ] **Step 3: Commit**

```bash
git add engine.py
git commit -m "Add auto-trade balance-guard tick worker"
```

---

## Task 15: FastAPI server with WebSocket

**Files:**
- Create: `server.py`
- Create: `tests/test_server.py`

- [ ] **Step 1: Write the failing server smoke test**

Create `tests/test_server.py`:

```python
import asyncio

import pytest
from httpx import ASGITransport, AsyncClient


@pytest.mark.asyncio
async def test_health_endpoint_returns_ok():
    from server import app, engine
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert "uptime_seconds" in body
```

- [ ] **Step 2: Run failing test**

Run: `pytest tests/test_server.py -v`
Expected: ImportError (server module doesn't exist).

- [ ] **Step 3: Implement server.py**

Create `server.py`:

```python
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
```

- [ ] **Step 4: Run health test**

Run: `pytest tests/test_server.py -v`
Expected: 1 passed.

- [ ] **Step 5: Smoke-test the WS manually**

Run: `python server.py &` (note PID; let it run for ~10s)
In another shell: `curl -s http://127.0.0.1:8000/api/health`
Expected: `{"ok":true,"uptime_seconds":...}` — and the server log shows Pyth, market, Chainlink connecting.

Stop server: `kill <PID>` or Ctrl+C.

- [ ] **Step 6: Commit**

```bash
git add server.py tests/test_server.py
git commit -m "Add FastAPI server with /ws, /api/health, /api/state, static mount"
```

---

## Task 16: REST endpoints for actions

**Files:**
- Modify: `server.py`
- Create: `tests/test_server_rest.py`

- [ ] **Step 1: Write failing tests for REST actions**

Create `tests/test_server_rest.py`:

```python
import pytest
from httpx import ASGITransport, AsyncClient


@pytest.mark.asyncio
async def test_auto_toggle_flips_state():
    from server import app, engine
    engine.state.auto.enabled = False
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post("/api/auto/toggle")
        assert r.status_code == 200
        assert r.json()["enabled"] is True
        r = await client.post("/api/auto/toggle")
        assert r.json()["enabled"] is False


@pytest.mark.asyncio
async def test_auto_config_updates_size_and_order_type():
    from server import app, engine
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post(
            "/api/auto/config", json={"size": 8.5, "order_type": "GTC"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["size"] == 8.5
        assert body["order_type"] == "GTC"
        # Restore default for other tests
        await client.post("/api/auto/config", json={"size": 5.0, "order_type": "FOK"})


@pytest.mark.asyncio
async def test_manual_buy_rejects_when_clob_unauthenticated():
    from server import app, engine
    engine._clob = None
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post(
            "/api/manual/buy",
            json={"direction": "UP", "size_usd": 5.0, "order_type": "FOK"},
        )
    assert r.status_code == 503
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_server_rest.py -v`
Expected: 404 / route-not-found errors.

- [ ] **Step 3: Add the REST endpoints to server.py**

Insert after the `/api/state` endpoint and before the WebSocket route in `server.py`:

```python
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
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_server_rest.py -v`
Expected: 3 passed.

- [ ] **Step 5: Commit**

```bash
git add server.py tests/test_server_rest.py
git commit -m "Add REST endpoints for auto-trade control and manual orders"
```

---

## Task 17: Cutover — delete TUI and update README

**Files:**
- Delete: `terminal.py`, `widgets.py`
- Modify: `README.md` (or create one if absent)

- [ ] **Step 1: Confirm current code does not import from terminal.py or widgets.py**

Run: `grep -rn "from terminal\|import terminal\|from widgets\|import widgets" --include='*.py' .`

Expected: only matches inside `terminal.py` itself or `widgets.py` itself; nothing outside. If anything else matches, STOP and fix that file first — engine.py and strategy.py must not depend on Textual code.

- [ ] **Step 2: Delete terminal.py and widgets.py**

Run:
```bash
git rm terminal.py widgets.py
```

- [ ] **Step 3: Confirm tests still pass**

Run: `pytest -v`
Expected: all tests pass. Pyth/Poly/Chainlink networking is not exercised in unit tests (only state mechanics), so this is a fast suite.

- [ ] **Step 4: Update README**

If `README.md` exists, replace its contents with the snippet below. If it does not, create it.

```markdown
# BTC 5M Bot

Real-time Polymarket BTC 5-minute trading bot. Headless service — open the bundled
web UI in a browser to monitor and control it.

## Setup

```bash
pip install -r requirements.txt
cp .env.example .env  # fill in PRIVATE_KEY, WALLET_ADDRESS, FUNDER_ADDRESS, SIG_TYPE
python server.py
```

Then open <http://127.0.0.1:8000>.

## Architecture

- `engine.py` — `BotEngine` class. Owns all live state (`EngineState`) and runs the
  Pyth, Polymarket WS, Chainlink, market-poll, CLOB, positions, preflight, and
  auto-trade workers as asyncio tasks.
- `server.py` — FastAPI app. Mounts `/ws` (typed event stream) and `/api/*` (REST
  control). Serves `web/` at `/`.
- `strategy.py` — auto-trade strategy. Composed into `BotEngine`. No transport.
- `api.py`, `models.py`, `config.py` — framework-agnostic helpers (HTTP fetches,
  dataclasses, env var loading).

## REST surface (under `/api/`)

| Endpoint                | Method | Body                                        | Effect                                       |
|-------------------------|--------|---------------------------------------------|----------------------------------------------|
| `/api/health`           | GET    | —                                           | Liveness + uptime                            |
| `/api/state`            | GET    | —                                           | Full snapshot (same as WS `snapshot` event)  |
| `/api/auto/toggle`      | POST   | `{}` or `{"enabled": bool}`                | Toggle auto-trade                            |
| `/api/auto/config`      | POST   | `{"size": float, "order_type": "FOK"\|"GTC"}` | Update auto-trade params                  |
| `/api/manual/buy`       | POST   | `{"direction": "UP"\|"DOWN", "size_usd": float, "order_type": "FOK"\|"GTC"}` | Place a manual buy at best ask    |
| `/api/manual/sell`      | POST   | `{"direction": "UP"\|"DOWN", "shares": float, "order_type": "FOK"\|"GTC"}` | Place a manual sell at best bid    |

## WebSocket events (at `/ws`)

On connect, the server sends a `snapshot` event with `{state, logs}`. After that,
typed events stream as state changes:

`btc_tick`, `chart_history`, `target`, `connection`, `market`, `orderbook`,
`chainlink`, `balance`, `positions`, `orders`, `auto_state`, `log`, `trade`.

See [docs/superpowers/specs/2026-05-02-backend-extraction-design.md](docs/superpowers/specs/2026-05-02-backend-extraction-design.md)
for full event payload shapes.

## Configuration

All env vars live in `.env`:

| Var                          | Default       | Purpose                              |
|------------------------------|---------------|--------------------------------------|
| `PRIVATE_KEY`                | —             | EOA private key for signing orders   |
| `WALLET_ADDRESS`             | —             | EOA address                          |
| `FUNDER_ADDRESS`             | `WALLET_ADDR` | Polymarket proxy/funder              |
| `SIG_TYPE`                   | `0`           | 0 = EOA, 1 = Email proxy, 2 = Browser proxy |
| `SERVER_HOST`                | `127.0.0.1`   | Bind address                         |
| `SERVER_PORT`                | `8000`        | Bind port                            |
| `AUTO_SIZE`                  | `5.0`         | Default auto-trade USDC size         |
| `STRAT_DELTA_THRESHOLD`      | `100`         | Δ to immediately enter direction     |
| `STRAT_MOMENTUM_THRESHOLD`   | `1.5`         | 2-second momentum trigger ($)        |
| `STRAT_MOMENTUM_WINDOW`      | `2`           | Momentum lookback window (s)         |
| `STRAT_PRICE_CAP`            | `0.85`        | Max share price to enter             |
| `STRAT_PROFIT_TARGET`        | `0.05`        | Profit cents to exit                 |
| `STRAT_LAST_WINDOW_SECS`     | `10`          | Late-window rule cutoff (s)          |
| `STRAT_LAST_WINDOW_PRICE`    | `0.93`        | Late-window minimum share price      |
| `STRAT_IDLE_BELOW_SECS`      | `30`          | Below this, skip momentum entries    |
```

- [ ] **Step 5: Commit**

```bash
git add README.md
git commit -m "Cutover: delete Textual TUI, update README for headless service"
```

---

## Task 18: Live regression test

**Files:** none (manual run + checklist)

This is a hands-on verification step before declaring the sub-project done.

- [ ] **Step 1: Run the bot with auto disabled**

```bash
python server.py
```

In a browser, open `http://127.0.0.1:8000`. The stub page loads.

In a second shell: `pip install websockets-cli || npm i -g wscat` (whichever is available). Connect:

```bash
wscat -c ws://127.0.0.1:8000/ws
```

Expected within 5 seconds:
- A `snapshot` event with non-empty `state` and (likely empty) `logs`.
- A stream of `btc_tick` events at ~2.5 Hz.
- A `market` event when the next 30s market poll completes.
- A `connection` event flipping `pyth: true`, then `poly: true` after Polymarket WS subscribes.
- A `target` event once the Polymarket price-to-beat is fetched.
- `orderbook` events at most every 100 ms.
- `positions` and `balance` events after the 10 s positions loop runs.

- [ ] **Step 2: Toggle auto-trade off and on via REST**

```bash
curl -X POST http://127.0.0.1:8000/api/auto/toggle
curl -X POST http://127.0.0.1:8000/api/auto/toggle
```

Expected: each call returns the new `AutoState`. The WS receives an `auto_state` event for each toggle. Logs show `Auto-trade ENABLED` / `Auto-trade DISABLED`.

- [ ] **Step 3: Live trade regression — small size**

In `.env`, set `AUTO_SIZE=2.0` (small). Restart server. Toggle auto on:

```bash
curl -X POST http://127.0.0.1:8000/api/auto/toggle
```

Watch the WS stream for one full 5-minute window. Expected:
- A market rotation event at the next :05 boundary.
- Strategy entries/exits behave the same as the pre-extraction TUI did. Compare to recent entries in `logs/YYYY-MM-DD.log` from before this work — the format is unchanged so the lines should look the same.

- [ ] **Step 4: Confirm the engine survives a market rotation cleanly**

After a window rotation, verify via `curl http://127.0.0.1:8000/api/state | python -m json.tool`:
- `state.auto.holding_up` and `holding_down` are `null`.
- `state.auto.buy_count` is `0`.
- `state.up_bids` and friends are repopulated by Polymarket WS within 5 s.
- `state.target_price` is `0` initially, then populated by the price-to-beat poll.

- [ ] **Step 5: Tag a release**

```bash
git tag -a v0.2.0-headless -m "Sub-project 1: backend extraction complete"
```

(Don't push the tag unless desired.)

- [ ] **Step 6: Final commit if anything was tweaked**

If any small fixes came out of the regression test, commit them:

```bash
git add -p   # review hunks
git commit -m "Fix issues found in live regression test"
```
