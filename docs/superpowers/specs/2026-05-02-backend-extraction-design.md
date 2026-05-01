# Backend Extraction Design

**Date:** 2026-05-02
**Sub-project:** #1 of 3 (decomposition: backend extraction → web UI → strategy redesign)
**Status:** Design

## Context

Today the project is a single-file-style Python app built around `TerminalApp` ([terminal.py](../../../terminal.py)), a Textual UI that doubles as the orchestrator. Background workers (Pyth SSE, Polymarket WS, Chainlink, market polling, CLOB auth, positions polling, auto-trade strategy) live as `@work`-decorated methods on the app. Live state — BTC price, target, orderbook dicts, market window, balance, positions, auto-trade flags — lives inside Textual `reactive` widget attributes (`PriceBar.btc_price`, `BtcPriceChart.prices`, `MarketPanel.up_buy`, etc.). Logging is a Rich-markup stream into a `RichLog` widget.

The product goal is to replace the TUI with a browser-based UI that mirrors Polymarket's chart aesthetic. Before that frontend can be built, the trading core has to be extracted from Textual into a transport-agnostic engine that serves real-time data over HTTP/WebSocket.

This is sub-project #1 of three. Web UI (#2) and strategy redesign (#3) are separate designs and follow this one.

## Goals

- Extract all trading logic and state from Textual into a headless `BotEngine` that knows nothing about HTTP or WebSocket.
- Stand up a FastAPI server that owns one `BotEngine` instance, streams live state to browsers over a single WebSocket, and exposes a small REST surface for actions.
- Remove the TUI entirely. The bot is now a service.
- Preserve all current trading behavior unchanged. No strategy edits in this sub-project.

## Non-goals

- Building the web frontend. The server will mount a stub `index.html` so `http://localhost:8000` returns something, but the React/Vite frontend belongs to sub-project #2.
- Changing strategy rules, parameters, or signals. That is sub-project #3.
- Multi-user support, remote access, hosted deployment, or auth. The bot is local-only on `127.0.0.1`.
- Persisting state across restarts beyond what already exists (the daily trade log file at `logs/YYYY-MM-DD.log`).

## Architecture

### Process model

A single Python process running an asyncio event loop. Uvicorn serves FastAPI; the Pyth, Polymarket WS, Chainlink, market-poll, CLOB-init, positions-loop, preflight, and auto-trade-tick workers run as `asyncio.create_task` jobs in the same loop. They share state through one `BotEngine` instance.

If FastAPI crashes, workers crash with it. Acceptable for a single-user bot. No Redis, no IPC, no second process.

### Network exposure

- Bind `127.0.0.1` only.
- No authentication. The OS loopback boundary is the security boundary.
- HTTP and WebSocket on the same port (default `8000`).

### Module structure

- **`engine.py`** *(new)* — defines `BotEngine`. Owns `EngineState` (the dataclass replacing the reactive widget attributes), spawns and supervises workers, exposes a `subscribe()` API for clients to receive events, and provides imperative methods for actions (toggle auto, update auto config, place manual order). No FastAPI imports, no Textual imports.
- **`server.py`** *(new)* — FastAPI app. Creates one `BotEngine` at startup, calls `engine.start()`, mounts the WebSocket at `/ws`, REST endpoints under `/api/`, and a static file mount at `/` for the (stub) frontend. Entry point: `python server.py` or `uvicorn server:app --host 127.0.0.1 --port 8000`.
- **`strategy.py`** *(modified)* — `StrategyMixin` is rewritten as a plain class composed into `BotEngine`. Drop Textual widget imports (`Button`, `DataTable`, `Input`, `Label`, `MarketPanel`, `PriceBar`). Read state via `self.state` instead of `query_one()`. Call `self._broadcast_log(...)` instead of `self._log(...)` writing to a `RichLog`. Trading logic itself does not change.
- **`api.py`** *(unchanged)* — already framework-agnostic.
- **`models.py`** *(unchanged)* — already framework-agnostic.
- **`config.py`** *(modified)* — add `SERVER_HOST`, `SERVER_PORT` env vars (default `127.0.0.1` / `8000`).
- **`terminal.py`** *(deleted)*
- **`widgets.py`** *(deleted)*
- **`requirements.txt`** *(modified)* — remove `textual`; add `fastapi>=0.115`, `uvicorn[standard]>=0.32`. Keep `rich` only if needed elsewhere; otherwise drop. (Audit shows `rich.text.Text` is used only by `terminal.py`/`widgets.py`/`strategy.py` for widget rendering, so it goes too once those callsites are removed.)
- **`web/`** *(new)* — directory for the eventual frontend bundle. For sub-project #1, contains a single `index.html` stub explaining the web UI ships in the next sub-project.

