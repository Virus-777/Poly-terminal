# TypeScript Port of BTC 5M Bot — Design

**Status:** Approved
**Date:** 2026-05-25
**Scope:** Port the Python backend (`engine.py`, `server.py`, `api.py`, `config.py`, `models.py`, `strategy.py`) to a TypeScript Node service in `ts-server/`. Python code stays in place for side-by-side comparison. Existing frontend (`web/`) is untouched and must connect to the new server unchanged.

## Goals

1. **Wire-compatible parity.** Same `/api/health`, `/api/state`, `/ws` shapes; same event types; same env vars; same log format. The existing `web/` frontend connects unchanged.
2. **Feature parity, including paper-strategy worker.** All eight workers from the Python engine are present.
3. **Idiomatic TS internals.** Module names mirror Python at the top level, but workers split into a `workers/` subfolder so no single file exceeds ~300 lines.
4. **Read-only.** No code path places or cancels orders, matching the Python build.

## Non-goals

- Byte-for-byte module/function naming. Internal structure is idiomatic TS.
- Replacing or removing the Python code in this PR. That can happen later once parity is verified live.
- Porting the full pytest suite (12 test files). Only the highest-risk pure-logic tests are ported.
- New features the Python build lacks.
- Frontend changes.

## Stack

- **Runtime:** Node.js (latest LTS).
- **Framework:** Fastify + `@fastify/websocket` + `@fastify/static`.
- **Polymarket SDK:** `@polymarket/clob-client-v2` (v1.0.6). Matches the Python `py_clob_client_v2`. Brings `viem`, `axios`, `@ethersproject/wallet`, `@ethersproject/providers` transitively.
- **WebSockets:** `ws` package for the three raw WS connections (Binance, Polymarket market, Polymarket live-data).
- **HTTP:** native `fetch` (Node 22+).
- **Env loading:** `dotenv`.
- **Tests:** `vitest`.
- **Dev runner:** `tsx` (watch mode).
- **Build:** `tsc` → `ts-server/dist/`.

## Module layout

```
ts-server/
  package.json
  tsconfig.json
  vitest.config.ts
  src/
    server.ts              Fastify app, /api/health, /api/state, /ws, static mount, graceful shutdown
    engine.ts              BotEngine class: EngineState, pub/sub, snapshot, log buffer, lifecycle, paper-fill helpers
    config.ts              dotenv loader, env vars, STRAT_CFG, endpoint URLs
    models.ts              BtcMarket, Position, OpenOrder, PaperPosition types + btcSlug() + fmtUsd()
    api.ts                 fetchMarket(slug), fetchPositions(address) — Gamma + Data REST
    strategy.ts            pure computeActions(state, cfg, now) → Action[]
    clob.ts                @polymarket/clob-client-v2 wrapper: auth, balance, openOrders, preflight (GET /ok, /time)
    wire.ts                snake_case wire-shape types + toWire(...) serializers
    workers/
      binance.ts           Binance @trade WS → onSpotTick
      poly-ws.ts           Polymarket CLOB market WS → book/price_change/last_trade_price
      chainlink.ts         Polymarket live-data WS → chainlink BTC/USD
      market-loop.ts       30s slug rotation + onMarketRotation
      positions-loop.ts    2s balance / 10s positions+orders
      strategy.ts          tick-event-driven strategy evaluator
      clob-init.ts         auth retry loop
      preflight.ts         one-shot CLOB reachability check
    util/
      pubsub.ts            subscriber queue with drop-oldest-on-full
      ws-client.ts         reconnecting WS wrapper with exponential backoff (3 → 60s)
      deferred.ts          Promise-based deferred for queue take()
  tests/
    strategy.test.ts       port of tests/test_strategy.py — every case
    paper-fill.test.ts     paper-fill dedupe + balance gate + PnL math
    orderbook-coalesce.test.ts   100 ms coalescer
```

## Architecture

