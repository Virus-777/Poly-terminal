# Strip strategy v3 — monitor-only build Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce the BTC 5M Polymarket bot to a pure monitor. All strategy and order-placement code is deleted; read-only display (price feeds, order books, positions, open orders, balance) is preserved.

**Architecture:** Mechanical deletion across backend, frontend, tests, and docs. Each task removes a self-contained surface so that the codebase compiles / passes its retained tests after every commit. No new code is added.

**Tech Stack:** Python 3.13 (FastAPI, asyncio, pytest), TypeScript (React + Vite + vitest), Zustand.

**Reference spec:** [docs/superpowers/specs/2026-05-20-strip-strategy-v3-monitor-only-design.md](../specs/2026-05-20-strip-strategy-v3-monitor-only-design.md)

---

### Task 1: Delete obsolete backend tests

These tests reference symbols we are about to delete; removing them first keeps `pytest --collect-only` green throughout the rest of the work.

**Files:**
- Delete: `tests/test_check_strategy.py`
- Delete: `tests/test_strategy_fair.py`
- Delete: `tests/test_strategy_maker.py`
- Delete: `tests/test_strategy_endgame.py`
- Delete: `tests/test_strategy_complement.py`
- Delete: `tests/test_strategy_models.py`
- Delete: `tests/test_strategy_e2e_paper.py`
- Delete: `tests/test_place_buy_gtc.py`
- Delete: `tests/test_place_sell_pnl_log.py`
- Delete: `tests/test_paper_sim_gtc_resting.py`
- Delete: `tests/test_paper_fill.py`
- Delete: `tests/test_engine_cancel_order.py`
- Delete: `tests/test_auto_busy_race.py`
- Delete: `tests/test_reconcile_open_orders_v3.py`
- Delete: `tests/test_risk_envelope.py`

- [ ] **Step 1: Delete the files**

```bash
rm tests/test_check_strategy.py tests/test_strategy_fair.py \
   tests/test_strategy_maker.py tests/test_strategy_endgame.py \
   tests/test_strategy_complement.py tests/test_strategy_models.py \
   tests/test_strategy_e2e_paper.py tests/test_place_buy_gtc.py \
   tests/test_place_sell_pnl_log.py tests/test_paper_sim_gtc_resting.py \
   tests/test_paper_fill.py tests/test_engine_cancel_order.py \
   tests/test_auto_busy_race.py tests/test_reconcile_open_orders_v3.py \
   tests/test_risk_envelope.py
```

- [ ] **Step 2: Commit**

```bash
git add -A
git commit -m "remove(tests): drop strategy v3 + order-path test suite"
```

---

### Task 2: Strip `config.py`

Delete every `STRAT_*` constant, `AUTO_SIZE_DEFAULT`, the paper-mode block, and unused CLOB SDK imports.

**Files:**
- Modify: `config.py`

- [ ] **Step 1: Rewrite `config.py`** with the content below.

```python
from __future__ import annotations
import os
from dotenv import load_dotenv

load_dotenv()

# ── Wallet credentials ────────────────────────────────────────────────────────
PRIVATE_KEY  = os.getenv("PRIVATE_KEY", "")
WALLET_ADDR  = os.getenv("WALLET_ADDRESS", "")
FUNDER_ADDR  = os.getenv("FUNDER_ADDRESS", WALLET_ADDR)
SIG_TYPE     = int(os.getenv("SIG_TYPE", "0"))

# ── Server ────────────────────────────────────────────────────────────────────
SERVER_HOST  = os.getenv("SERVER_HOST", "127.0.0.1")
SERVER_PORT  = int(os.getenv("SERVER_PORT", "8000"))

# ── Network endpoints ─────────────────────────────────────────────────────────
CLOB_HOST    = "https://clob.polymarket.com"
GAMMA_HOST   = "https://gamma-api.polymarket.com"
DATA_HOST    = "https://data-api.polymarket.com"
POLY_WS_URL  = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
PYTH_WS_URL  = "wss://hermes.pyth.network/ws"
PYTH_BTC_ID  = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43"
CHAIN_ID     = 137

# ── Pyth Pro (Lazer) low-latency feed ────────────────────────────────────────
PYTH_PRO_ENABLED  = os.getenv("PYTH_PRO_ENABLED", "0") == "1"
PYTH_PRO_API_KEY  = os.getenv("PYTH_PRO_API_KEY", "")
PYTH_PRO_CHANNEL  = os.getenv("PYTH_PRO_CHANNEL", "fixed_rate@50ms")
PYTH_PRO_WS_URL   = "wss://pyth-lazer-0.dourolabs.app/v1/stream"
PYTH_PRO_BTC_ID   = 1
OUTCOME_TOKEN_DECIMALS = 6

# ── Optional CLOB client (read-only consumers only) ───────────────────────────
try:
    from py_clob_client_v2 import (
        ClobClient,
        AssetType,
        BalanceAllowanceParams,
        OpenOrderParams,
    )
    CLOB_OK = True
except ImportError:
    CLOB_OK = False
    ClobClient = None           # type: ignore[assignment,misc]
    AssetType = BalanceAllowanceParams = None  # type: ignore[assignment,misc]
    OpenOrderParams = None      # type: ignore[assignment,misc]
```