## State extraction

### Current state locations (to be removed)

- `PriceBar.btc_price`, `btc_prev`, `target_price`, `connected`, `poly_conn`, `balance`, `portfolio_val`
- `BtcPriceChart.prices`, `target`
- `MarketPanel.market`, `up_buy`, `up_sell`, `down_buy`, `down_sell`
- `OrderBookPanel.bids`, `asks`
- `TerminalApp._market`, `_clob`, `_bids`, `_asks`, `_down_bids`, `_down_asks`, `_target_ts`, `_chainlink_price`, `_chainlink_ts`, `_spot_history`
- `StrategyMixin._auto_enabled`, `_auto_size`, `_auto_order_type`, `_auto_order_busy`, `_signal_pending`, `_prev_btc_price`, `_auto_pos_up*`, `_auto_pos_down*`, `_auto_buy_count`

### New state location

```python
# engine.py
@dataclass
class Holding:
    direction: str           # "UP" or "DOWN"
    token: str
    entry_price: float
    shares: float
    ts: str                  # display timestamp

@dataclass
class AutoState:
    enabled: bool = False
    size: float = AUTO_SIZE_DEFAULT
    order_type: str = "FOK"
    busy: bool = False
    signal_pending: bool = False
    buy_count: int = 0
    holding_up: Optional[Holding] = None
    holding_down: Optional[Holding] = None

@dataclass
class EngineState:
    # Price feeds
    btc_price: float = 0.0
    btc_prev: float = 0.0
    target_price: float = 0.0
    chainlink_price: float = 0.0
    chainlink_ts: float = 0.0
    spot_history: list[tuple[float, float]] = field(default_factory=list)
    # Connections
    pyth_connected: bool = False
    poly_connected: bool = False
    clob_authenticated: bool = False
    # Market
    market: Optional[BtcMarket] = None
    target_ts: float = 0.0
    # Order book (UP token, DOWN token)
    up_bids: dict[float, float] = field(default_factory=dict)
    up_asks: dict[float, float] = field(default_factory=dict)
    down_bids: dict[float, float] = field(default_factory=dict)
    down_asks: dict[float, float] = field(default_factory=dict)
    # Wallet
    balance: float = -1.0
    portfolio_val: float = 0.0
    # Polymarket positions and orders
    positions: list[Position] = field(default_factory=list)
    open_orders: list[OpenOrder] = field(default_factory=list)
    # Auto-trade
    auto: AutoState = field(default_factory=AutoState)
```

`BotEngine` holds one `EngineState`. Workers mutate it directly under the engine's `asyncio.Lock` for any compound update, then call `engine.broadcast(event)` to notify clients.

## WebSocket protocol

One endpoint: `GET /ws` upgraded to WebSocket.

### Connection lifecycle

1. Client connects.
2. Server sends a `snapshot` event containing the full current `EngineState` serialized as JSON.
3. Server streams incremental `update` events as state changes.
4. Server sends `ping` every 20s; client expected to send `pong` (or vice versa — any message resets the read deadline).
5. Connection closes if the client disconnects or the server shuts down.

### Event format

Every message is a JSON object: `{"type": "<event_type>", "ts": <unix_seconds>, "data": {...}}`.

### Event types