Single-process Node service. One `BotEngine` instance owns all live state in an `EngineState` object (parity with Python's `@dataclass EngineState`). Eight long-lived workers spawn at startup and write into that state, broadcasting events through a pub/sub queue. Fastify exposes `/api/health`, `/api/state` (snapshot), `/ws` (event stream), and serves the frontend from `../web/dist/` if present.

### EngineState fields

```ts
type EngineState = {
  // Price feeds
  btcPrice: number;            btcPrev: number;
  targetPrice: number;
  chainlinkPrice: number;      chainlinkTs: number;
  spotHistory: Array<[number, number]>;  // (epoch s, price), trimmed to 310 s

  // Connections
  spotConnected: boolean;      polyConnected: boolean;     clobAuthenticated: boolean;

  // Market window
  market: BtcMarket | null;
  targetTs: number;

  // Order book (price → size)
  upBids:   Map<number, number>;  upAsks:   Map<number, number>;
  downBids: Map<number, number>;  downAsks: Map<number, number>;

  // Wallet
  balance: number;            // -1 until first CLOB balance fetch succeeds
  portfolioVal: number;

  // Polymarket reads
  positions: Position[];
  openOrders: OpenOrder[];

  // Strategy v4 (paper)
  last10Prices: number[];                              // bounded length 10
  paperUp: PaperPosition | null;
  paperDown: PaperPosition | null;
  btcAboveBandSince: number;
  btcBelowBandSince: number;
  paperRealizedPnl: number;
  paperBalance: number;        // initialized to STRAT_INITIAL_BALANCE
};
```

The internal state uses camelCase and native `Map` for books (matches Python dict semantics). The `wire.ts` serializer converts to snake_case + plain object for the wire format.

### Workers (eight)

Each worker is `async function workerXxx(engine: BotEngine, signal: AbortSignal): Promise<void>` and is spawned from `engine.start()`. Workers respect `signal` to exit their reconnect loops.

1. **binance** — `wss://stream.binance.com:9443/ws/btcusdt@trade`. Single-stream URL, no subscribe message. On every `e:'trade'` event, calls `engine.onSpotTick(price)`. WS-level ping 20 s; recv-timeout 30 s forces reconnect. Exponential backoff 3 → 60 s.
2. **poly-ws** — `wss://ws-subscriptions-clob.polymarket.com/ws/market`. After open, sends `{assets_ids:[up,down], type:'market', initial_dump:true, level:2, custom_feature_enabled:true}`. App-level `PING`/`PONG` every 12 s. Handles `book`, `price_change`, `last_trade_price`. Resubscribes when `state.market.up_token` changes.
3. **chainlink** — `wss://ws-live-data.polymarket.com`. Sends `{action:'subscribe', subscriptions:[{topic:'crypto_prices_chainlink', type:'*', filters:'{"symbol":"btc/usd"}'}]}`. App-level PING every 5 s.
4. **market-loop** — every 30 s, computes current slug (`btc-updown-5m-${5min_floor}`), calls `fetchMarket(slug)`. On slug change, runs `onMarketRotation(market)`.
5. **positions-loop** — two-tier refresh. Every 2 s: USDC balance via `client.getBalanceAllowance({asset_type: AssetType.COLLATERAL})`. Every 10 s (5th iteration): positions via `fetchPositions(address)` and `client.getOpenOrders({})`.
6. **clob-init** — instantiates `@polymarket/clob-client-v2` from env. Retries on transient errors (`status_code=None`, 500/502/503/504, timeouts) with exponential backoff. Permanent failures log and exit; engine continues in read-only mode.
7. **preflight** — waits up to 60 s for `engine._clob`, then runs `GET /ok` and `GET /time` once. Logs `CLOB reachable ✓` or the error.
8. **strategy** — only spawned if `STRAT_ENABLED=1`. Awaits `engine.tickEvent` (set by every `onSpotTick`), calls `computeActions(state, STRAT_CFG, now)`, dispatches each action through `engine.applyPaperAction(a)`.

### Tick event implementation

Python uses `asyncio.Event`. In TS, a custom one-shot signal:

```ts
class TickSignal {
  private deferred = makeDeferred<void>();
  wait(): Promise<void> { return this.deferred.promise; }
  set(): void { const d = this.deferred; this.deferred = makeDeferred(); d.resolve(); }
}
```

Strategy worker: `await engine.tickSignal.wait()` → process → loop. Multiple ticks during processing collapse to one (matches Python `Event.set()` + `clear()` semantics).

### Pub/sub

`BotEngine.subscribe()` returns a `SubscriberQueue` with `take(): Promise<Event>` and `close()`. Bounded at 256 events; overflow drops oldest. `broadcast(event)` pushes into every subscriber.

`SubscriberQueue` implementation:
- `buffer: Event[]` (ring of max 256)
- `pendingTake: Deferred<Event> | null`
- `push(ev)`: if `pendingTake`, resolve it; else append (drop oldest if full)
- `take()`: if `buffer.length`, shift and return; else create `pendingTake` and return its promise

### Paper-fill dispatch (the tricky part)

Mirrors Python `_apply_paper_action` + `_finalize_paper_fill` + `_do_paper_fill`:

1. `applyPaperAction(a)`: derive side (`'up'` if `BuyUp|SellUp`, else `'down'`). If `inFlight[side]` set, drop. If buy and `paperBalance < STRAT_SIZE_USD`, log + drop. Else log `Signal: ...`, set `inFlight[side] = a`, schedule `setTimeout(() => { doPaperFill(a); delete inFlight[side]; }, STRAT_LATENCY_MS)`.
2. `doPaperFill(a)`: synchronous against current book. Updates `paperUp`/`paperDown`, `paperBalance`, `paperRealizedPnl`. Logs the fill. Broadcasts `strategy` event.
3. On market rotation: `onMarketRotation` calls `doPaperFill(SellUp({reason:'resolution'}))` and `doPaperFill(SellDown({reason:'resolution'}))` synchronously (no latency wait — by rotation, the market has already resolved).

### Order-book coalescing

`engine.markOrderBookDirty()` sets `dirty=true`. If no flusher pending, schedules one with `setTimeout(flush, 100)`. `flush()` clears the flag, derives best prices, broadcasts one `orderbook` event with both full books and best prices.

### Lifecycle

`server.ts`:
```ts
const engine = new BotEngine();
const fastify = Fastify({logger:false});
await engine.start();
fastify.addHook('onClose', async () => { await engine.stop(); });
await fastify.listen({host: SERVER_HOST, port: SERVER_PORT});
process.on('SIGINT', () => fastify.close());
process.on('SIGTERM', () => fastify.close());
```

`engine.start()` creates one `AbortController`, spawns eight worker promises (don't await), stores them.

`engine.stop()` aborts the controller, awaits all worker promises with `Promise.race([allSettled, sleep(5000)])`, then broadcasts `{type:'shutdown'}` to every subscriber and tears down the coalescer timer.

`/ws` handler reads its queue until either the socket closes or a `shutdown` event arrives, then unsubscribes and disconnects.

## Wire compatibility rules

The frontend depends on these exactly — every rule below is load-bearing for the existing UI:

- **All JSON keys snake_case.** Internal code uses camelCase; `wire.ts` serializes at the broadcast boundary.
- **`spot_history`** as `[number, number][]` (epoch seconds, price). Trimmed to 310 s in `onSpotTick`. **Not cleared on market rotation** (chart line continuity + target lookup).
- **`positions` items** include `pnl` and `pnl_pct` computed server-side: `pnl = size * (cur_price - avg_price)`, `pnl_pct = avg_price ? ((cur_price/avg_price) - 1) * 100 : 0`.
- **`balance: -1.0`** sentinel means "not yet fetched". Only replace once the CLOB balance query succeeds.
- **`snapshot` event** payload:
  ```json
  {
    "type": "snapshot", "ts": <unix>,
    "data": {
      "state": <all wire-state fields except paper-strategy fields>,
      "logs":  [<last 500 log entries>],
      "strategy": {enabled, size_usd, latency_ms, balance, realized_pnl, has_paper_up, has_paper_down}
    }
  }
  ```
  Paper-strategy fields are stripped from `state` and surfaced only in `data.strategy`. Per-event `strategy` broadcasts can race with WS connect, so the snapshot is the only reliable initial-paper-state channel.
- **`orderbook` event** payload includes both the full books (as `[price, size][]` arrays) and the derived best prices (`up_buy`, `up_sell`, `down_buy`, `down_sell`).
- **`log` event** payload: `{ts, source, level, msg}`. No markup stripping (strategy log lines use `[strat_a]` / `[take_profit]` tags).
- **Position-event `created_at`** formatted as `MM-DD HH:MM`. Parse ISO or unix-ms timestamps from upstream; on failure fall back to first 16 chars of the raw string (matches Python's nested try/except).
- **`shutdown` event** `{type:'shutdown', ts, data:{}}` — handlers disconnect when they see it.

## External integrations

### Polymarket CLOB SDK

Construction:

```ts
import {ClobClient, AssetType, OpenOrderParams} from '@polymarket/clob-client-v2';
import {Wallet} from '@ethersproject/wallet';

const wallet = new Wallet(PRIVATE_KEY);
const client = new ClobClient(
  CLOB_HOST,
  CHAIN_ID,        // 137
  wallet,
  undefined,       // creds — set after createOrDeriveApiKey
  SIG_TYPE || 0,   // 0 EOA, 1 Magic, 2 Safe
  FUNDER_ADDR || undefined,
);
const creds = await client.createOrDeriveApiKey();
client.setApiCreds(creds);
```

Calls used:
- `client.getBalanceAllowance({asset_type: AssetType.COLLATERAL})` — returns `{balance: string}` in raw units (10⁶). Divide by 10⁶ to get USDC.
- `client.getOpenOrders({})` — returns array of order objects with `id, asset_id, side, price, original_size, size_matched, status, created_at`.

**SDK omissions vs py_clob_client_v2:**
- No `get_clob_market_info` pre-warm — the next `getOpenOrders` after rotation pays one extra HTTP. Cost is negligible; skip the optimization.
- No `get_ok` / `get_server_time` convenience methods — preflight worker does raw `fetch(${CLOB_HOST}/ok)` and `fetch(${CLOB_HOST}/time)` directly.

### REST (Gamma + Data API)

Native `fetch`. Both endpoints unauthenticated:

- **Gamma `/markets/slug/{slug}`** — returns market detail. `clobTokenIds` and `outcomePrices` come back as **JSON-encoded strings inside the JSON response**: `JSON.parse(m.clobTokenIds)` if `typeof m.clobTokenIds === 'string'`. Same for `outcomePrices`.
- **Data API `/positions?user={address}`** — returns array. Filter to `slug.includes('btc-updown-5m')` and `size > 0`. Compute `cur_price = size > 0 ? currentValue / size : avgPrice`. Parse `startDate` / `createdAt` / `startTime` as ISO or unix-ms.

### Three WebSockets

Common reconnect logic in `util/ws-client.ts`:
```ts
async function runWithReconnect(opts: {
  url: string;
  signal: AbortSignal;
  onOpen?: (ws: WebSocket) => void | Promise<void>;
  onMessage: (raw: string | Buffer, ws: WebSocket) => void | Promise<void>;
  recvTimeoutMs?: number;
  appPing?: { intervalMs: number; payload: string };
  onError?: (e: Error) => void;
}): Promise<void>
```
Exponential backoff 3 → 60 s. On signal abort, breaks the loop and closes the socket.

### Concurrency notes

- **`asyncio.to_thread`** for sync SDK calls: not needed. `@polymarket/clob-client-v2` is natively Promise-based.
- **`asyncio.Lock` around book clears in `onMarketRotation`**: not needed. JS is single-threaded; clears happen synchronously, WS events resume on the next event-loop tick. Add a one-line comment in `onMarketRotation` noting why no lock.
- **Worker cancellation**: `AbortController` shared by all workers. Reconnect loops check `signal.aborted` between iterations.

## Strategy module

Python `strategy.py` is pure (no I/O, no state mutation, no logging). Same in TS:

```ts
// Discriminated union — replaces Python's @dataclass(frozen=True) action classes
export type Action =
  | { kind: 'BuyUp';   trigger: 'strat_a' | 'strat_b' }
  | { kind: 'BuyDown'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellUp';   reason: 'take_profit' | 'flush_loser' | 'resolution' }
  | { kind: 'SellDown'; reason: 'take_profit' | 'flush_loser' | 'resolution' };

export type StratCfg = { avgGap, targetGapA, targetGapB, bSustainSeconds,
                          takeProfit, maxEntryPrice, minTimeToClose,
                          deadZone, flushWindowS: number };

export function computeActions(state: EngineState, cfg: StratCfg, now: number): Action[];
```

Rule order is identical to Python `strategy.py` lines 86–161:
1. Strategy A UP entry
2. Strategy A DOWN entry
3. Strategy B UP entry (sustained breakout)
4. Strategy B DOWN entry (sustained breakout)
5. Take-profit UP exit
6. Take-profit DOWN exit
7. Flush-loser UP exit (`t_remaining <= flush_window_s` and underwater)
8. Flush-loser DOWN exit

Running per-side mutex: `upPending` / `downPending` flags propagate within a single tick so A-then-B on the same side doesn't double-enter.

## Configuration

`ts-server/src/config.ts` reads the **project-root `.env`** (`path.resolve(__dirname, '../../.env')` from `dist/` or equivalent in dev). Same variable names as Python:

| Var | Default |
|---|---|
| `PRIVATE_KEY` | `""` |
| `WALLET_ADDRESS` | `""` |
| `FUNDER_ADDRESS` | `WALLET_ADDRESS` |
| `SIG_TYPE` | `0` |
| `SERVER_HOST` | `127.0.0.1` |
| `SERVER_PORT` | `8000` |
| `STRAT_ENABLED` | `0` |
| `STRAT_SIZE_USD` | `5.0` |
| `STRAT_INITIAL_BALANCE` | `50.0` |
| `STRAT_LATENCY_MS` | `200` |
| `STRAT_AVG_GAP` | `5.0` |
| `STRAT_TARGET_GAP_A` | `10.0` |
| `STRAT_TARGET_GAP_B` | `50.0` |
| `STRAT_B_SUSTAIN_S` | `10.0` |
| `STRAT_TAKE_PROFIT` | `0.08` |
| `STRAT_MAX_ENTRY_PRICE` | `0.90` |
| `STRAT_MIN_TIME_TO_CLOSE_S` | `30.0` |
| `STRAT_DEAD_ZONE` | `10.0` |
| `STRAT_FLUSH_WINDOW_S` | `10.0` |

Endpoint URLs are hardcoded constants matching `config.py`.

## Testing scope

Three vitest files, focused on the highest-bug-risk pure logic:

1. **`tests/strategy.test.ts`** — every case in `tests/test_strategy.py`. Strategy is pure and is where the project earns or loses money; this is the one place we must match Python behavior exactly. Build a fixture state, call `computeActions`, assert the returned action list.

2. **`tests/paper-fill.test.ts`** — covers `applyPaperAction` + `doPaperFill`:
   - dedupe: second action on same side during latency window is dropped
   - balance gate: buy is dropped if `paperBalance < STRAT_SIZE_USD`
   - PnL math: `(bestBid * sizeShares) - STRAT_SIZE_USD` on exit
   - resolution sell at rotation has no latency
   - signal log fires before fill log

3. **`tests/orderbook-coalesce.test.ts`** — fire `markOrderBookDirty` 10× in a 100 ms window, assert exactly one `orderbook` event broadcast. Use vitest fake timers.

**Explicitly out of scope:** WS reconnect tests, REST shape parser tests, full server integration tests. Those need real-network or heavy mocking and aren't worth the cost for wire-compatible parity.

## Dev workflow

```bash
cd ts-server
npm install
npm run dev      # tsx watch src/server.ts on :8000
npm run build    # tsc → ts-server/dist/
npm start        # node dist/server.js
npm test         # vitest run
npm run test:watch
```

Frontend unchanged:
```bash
cd web && npm run dev   # Vite :5173, proxies /api and /ws to :8000
```

`npm start` serves `../web/dist/` at `/` if it exists; otherwise logs a warning (matches Python).

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| `@polymarket/clob-client-v2` API differs subtly from py_clob_client_v2 | Wrap all SDK calls in `clob.ts`; test live in dev before declaring parity. SDK source is on npm and inspectable. |
| Polymarket WS protocol detail (PING/PONG cadence, message shape) drifts | Mirror Python WS code line-for-line in the worker; the Python code has been running for weeks and is the reference. |
| Strategy behavior subtly diverges (floating-point ordering, Map iteration) | Port `test_strategy.py` cases first; any divergence shows up as a test failure before integration. JS and Python both use IEEE-754 doubles, so arithmetic results match. |
| Frontend coupling to a wire-shape quirk we miss | Diff `engine.snapshot()` output JSON-for-JSON between Python and TS during dev (run both on different ports, compare). |
| `STRAT_SIZE_USD * sizeShares` rounding (Python `float` vs JS `number`) | Both are IEEE-754. No mitigation needed; the test suite catches any divergence. |

## Open questions

None. All design choices confirmed during brainstorming.

## Out of scope (deferred)

- Removing the Python code. Stays in place until live parity is verified; can be a follow-up.
- Porting the remaining 9 pytest files (`test_engine_*.py`, `test_market_rotation.py`, `test_models.py`, `test_server.py`). Wire-compatible parity selected over full test parity.
- Docker / deployment changes. Anything that ran `python server.py` now runs `npm start` from `ts-server/`, but updating Procfile / Dockerfile / systemd unit is out of scope here.
- New monitoring/observability (Prometheus, structured logs to a sink, etc.).
