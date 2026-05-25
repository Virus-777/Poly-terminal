# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Common commands

Backend (Python 3.13):

```bash
pip install -r requirements.txt
python server.py                          # runs FastAPI + BotEngine on 127.0.0.1:8000
pytest                                    # run all backend tests
pytest tests/test_engine_state.py         # run one file
pytest tests/test_market_rotation.py::test_market_rotation_clears_state  # run one test
```

Backend tests use `pytest-asyncio` (`@pytest.mark.asyncio`) — `tests/conftest.py` only sets the `anyio_backend` fixture, no project-wide autouse setup.

Frontend (Node, in `web/`):

```bash
cd web
npm install
npm run dev      # Vite on :5173, proxies /api and /ws to :8000
npm run build    # tsc -b && vite build → web/dist (served by FastAPI at /)
npm test         # vitest run
npm run test:watch
```

Production layout: `python server.py` serves `web/dist/` at `/` only if it exists — otherwise the server logs a warning and the UI is unavailable. Build the frontend before deploying.

## Big-picture architecture

The system is a single-process Python service that streams Polymarket BTC up/down 5-minute binary markets to a read-only web UI. There is no trading: every code path that placed or cancelled orders has been removed. The CLOB SDK is still authenticated so positions, open orders, and USDC balance can be displayed.

The service is split into two layers, each independently usable:

1. **`engine.py` — `BotEngine` (headless core).** Owns all live state in a single `EngineState` dataclass (price feeds, order books, market window, positions, open orders, balance, strategy paper state). Runs eight long-lived asyncio workers spawned in `BotEngine.start()`:
   - `_worker_binance` — Binance BTC/USDT `@trade` WebSocket (`wss://stream.binance.com:9443/ws/btcusdt@trade`) → `_on_spot_tick` → broadcasts `btc_tick` and trims `spot_history` to 310 seconds. Single-stream endpoint, no subscribe message needed; exponential backoff 3→60s on disconnect; raises after 30 s of silence to force a reconnect.
   - `_worker_market_loop` — every 30 s, derives the current market slug from `_btc_slug()` (5-minute-boundary timestamp), fetches it via `api.fetch_market`. On rotation, `_on_market_rotation` flushes any held paper position at the current best bid (held-to-resolution simulation), clears order books and target price, resets band timers, sets `target_ts` to the new window's start, and pre-warms the SDK's per-token caches — but **deliberately does NOT clear `spot_history`** (chart line continuity across windows, plus we look up the Binance tick closest to `target_ts` to set `target_price`).
   - `_worker_chainlink_live` — separate Polymarket live-data WS for the Chainlink BTC/USD oracle price. **This is the source Polymarket actually resolves on** (per the market description). Stored as `state.chainlink_price`; useful as a sanity check vs the Binance-derived `target_price`.
   - `_worker_poly_ws` — Polymarket CLOB market WS for `up_token`/`down_token`. Handles `book`, `price_change`, and `last_trade_price` events; level-2 book lives in `up_bids/up_asks/down_bids/down_asks` dicts. Reconnects on token rotation or error.
   - `_worker_clob_init` — instantiates `py_clob_client.ClobClient` from `PRIVATE_KEY` + `SIG_TYPE` (+ `FUNDER_ADDR` for proxy types). If `CLOB_OK` is false (lib missing) or no key is set, the engine runs without authenticated reads — balance/positions/open-orders broadcasts simply stay empty.
   - `_worker_positions_loop` — refreshes USDC balance (`py_clob_client_v2.get_balance_allowance(COLLATERAL)`) every 2 s; refreshes positions (Data API `data-api.polymarket.com/positions`) and open orders (`py_clob_client_v2.get_open_orders`) every 10 s. Broadcasts each.
   - `_worker_preflight` — once `_worker_clob_init` has authenticated, runs `get_ok` + `get_server_time` to confirm CLOB transport is alive. Logs `CLOB reachable ✓` or `CLOB unreachable: …` and exits.
   - `_worker_strategy` — only spawned when `STRAT_ENABLED=1`. Waits on `_tick_event` (set by every `_on_spot_tick`), then calls `strategy.compute_actions(state, STRAT_CFG, now)` and dispatches each returned `Action` through `_apply_paper_action`. Strategy logic lives in `strategy.py` as a pure function; the engine never imports anything I/O-heavy into the signal path. Paper-mode fills only — there's no `create_order` call anywhere in this build.

   Pub/sub: `BotEngine.subscribe()` returns an `asyncio.Queue` (drops oldest on overflow). `broadcast()` fans an event dict (`{type, ts, data}`) to every queue. `snapshot()` builds a one-shot frame `{state, logs}` for new clients (strategy paper state is stripped — see Conventions). Order-book updates are **coalesced** through `_mark_ob_dirty` → `_ob_flusher` (single 100 ms `orderbook` event per burst). Logs go through `BotEngine.log(source, msg, level)` which prints, appends to a 500-entry deque, and broadcasts a `log` event.