- `snapshot` — full `EngineState` dump. Sent once on connect.
- `btc_tick` — `{price, prev}`. Sent on every Pyth tick (~400 ms ≈ 2.5 Hz).
- `chart_history` — `{points: [[ts, price], ...]}`. Sent on connect (full window) and on market window rotation (cleared).
- `target` — `{price}`. Sent when `target_price` is first discovered for the current window.
- `connection` — `{pyth: bool, poly: bool, clob: bool}`. Sent on any connection state change.
- `market` — `{slug, end_ts, up_token, down_token, up_price, down_price}`. Sent on market rotation (every 5 min) and on `last_trade_price` updates.
- `orderbook` — `{up_bids, up_asks, down_bids, down_asks, up_buy, up_sell, down_buy, down_sell}`. Sent on Poly WS book/price_change events. Coalesced to at most 10 Hz to avoid flooding the browser; if multiple updates land within 100 ms, only the latest is sent.
- `chainlink` — `{price}`. Sent on each Chainlink WS tick.
- `balance` — `{balance, portfolio_val}`.
- `positions` — `{positions: [...]}`. Full list, sent every refresh cycle (10s) or after a fill.
- `orders` — `{orders: [...]}`. Full list, sent every refresh cycle or after a placement.
- `auto_state` — `{enabled, size, order_type, busy, buy_count, holding_up, holding_down}`. Sent on any change.
- `log` — `{level, source, msg}`. Sent for every operational log line. `level` ∈ `{"info", "warn", "error", "debug"}`. `source` is a short tag like `"pyth"`, `"poly"`, `"auto"`, `"clob"`, `"market"`, `"chainlink"`, `"preflight"`. `msg` is plaintext (Rich markup stripped).
- `trade` — `{action, direction, reason, price, size, status, error}`. Sent for every order submission attempt and result. `action` is `"buy"` or `"sell"`; `direction` is `"UP"` or `"DOWN"`; `reason` is the strategy tag like `"Accel"`, `"Delta+100"`, `"ProfitTarget"`, `"Last10s"`, or `"Manual"`; `status` is `"submitted"`, `"confirmed"`, or `"failed"`; `error` is the error string when status is `"failed"`. Distinct from `log` so the frontend can render trade activity in its own panel.

### Backpressure

Each connected WebSocket has a per-client `asyncio.Queue` of bounded size (capacity 256). The broadcaster `put_nowait`s into each queue; if a queue is full, the oldest entry is dropped and a `dropped_messages` counter on that client is incremented. A separate task per client drains the queue and writes to the socket. Slow clients can't stall the engine.

Snapshot and trade events bypass coalescing — they always flush.

## REST API

Base path: `/api/`. All endpoints return JSON.

- **`GET /api/health`** → `{"ok": true, "uptime_seconds": float}`
- **`GET /api/state`** → full `EngineState` snapshot (same content as the WS `snapshot` event). Useful for debugging.
- **`POST /api/auto/toggle`** → flips `auto.enabled`. Body: empty or `{"enabled": bool}`. Response: new `AutoState`.
- **`POST /api/auto/config`** → updates `auto.size` and `auto.order_type`. Body: `{"size": float, "order_type": "FOK"|"GTC"}`. Response: new `AutoState`.
- **`POST /api/manual/buy`** → `{"direction": "UP"|"DOWN", "size_usd": float, "order_type": "FOK"|"GTC"}`. Calls into the same `_place_buy` path used by auto-trade. Response: `{"ok": bool, "error": str|null}`.
- **`POST /api/manual/sell`** → `{"direction": "UP"|"DOWN", "shares": float, "order_type": "FOK"|"GTC"}`. Calls into the same `_place_sell` path. Response: `{"ok": bool, "error": str|null}`.

The manual endpoints are scaffolded now because they're trivial wrappers around existing `_submit_order` logic. Sub-project #2 (the web UI) consumes them.

### Static files

FastAPI mounts `web/` at `/`. For sub-project #1 the only file there is `index.html`:

```html
<!doctype html>
<html><body>
  <h1>BTC 5M Bot — backend running</h1>
  <p>Web UI lands in sub-project #2. Backend is live; connect a WS client to ws://127.0.0.1:8000/ws to see events.</p>
</body></html>
```

## Logging

The `_log` method on `TerminalApp` writes Rich markup like `"[cyan]Pyth[/cyan] [green]Connected[/green]"` directly to a `RichLog` widget. After extraction, logging becomes:

1. A new `BotEngine.log(source: str, msg: str, level: str = "info")` method.
2. Strip any residual Rich markup from `msg` with a regex (`re.sub(r"\[/?[^\[\]]*\]", "", msg)`).
3. Append to an in-memory ring buffer (`collections.deque(maxlen=500)`) so newly connecting clients can replay recent history.
4. Broadcast a `log` event over WS.
5. Also `print()` to stdout so `journalctl`-style debugging works when running headless.

`_log_trade` (the daily file at `logs/YYYY-MM-DD.log`) moves to `BotEngine` unchanged.

Existing call sites use markup tags as visual sugar (`[cyan]Pyth[/cyan]`, `[red]Disconnected[/red]`). Those are translated mechanically:

- The first `[color]TAG[/color]` becomes the `source` field.
- All remaining markup is stripped from `msg`.
- Levels are inferred from content keywords (`error`, `failed`, `red` → `"error"`; `warn`, `yellow` → `"warn"`; otherwise `"info"`).

A small helper in `engine.py` does the translation so existing call sites barely change.

## Throttling and event coalescing

- **Pyth ticks** (~2.5 Hz) — sent unmodified. Low frequency for a websocket.
- **Orderbook** — Polymarket WS can fire bursts of `price_change` events. The engine maintains a "dirty" flag and a 100 ms timer; on tick, if the orderbook is dirty, broadcast a single `orderbook` event and clear the flag.
- **Chart history** — sent only on connect and on window rotation. Live updates come from the `btc_tick` stream; the frontend appends.

## Concurrency and lifecycle

- **Startup:** `server.py` constructs `BotEngine`, calls `await engine.start()` in FastAPI's `lifespan` startup phase. `engine.start()` launches all worker tasks (Pyth, Poly WS, Chainlink, market loop, CLOB auth, positions loop, preflight, auto-trade tick) and returns immediately. CLOB auth and preflight run in the background; the UI reflects their progress through `connection` events. Server is listening before auth completes.
- **Shutdown:** FastAPI `lifespan` calls `await engine.stop()`, which cancels worker tasks, closes WS sessions to upstream services, and disconnects all clients with code 1001.
- **Reconnection:** workers retain their existing reconnect loops. A worker that fails terminally sets `pyth_connected=False` (or equivalent) and broadcasts a `connection` event so the UI shows red dots.
- **Locking:** state mutations that span multiple fields (e.g., market rotation: clear orderbook, reset auto state, reset chart) wrap in an `asyncio.Lock`. Single-field updates (e.g., `state.btc_price = x`) do not — Python's GIL makes them atomic.

## Testing

- **Unit tests for `BotEngine`:** state transitions on simulated events. Confirm market rotation clears orderbook + auto positions; confirm balance guard stops auto-trade; confirm orderbook coalescing collapses bursts.
- **Smoke test:** `python server.py`, open a browser to `http://127.0.0.1:8000`, see the stub. Connect with `wscat -c ws://127.0.0.1:8000/ws` and confirm `snapshot` arrives followed by streaming events.
- **Regression check:** with the bot running, verify auto-trade still places orders correctly against a live BTC market window. The bot's behavior must be identical to the pre-extraction version.

## Migration sketch (refined into a real plan by the writing-plans skill)

The TUI cannot keep working incrementally — its widgets are the state container today, so as soon as state moves to `EngineState` the widgets stop seeing it. Migration is a single cutover, not a gradual replacement:

1. Build the new core in parallel: add `engine.py` (state + skeleton workers), then port each existing worker's body into `BotEngine` methods. The existing `terminal.py` is untouched and unrun during this step.
2. Port `StrategyMixin` to read from `engine.state` and emit logs/trades via `engine.log(...)` and `engine.broadcast(...)`. Drop all `query_one(...)` calls.
3. Add `server.py` with FastAPI, the `/ws` endpoint, REST endpoints, and the static `web/` mount. Bot is runnable via `python server.py`.
4. Smoke-test: connect with `wscat -c ws://127.0.0.1:8000/ws`, observe `snapshot` plus streaming events. Verify a live BTC market window plays through correctly with `auto.enabled = false`.
5. Cutover: delete `terminal.py`, `widgets.py`. Drop `textual` and `rich` from `requirements.txt` (audit confirms `rich.text.Text` is only used in widget rendering paths, which are deleted). Update README to point to `python server.py`.
6. Regression test: run with `auto.enabled = true` against a live market. Confirm orders place and exit identically to the pre-extraction version.
7. Add unit tests for state transitions and event coalescing.

## Risks

- **Behavior drift:** moving workers verbatim is the safest path, but the change from "Textual reactive triggers refresh" to "engine mutates state then broadcasts" introduces a new ordering. Mitigation: port workers one at a time with their bodies copied verbatim (no logic edits), and run a regression test against a live market window before deleting the TUI.
- **WS message volume:** Pyth + orderbook bursts could swamp a slow browser. Mitigation: per-client bounded queues + orderbook coalescing.
- **Loss of Rich-markup logs:** the TUI's colored log lines were nice. Mitigation: structured `{source, level, msg}` lets the web UI do better coloring than Rich ever did.
- **CLOB client is sync:** `py-clob-client` runs in `asyncio.to_thread`. Already true today. No change.