- [ ] **Step 2: Sanity-check import**

```bash
python -c "import config; print(config.CLOB_OK)"
```

Expected: prints `True` or `False` (no exception).

- [ ] **Step 3: Commit**

```bash
git add config.py
git commit -m "refactor(config): drop strategy + paper-mode envs, narrow CLOB imports"
```

---

### Task 3: Strip `models.py`

Delete `OpenOrderTrack`, `InventoryState`, `SigmaState`.

**Files:**
- Modify: `models.py`

- [ ] **Step 1: Delete lines from `models.py`**

Open the file and delete everything from `# ── Strategy v3 state ──...` through end of file (lines 83 to end). Keep the module-level imports unchanged.

- [ ] **Step 2: Verify import**

```bash
python -c "from models import BtcMarket, Position, OpenOrder, _btc_slug; print('ok')"
```

Expected: prints `ok`.

- [ ] **Step 3: Commit**

```bash
git add models.py
git commit -m "refactor(models): drop strategy v3 dataclasses"
```

---

### Task 4: Strip `engine.py`

This is the big surgery. Replace the file wholesale with the monitor-only version. Working order: keep the workers, drop the strategy + order machinery.

**Files:**
- Modify: `engine.py`

- [ ] **Step 1: Edit imports**

Replace the import block at the top of `engine.py` with:

```python
from api import fetch_market, fetch_positions
from config import (
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    OpenOrderParams,
    POLY_WS_URL,
    PRIVATE_KEY,
    PYTH_BTC_ID,
    PYTH_PRO_API_KEY,
    PYTH_PRO_BTC_ID,
    PYTH_PRO_CHANNEL,
    PYTH_PRO_ENABLED,
    PYTH_PRO_WS_URL,
    SIG_TYPE,
    WALLET_ADDR,
)
from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd
```

- [ ] **Step 2: Delete `AutoState` dataclass**

Delete lines starting at `@dataclass\nclass AutoState:` through (and including) the matching `window_entry_balance: float = 0.0` line. The next class (`EngineState`) stays.

- [ ] **Step 3: Strip `EngineState`**

Inside the `EngineState` dataclass, delete these fields:
- `btc_price_track: list[float] = field(default_factory=list)`
- `auto: AutoState = field(default_factory=AutoState)`

- [ ] **Step 4: Trim `BotEngine.__init__`**

Delete these attribute initializers from `BotEngine.__init__`:
- `self._paper_oid_seq: int = 0`
- `self._http_post_active: bool = False`
- `self._last_http_post_ms: float = 0.0`
- `self._cond_balance: dict[str, tuple[float, float]] = {}`

Also delete the class-level `COND_BALANCE_TTL_SEC = 5.0` constant.

- [ ] **Step 5: Delete trade/strategy methods**

Delete the entire method blocks (each from its `def` / `async def` line through the line before the next sibling method) for:
- `_emit_trade`
- `_paper_rng` static binding + `_simulate_paper_fill`
- `toggle_auto`, `set_auto_config`, `_auto_stop`, `_broadcast_auto_state`
- `_place_buy`
- `_place_sell`
- `_conditional_balance_shares`
- `_cap_sell_shares`
- `_parse_raw_balance_from_clob_error` (staticmethod)
- `_submit_order`
- `_check_strategy`
- `_maybe_trip_daily_kill`
- `_maybe_recompute_sigma`
- `_first_adverse_quote`
- `_record_adverse_cancel`
- `_adverse_cancel_rate`
- `_fire_cancel`
- `_fire_complement`
- `_dispatch_endgame`
- `_dispatch_maker_post`
- `_cancel_order`
- `_refresh_cond_balance`
- `_reconcile_open_orders_v3`