2. **`server.py` — FastAPI lifespan wrapper.** Constructs one module-level `engine = BotEngine()`, starts it in the lifespan context, mounts:
   - `GET /api/health`, `GET /api/state` (full snapshot, same shape as the WS `snapshot` event).
   - `WS /ws` — sends the snapshot first, then forwards events from the per-connection queue. A `shutdown` event tells clients to disconnect when the engine stops.
   - Static `web/dist/` mounted at `/` only if the directory exists.

   There are no trade-related endpoints. Anything that used to live under `/api/auto/*` or `/api/manual/*` has been removed.

Helper modules: `api.py` is HTTP-only for the two Polymarket surfaces with no Python SDK — `fetch_market(slug)` hits Gamma's `/markets/slug/{slug}` (the SDK only knows `get_market(condition_id)`) and `fetch_positions(address)` hits the Data API (no SDK method for per-user positions). Every other Polymarket read goes through `py_clob_client_v2`. `models.py` holds `BtcMarket`, `Position`, `OpenOrder`, the slug helper `_btc_slug` (5-minute floor), and formatting utilities. `config.py` reads `.env` and exposes endpoint URLs plus optional `py_clob_client` re-exports (`CLOB_OK` is the shim for missing dependency; do **not** try-import `py_clob_client` again elsewhere — go through `config`). Only the read-only SDK types are re-exported: `ClobClient`, `AssetType`, `BalanceAllowanceParams`, `OpenOrderParams`.

## Frontend architecture

`web/` is a single-page React + Vite + TypeScript app with Zustand state (`web/src/store.ts`) and `lightweight-charts` for the price chart. The store opens `/ws`, applies the `snapshot` to its full state, then patches itself per typed event; on disconnect it tears down via a module-scope `stopWs` cleanup handle. Camel-cased store types intentionally mirror the snake-cased Python wire types in `web/src/types.ts` — keep both in sync when changing event payloads. The wire union covers only monitor events (`snapshot`, `btc_tick`, `chart_history`, `target`, `connection`, `market`, `orderbook`, `chainlink`, `balance`, `positions`, `orders`, `log`, `shutdown`). Component tests live next to source (`format.test.ts`, `store.test.ts`) and run under `vitest` in a `node` environment.

Top-level layout (`App.tsx`): a `PriceBar` header, a two-column body with the `PriceChart` on the left and a `MarketPanel` on the right, a three-column row with `PositionsTable`, `OrdersTable`, and `OrderBook`, and a full-width `LogPanel` at the bottom.

## Conventions worth knowing

- **Polymarket Gamma API quirk**: `clobTokenIds` and `outcomePrices` come back as JSON-encoded strings inside the JSON response; `api.fetch_market` parses them with `json.loads(...)` if they're strings. Don't assume native arrays.
- **Outcome token decimals**: CLOB conditional balances and USDC balance are 10⁶ raw units (`OUTCOME_TOKEN_DECIMALS = 6` in `config.py`). Both come from `py_clob_client_v2.get_balance_allowance` — the SDK already knows the funder/proxy address from `signature_type`, so the returned balance reflects the wallet that actually holds the USDC (important for proxy/safe setups where the EOA holds $0).
- **Spot history retention**: 310 seconds (one full window + 10 s) trimmed in `_on_spot_tick`. Mirrored on the frontend (`HISTORY_RETENTION_SECONDS = 310`).
- **Logging**: call `self.log(source, msg, level)` directly. No markup stripping is applied (the regex would eat bracket tags like `[strat_a]` / `[take_profit]` used by the strategy log lines). `log()` passes `flush=True` to `print()` so `python server.py > f.log` produces realtime output.
- **Strategy v4 paper mode**: when `STRAT_ENABLED=1`, the engine evaluates rules on every Binance tick and simulates fills locally against the Polymarket order book. No real CLOB orders are placed. All thresholds are env-tunable (`STRAT_AVG_GAP`, `STRAT_TARGET_GAP_A`, `STRAT_TARGET_GAP_B`, `STRAT_B_SUSTAIN_S`, `STRAT_TAKE_PROFIT`, `STRAT_FLUSH_WINDOW_S`, `STRAT_MAX_ENTRY_PRICE`, `STRAT_MIN_TIME_TO_CLOSE_S`, `STRAT_DEAD_ZONE`, `STRAT_SIZE_USD`). Strategy state (`last_10_prices`, `paper_up`, `paper_down`, `paper_realized_pnl`, `btc_above_band_since`, `btc_below_band_since`) is engine-private; the WS snapshot strips it.
- **Read-only mode**: any change that touches `_clob` must tolerate `self._clob is None` (no key, lib missing, or auth failed). When that happens the balance/positions/open-orders broadcasts stay empty and the rest of the monitor keeps working off the free public feeds.