- [ ] **Step 6: Edit `_on_pyth_tick`**

Replace the existing body with:

```python
def _on_pyth_tick(self, price: float) -> None:
    prev = self.state.btc_price or price
    self.state.btc_prev  = prev
    self.state.btc_price = price

    now = time.time()
    sh = self.state.spot_history
    sh.append((now, price))
    cutoff = now - 310
    while sh and sh[0][0] < cutoff:
        sh.popleft()

    self.broadcast({
        "type": "btc_tick",
        "ts":   now,
        "data": {"price": price, "prev": prev},
    })
```

- [ ] **Step 7: Edit `_on_market_rotation`**

Replace the body with the monitor-only version:

```python
async def _on_market_rotation(self, market) -> None:
    async with self._lock:
        self.state.up_bids.clear()
        self.state.up_asks.clear()
        self.state.down_bids.clear()
        self.state.down_asks.clear()
        self.state.target_price = 0.0
        self.state.target_ts    = market.end_ts - 300
        # spot_history is intentionally NOT cleared so the chart line
        # carries continuously across the 5-minute market boundary.
    if self._clob is not None:
        asyncio.create_task(
            asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
            name="prewarm-market-info",
        )
```

- [ ] **Step 8: Edit `_worker_positions_loop`**

Delete the `await asyncio.to_thread(self._refresh_cond_balance)` line inside the fast-tier branch. The fast tier now only refreshes USDC balance.

- [ ] **Step 9: Edit `_refresh_orders`**

Remove the `try/except` block that calls `self._reconcile_open_orders_v3(raw)`. The orders refresh ends after the broadcast.

- [ ] **Step 10: Edit `_clob_init_sync`**

Delete the `_timed_post` wrap (the `_orig_post = client._post` block through `client._post = _timed_post`). Other lines in the method stay.

- [ ] **Step 11: Edit `snapshot()`**

Remove the two lines that set `state["paper_mode"]` and `state["paper_balance_init"]`, and drop the `from config import STRAT_PAPER_MODE, STRAT_PAPER_BALANCE_INIT` line at the top of the method.

- [ ] **Step 12: Verify import**

```bash
python -c "from engine import BotEngine; b = BotEngine(); print(type(b.state).__name__)"
```

Expected: prints `EngineState`.

- [ ] **Step 13: Commit**

```bash
git add engine.py
git commit -m "refactor(engine): remove strategy v3 + order placement, keep monitor workers"
```

---

### Task 5: Strip `server.py`

**Files:**
- Modify: `server.py`

- [ ] **Step 1: Rewrite the file**

Replace `server.py` with the monitor-only version:

```python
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
```

- [ ] **Step 2: Verify import**

```bash
python -c "from server import app; print([r.path for r in app.routes])"
```

Expected: list includes `/api/health`, `/api/state`, `/ws`. No `/api/auto/*` or `/api/manual/*`.

- [ ] **Step 3: Commit**

```bash
git add server.py
git commit -m "refactor(server): remove auto + manual trade endpoints"
```

---

### Task 6: Delete the strategy modules

**Files:**
- Delete: `strategy_fair.py`
- Delete: `strategy_maker.py`
- Delete: `strategy_endgame.py`
- Delete: `strategy_complement.py`

- [ ] **Step 1: Delete the files**

```bash
rm strategy_fair.py strategy_maker.py strategy_endgame.py strategy_complement.py
```

- [ ] **Step 2: Verify nothing imports them**

```bash
grep -rn "from strategy_" --include="*.py" .
grep -rn "import strategy_" --include="*.py" .
```

Expected: zero matches outside `.worktrees/`.

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "remove(strategy): drop strategy v3 modules"
```

---

### Task 7: Update retained backend tests

**Files:**
- Modify: `tests/test_engine_state.py`
- Modify: `tests/test_market_rotation.py`
- Modify: `tests/test_server.py` (if present)
- Modify: `tests/test_server_rest.py`
- Modify: `tests/test_engine_helpers.py`

- [ ] **Step 1: Run the suite to discover what now fails**

```bash
pytest --collect-only 2>&1 | tail -40
pytest -x 2>&1 | tail -80
```

Note any collection errors or failures that reference removed symbols (`AutoState`, `_simulate_paper_fill`, `_place_buy`, `auto.*`, `inventory`, etc.).

- [ ] **Step 2: Fix each failure**

For each failing assertion or test:
- If the test exercises a removed surface, delete the test.
- If the test exercises a kept surface but happens to touch a removed field, drop the field reference.

Common edits:
- `test_engine_state.py`: drop assertions that read `state.auto`, `state.btc_price_track`.
- `test_market_rotation.py`: drop assertions on `auto.window_entry_balance`, `auto.consec_losing_windows`, `auto.inventory`, `_cond_balance`.
- `test_server_rest.py`: remove the test methods for `/api/auto/*` and `/api/manual/*`.
- `test_engine_helpers.py`: remove tests for `_simulate_paper_fill`, `_cap_sell_shares`, `_parse_raw_balance_from_clob_error`.

- [ ] **Step 3: Run the suite**

```bash
pytest 2>&1 | tail -20
```

Expected: all collected tests pass.

- [ ] **Step 4: Commit**

```bash
git add tests/
git commit -m "test: prune assertions on removed strategy + order surfaces"
```

---

### Task 8: Strip frontend types

**Files:**
- Modify: `web/src/types.ts`

- [ ] **Step 1: Rewrite the file**

Replace `web/src/types.ts` with:

```typescript
// Wire shapes for WebSocket events from the Python BotEngine.
// Keys are snake_case to match the server payload exactly.

export type ConnLevel = 'connecting' | 'open' | 'closed';

export interface WireMarket {
  slug:        string;
  end_ts:      number;
  up_token:    string;
  down_token:  string;
  up_price:    number;
  down_price:  number;
}

export interface WirePosition {
  label:       string;
  size:        number;
  avg_price:   number;
  cur_price:   number;
  pnl:         number;
  pnl_pct:     number;
  created_at:  string;
}

export interface WireOpenOrder {
  order_id:       string;
  label:          string;
  side:           string;
  price:          number;
  original_size:  number;
  size_matched:   number;
  status:         string;
  created_at:     string;
}

export interface WireEngineState {
  btc_price:           number;
  btc_prev:            number;
  target_price:        number;
  chainlink_price:     number;
  chainlink_ts:        number;
  spot_history:        [number, number][];
  pyth_connected:      boolean;
  poly_connected:      boolean;
  clob_authenticated:  boolean;
  market:              WireMarket | null;
  target_ts:           number;
  up_bids:             { [price: string]: number };
  up_asks:             { [price: string]: number };
  down_bids:           { [price: string]: number };
  down_asks:           { [price: string]: number };
  balance:             number;
  portfolio_val:       number;
  positions:           WirePosition[];
  open_orders:         WireOpenOrder[];
}

export interface WireLogEntry {
  ts:      number;
  source:  string;
  level:   'info' | 'warn' | 'error' | 'debug';
  msg:     string;
}

export interface WireSnapshot {
  type: 'snapshot';
  ts:   number;
  data: { state: WireEngineState; logs: WireLogEntry[] };
}

export type WireEvent =
  | WireSnapshot
  | { type: 'btc_tick';      ts: number; data: { price: number; prev: number } }
  | { type: 'chart_history'; ts: number; data: { points: [number, number][] } }
  | { type: 'target';        ts: number; data: { price: number } }
  | { type: 'connection';    ts: number; data: { pyth: boolean; poly: boolean; clob: boolean } }
  | { type: 'market';        ts: number; data: WireMarket }
  | { type: 'orderbook';     ts: number; data: {
      up_bids:   [number, number][];
      up_asks:   [number, number][];
      down_bids: [number, number][];
      down_asks: [number, number][];
      up_buy:    number;
      up_sell:   number;
      down_buy:  number;
      down_sell: number;
    } }
  | { type: 'chainlink';   ts: number; data: { price: number } }
  | { type: 'balance';     ts: number; data: { balance: number; portfolio_val: number } }
  | { type: 'positions';   ts: number; data: { positions: WirePosition[] } }
  | { type: 'orders';      ts: number; data: { orders: WireOpenOrder[] } }
  | { type: 'log';         ts: number; data: WireLogEntry }
  | { type: 'shutdown';    ts: number; data: Record<string, never> };
```

- [ ] **Step 2: Commit**

```bash
git add web/src/types.ts
git commit -m "refactor(web): drop trade + auto wire types"
```

---

### Task 9: Strip the store

**Files:**
- Modify: `web/src/store.ts`

- [ ] **Step 1: Rewrite the file**

Replace `web/src/store.ts` with:

```typescript
import { create } from 'zustand';
import type {
  WireEvent,
  WireEngineState,
  WireMarket,
  WirePosition,
  WireOpenOrder,
  ConnLevel,
} from './types';

const HISTORY_RETENTION_SECONDS = 310;
const LOG_CAP   = 500;

let stopWs: (() => void) | null = null;

export interface Market {
  slug:       string;
  endTs:      number;
  upToken:    string;
  downToken:  string;
  upPrice:    number;
  downPrice:  number;
}

export interface Position {
  label:      string;
  size:       number;
  avgPrice:   number;
  curPrice:   number;
  pnl:        number;
  pnlPct:     number;
  createdAt:  string;
}

export interface OpenOrder {
  orderId:       string;
  label:         string;
  side:          string;
  price:         number;
  originalSize:  number;
  sizeMatched:   number;
  status:        string;
  createdAt:     string;
}

export interface Orderbook {
  upBids:    [number, number][];
  upAsks:    [number, number][];
  downBids:  [number, number][];
  downAsks:  [number, number][];
  upBuy:     number;
  upSell:    number;
  downBuy:   number;
  downSell:  number;
}

export interface LogEntry {
  ts:     number;
  source: string;
  level:  'info' | 'warn' | 'error' | 'debug';
  msg:    string;
}

interface State {
  btc:           { price: number; prev: number };
  target:        number;
  market:        Market | null;
  orderbook:     Orderbook;
  spotHistory:   [number, number][];
  conn:          { pyth: boolean; poly: boolean; clob: boolean; ws: ConnLevel };
  balance:       number;
  portfolioVal:  number;
  positions:     Position[];
  orders:        OpenOrder[];
  logs:          LogEntry[];
  serverTimeOffsetMs: number;
  reset:        () => void;
  connect:      () => void;
  disconnect:   () => void;
}

const emptyOrderbook: Orderbook = {
  upBids: [], upAsks: [], downBids: [], downAsks: [],
  upBuy: 0, upSell: 0, downBuy: 0, downSell: 0,
};

function marketFromWire(m: WireMarket | null): Market | null {
  if (!m) return null;
  return {
    slug:      m.slug,
    endTs:     m.end_ts,
    upToken:   m.up_token,
    downToken: m.down_token,
    upPrice:   m.up_price,
    downPrice: m.down_price,
  };
}

function num(x: unknown): number {
  const n = typeof x === 'number' ? x : Number(x);
  return Number.isFinite(n) ? n : 0;
}

function positionFromWire(p: WirePosition): Position {
  const size     = num(p.size);
  const avgPrice = num(p.avg_price);
  const curPrice = num(p.cur_price);
  const pnl    = p.pnl    !== undefined ? num(p.pnl)    : size * (curPrice - avgPrice);
  const pnlPct = p.pnl_pct !== undefined ? num(p.pnl_pct) : (avgPrice > 0 ? (curPrice / avgPrice - 1) * 100 : 0);
  return {
    label:     p.label,
    size,
    avgPrice,
    curPrice,
    pnl,
    pnlPct,
    createdAt: p.created_at,
  };
}

function orderFromWire(o: WireOpenOrder): OpenOrder {
  return {
    orderId:      o.order_id,
    label:        o.label,
    side:         o.side,
    price:        o.price,
    originalSize: o.original_size,
    sizeMatched:  o.size_matched,
    status:       o.status,
    createdAt:    o.created_at,
  };
}

function dictPriceMapToPairs(d: { [k: string]: number }): [number, number][] {
  const out: [number, number][] = [];
  for (const k in d) out.push([Number(k), d[k]]);
  return out;
}

function bestPrice(d: { [k: string]: number }, mode: 'min' | 'max'): number {
  const keys = Object.keys(d);
  if (keys.length === 0) return 0;
  const nums = keys.map(Number);
  return mode === 'min' ? Math.min(...nums) : Math.max(...nums);
}

function applyState(state: WireEngineState): Partial<State> {
  return {
    btc: { price: state.btc_price, prev: state.btc_prev },
    target: state.target_price,
    market: marketFromWire(state.market),
    orderbook: {
      upBids:   dictPriceMapToPairs(state.up_bids),
      upAsks:   dictPriceMapToPairs(state.up_asks),
      downBids: dictPriceMapToPairs(state.down_bids),
      downAsks: dictPriceMapToPairs(state.down_asks),
      upBuy:    bestPrice(state.up_asks,   'min'),
      upSell:   bestPrice(state.up_bids,   'max'),
      downBuy:  bestPrice(state.down_asks, 'min'),
      downSell: bestPrice(state.down_bids, 'max'),
    },
    spotHistory: state.spot_history.slice(),
    conn: {
      pyth: state.pyth_connected,
      poly: state.poly_connected,
      clob: state.clob_authenticated,
      ws:   'open' as ConnLevel,
    },
    balance:          state.balance,
    portfolioVal:     state.portfolio_val,
    positions:        state.positions.map(positionFromWire),
    orders:           state.open_orders.map(orderFromWire),
  };
}

function initialState(): Omit<State, 'reset' | 'connect' | 'disconnect'> {
  return {
    btc:           { price: 0, prev: 0 },
    target:        0,
    market:        null,
    orderbook:     { ...emptyOrderbook },
    spotHistory:   [],
    conn:          { pyth: false, poly: false, clob: false, ws: 'connecting' },
    balance:       -1,
    portfolioVal:  0,
    positions:     [],
    orders:        [],
    logs:          [],
    serverTimeOffsetMs: 0,
  };
}

export const useStore = create<State>((set, get) => ({
  ...initialState(),

  reset: () => {
    const s = get();
    s.disconnect();
    set({ ...initialState() });
  },

  connect: () => {
    stopWs?.();
    stopWs = null;

    const url = `ws://${location.host}/ws`;
    let ws: WebSocket | null = null;
    let backoff = 1000;
    let stopped = false;

    const open = () => {
      if (stopped) return;
      set({ conn: { ...get().conn, ws: 'connecting' } });
      ws = new WebSocket(url);
      ws.onopen = () => {
        backoff = 1000;
        set({ conn: { ...get().conn, ws: 'open' } });
      };
      ws.onmessage = (msg) => {
        try {
          const ev = JSON.parse(msg.data) as WireEvent;
          applyEvent(ev);
        } catch (e) {
          console.error('ws parse', e);
        }
      };
      ws.onerror = () => { };
      ws.onclose = () => {
        if (stopped) return;
        set({ conn: { ...get().conn, ws: 'closed' } });
        setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 30_000);
      };
    };

    stopWs = () => { stopped = true; ws?.close(); };
    open();
  },

  disconnect: () => {
    stopWs?.();
    stopWs = null;
  },
}));

export function applyEvent(ev: WireEvent): void {
  const set = useStore.setState;
  switch (ev.type) {
    case 'snapshot': {
      set({
        ...applyState(ev.data.state),
        logs: ev.data.logs.map(l => ({ ...l })),
        serverTimeOffsetMs: ev.ts * 1000 - Date.now(),
      });
      return;
    }
    case 'btc_tick': {
      const cur = useStore.getState();
      const next = [...cur.spotHistory, [ev.ts, ev.data.price] as [number, number]];
      const cutoff = ev.ts - HISTORY_RETENTION_SECONDS;
      const trimmed = next.filter(([t]) => t >= cutoff);
      set({
        btc: { price: ev.data.price, prev: ev.data.prev },
        spotHistory: trimmed,
      });
      return;
    }
    case 'chart_history': {
      set({ spotHistory: ev.data.points.slice() });
      return;
    }
    case 'target': {
      set({ target: ev.data.price });
      return;
    }
    case 'connection': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, pyth: ev.data.pyth, poly: ev.data.poly, clob: ev.data.clob } });
      return;
    }
    case 'market': {
      set({ market: marketFromWire(ev.data) });
      return;
    }
    case 'orderbook': {
      set({
        orderbook: {
          upBids:   ev.data.up_bids,
          upAsks:   ev.data.up_asks,
          downBids: ev.data.down_bids,
          downAsks: ev.data.down_asks,
          upBuy:    ev.data.up_buy,
          upSell:   ev.data.up_sell,
          downBuy:  ev.data.down_buy,
          downSell: ev.data.down_sell,
        },
      });
      return;
    }
    case 'chainlink': {
      return;
    }
    case 'balance': {
      set({ balance: ev.data.balance, portfolioVal: ev.data.portfolio_val });
      return;
    }
    case 'positions': {
      set({ positions: ev.data.positions.map(positionFromWire) });
      return;
    }
    case 'orders': {
      set({ orders: ev.data.orders.map(orderFromWire) });
      return;
    }
    case 'log': {
      const cur = useStore.getState();
      const next = [...cur.logs, ev.data];
      while (next.length > LOG_CAP) next.shift();
      set({ logs: next });
      return;
    }
    case 'shutdown': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, ws: 'closed' } });
      return;
    }
  }
}
```

- [ ] **Step 2: Commit**

```bash
git add web/src/store.ts
git commit -m "refactor(web): strip auto + trades + toasts from store"
```

---

### Task 10: Delete frontend trade components + api.ts

**Files:**
- Delete: `web/src/components/AutoTradeForm.tsx`
- Delete: `web/src/components/StrategyTelemetry.tsx`
- Delete: `web/src/components/ManualTradePanel.tsx`
- Delete: `web/src/components/Toaster.tsx`
- Delete: `web/src/api.ts`

- [ ] **Step 1: Delete the files**

```bash
rm web/src/components/AutoTradeForm.tsx \
   web/src/components/StrategyTelemetry.tsx \
   web/src/components/ManualTradePanel.tsx \
   web/src/components/Toaster.tsx \
   web/src/api.ts
```

- [ ] **Step 2: Verify nothing imports them**

```bash
grep -rn "AutoTradeForm\|StrategyTelemetry\|ManualTradePanel\|from './components/Toaster'\|from '../api'\|from './api'" web/src
```

Expected: zero matches (any matches mean App.tsx still needs the Task 11 edit, do that next).

- [ ] **Step 3: Commit**

```bash
git add -A
git commit -m "remove(web): drop trade UI components + api client"
```

---

### Task 11: Trim `App.tsx`

**Files:**
- Modify: `web/src/App.tsx`

- [ ] **Step 1: Rewrite the file**

Replace `web/src/App.tsx` with:

```tsx
import { useEffect } from 'react';
import { useStore } from './store';
import PriceBar from './components/PriceBar';
import PriceChart from './components/PriceChart';
import MarketPanel from './components/MarketPanel';
import OrderBook from './components/OrderBook';
import PositionsTable from './components/PositionsTable';
import OrdersTable from './components/OrdersTable';
import LogPanel from './components/LogPanel';

function ConnectionBanner() {
  const ws = useStore(s => s.conn.ws);
  if (ws === 'open') return null;
  const text = ws === 'connecting' ? 'Disconnected — reconnecting…' : 'Disconnected';
  return (
    <div className="fixed top-0 left-0 right-0 z-50 bg-red-700 text-white text-center text-sm py-1">
      {text}
    </div>
  );
}

export default function App() {
  const connect    = useStore(s => s.connect);
  const disconnect = useStore(s => s.disconnect);

  useEffect(() => {
    connect();
    return () => disconnect();
  }, [connect, disconnect]);

  return (
    <div className="min-h-screen flex flex-col bg-bg text-white">
      <ConnectionBanner />

      <PriceBar />

      <div className="flex-1 grid grid-cols-[1fr_360px] overflow-hidden">
        <div className="border-r border-border overflow-hidden p-3">
          <PriceChart />
        </div>
        <div className="flex flex-col overflow-y-auto">
          <div className="p-3 border-b border-border">
            <MarketPanel />
          </div>
        </div>
      </div>

      <div className="h-[28rem] grid grid-cols-[1fr_1fr_360px] border-t border-border">
        <div className="p-3 border-r border-border overflow-hidden">
          <PositionsTable />
        </div>
        <div className="p-3 border-r border-border overflow-hidden">
          <OrdersTable />
        </div>
        <div className="p-3 overflow-hidden">
          <OrderBook />
        </div>
      </div>

      <div className="h-72 border-t border-border p-3 overflow-hidden">
        <LogPanel />
      </div>
    </div>
  );
}
```

- [ ] **Step 2: Commit**

```bash
git add web/src/App.tsx
git commit -m "refactor(web): drop trade panels from App layout"
```

---

### Task 12: Update `store.test.ts`

**Files:**
- Modify: `web/src/store.test.ts`

- [ ] **Step 1: Read the file**

```bash
cat web/src/store.test.ts
```

- [ ] **Step 2: Remove assertions on deleted slices**

For each test that touches `auto`, `trades`, `toasts`, `paperMode`, `paperBalanceInit`, `auto_state`, or `trade` events, delete the test. Keep tests for snapshot, btc_tick, orderbook, positions, orders, log.

If a test uses helper imports from `store.ts` that no longer exist (`openPositionsCost`, `unrealizedPnl`, `holdingFromWire`, `autoFromWire`), delete that test.

- [ ] **Step 3: Run vitest**

```bash
cd web && npm test 2>&1 | tail -30
```

Expected: all tests pass.

- [ ] **Step 4: Commit**

```bash
git add web/src/store.test.ts
git commit -m "test(web): prune store tests for removed surfaces"
```

---

### Task 13: Examine and prune individual components

Some of the kept components reference `auto`, `trades`, or other removed store slices. Audit and fix.

**Files:** any file in `web/src/components/` that fails the build.

- [ ] **Step 1: Build the frontend**

```bash
cd web && npm run build 2>&1 | tail -60
```

- [ ] **Step 2: For each TypeScript error**, open the referenced file and remove the offending reference. Common targets:
- `MarketPanel.tsx` may render `auto.signalPending` / `paperMode` — strip those props
- `PriceBar.tsx` may render `auto.enabled` / paper balance — strip
- `LogPanel.tsx` may filter by `trades` — strip
- `PositionsTable.tsx`, `OrdersTable.tsx` — generally unaffected (use `positions` and `orders`)

- [ ] **Step 3: Re-run build**

```bash
cd web && npm run build 2>&1 | tail -20
```

Expected: build succeeds.

- [ ] **Step 4: Commit**

```bash
git add web/src/components/
git commit -m "fix(web): drop dead auto + trade refs from retained components"
```

---

### Task 14: Update `CLAUDE.md` and delete v3 spec

**Files:**
- Modify: `CLAUDE.md`
- Delete: `docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md`

- [ ] **Step 1: Rewrite `CLAUDE.md`** to describe the monitor-only build.

Key changes:
- The "Big-picture architecture" section: drop "A hybrid maker-first strategy (strategy v3) is wired in via `BotEngine._check_strategy`, called every Pyth tick from `_on_pyth_tick`." Replace with: "The service streams BTC spot and Polymarket market data into a read-only UI; there is no trading."
- Drop the entire "Strategy v3 (hybrid maker)" section.
- In "Big-picture architecture" → server.py bullet: keep `/api/health`, `/api/state`, `/ws`, static mount. Drop `/api/auto/*` and `/api/manual/*` bullets.
- In "Big-picture architecture" → engine.py worker list: keep all eight workers but drop the sentence about strategy v3 wiring and the "Manual trade rails" paragraph.
- In "Conventions worth knowing": drop the "Order submission" bullet and the "Read-only mode" bullet's second half (about `/api/auto/*` and `_check_strategy`).
- Update the "Common commands" pytest examples if any reference deleted test files.

- [ ] **Step 2: Delete the v3 spec doc**

```bash
rm "docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md"
```

- [ ] **Step 3: Commit**

```bash
git add CLAUDE.md docs/
git commit -m "docs: rewrite CLAUDE.md for monitor-only build; remove v3 spec"
```

---

### Task 15: Final verification

- [ ] **Step 1: Run backend tests**

```bash
pytest 2>&1 | tail -10
```

Expected: all pass.

- [ ] **Step 2: Run frontend tests + build**

```bash
cd web && npm test 2>&1 | tail -10
cd web && npm run build 2>&1 | tail -10
```

Expected: both succeed.

- [ ] **Step 3: Smoke-test the server**

```bash
python -c "from server import app; print([r.path for r in app.routes if hasattr(r, 'path')])"
```

Expected: only `/api/health`, `/api/state`, `/ws`, plus the Static mount.

- [ ] **Step 4: Grep for residue**

```bash
grep -rn "STRAT_\|_check_strategy\|_place_buy\|_place_sell\|_submit_order\|AutoState\|InventoryState\|SigmaState\|OpenOrderTrack" \
  --include="*.py" --include="*.ts" --include="*.tsx" \
  --exclude-dir=.worktrees --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=docs .
```

Expected: zero matches.

- [ ] **Step 5: Final commit (if any test fixes needed)**

If any verification step required edits, commit them with `chore: post-strip cleanup`.

---

## Self-review against the spec

- ✅ Backend deletions (4 modules + 15 tests + AutoState/InventoryState/SigmaState/OpenOrderTrack + ~25 methods + `_check_strategy` call site + paper-mode envs + STRAT_*): Task 1, 2, 3, 4, 6.
- ✅ Server endpoint deletions (`/api/auto/*`, `/api/manual/*`): Task 5.
- ✅ Frontend deletions (4 components + api.ts + types + store slices + App.tsx panels): Tasks 8, 9, 10, 11, 13.
- ✅ Test pruning: Tasks 7, 12.
- ✅ CLAUDE.md rewrite + v3 spec removal: Task 14.
- ✅ Acceptance criteria (pytest, npm test, npm build, no residue): Task 15.
