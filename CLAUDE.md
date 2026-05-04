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

The system is a single-process Python service that streams Polymarket BTC up/down 5-minute binary markets and (optionally) auto-trades them. It is split into three layers, each independently usable:

1. **`engine.py` — `BotEngine` (headless core).** Owns all live state in a single `EngineState` dataclass (price feeds, order books, market window, positions, balance, auto-trade state). Runs 9 long-lived asyncio workers spawned in `BotEngine.start()`:
   - `_worker_pyth` — Pyth Hermes SSE stream → `_on_pyth_tick` → fans out `btc_tick` and computes 2-second momentum, then calls `_on_price_tick` (the strategy hook).
   - `_worker_market_loop` — every 30 s, derives the current market slug from `_btc_slug()` (5-minute-boundary timestamp), fetches it via `api.fetch_market`. On rotation, `_on_market_rotation` clears order books, target price, and auto-holdings — but **deliberately does NOT clear `spot_history`** (chart line continuity across windows).
   - `_worker_poly_price_to_beat` — polls `polymarket.com/api/crypto/crypto-price` until the window's `openPrice` is set as `target_price`. Strategy treats Δ = `btc_price − target_price`.
   - `_worker_chainlink_live` — separate Polymarket live-data WS for the Chainlink BTC/USD oracle price (used as a sanity-check display).
   - `_worker_poly_ws` — Polymarket CLOB market WS for `up_token`/`down_token`. Handles `book`, `price_change`, and `last_trade_price` events; level-2 book lives in `up_bids/up_asks/down_bids/down_asks` dicts. Reconnects on token rotation or error.
   - `_worker_clob_init` — instantiates `py_clob_client.ClobClient` from `PRIVATE_KEY` + `SIG_TYPE` (+ `FUNDER_ADDR` for proxy types). If `CLOB_OK` is false (lib missing) or no key is set, the engine runs **read-only** — manual/auto trades raise / no-op.
   - `_worker_positions_loop` — refreshes positions (gamma `data-api` with bullpen CLI fallback), open orders, USDC balance (direct Polygon RPC `eth_call` against USDC contract), and broadcasts each.
   - `_worker_preflight` — shells out to the `bullpen polymarket preflight` and `bullpen polymarket approve --check` CLIs once at startup. Missing CLI is a soft warn; a failed approve check warns the user to run `bullpen polymarket approve --yes` before trading.
   - `_worker_auto_tick` — 1 s safety guard that disables auto-trade if balance drops below $1 or the CLOB isn't ready.

   Pub/sub: `BotEngine.subscribe()` returns an `asyncio.Queue` (drops oldest on overflow). `broadcast()` fans an event dict (`{type, ts, data}`) to every queue. `snapshot()` builds a one-shot frame `{state, logs}` for new clients. Order-book updates are **coalesced** through `_mark_ob_dirty` → `_ob_flusher` (single 100 ms `orderbook` event per burst). Logs go through `BotEngine.log(source, msg, level)` which prints, appends to a 500-entry deque, and broadcasts a `log` event; trade actions also call `log_trade` to append to `logs/YYYY-MM-DD.log`.

2. **`strategy.py` — `StrategyMixin`.** Mixed into `BotEngine` (so the engine **is-a** strategy, not has-a). Strategy code reaches into `self.state`, `self.log`, `self._emit_trade`, `self.broadcast`, and `self._submit_order` (which runs the synchronous `py_clob_client` call inside `asyncio.to_thread`). The mixin owns three entry points: `toggle_auto`, `set_auto_config`, and the per-tick `_on_price_tick` → `_check_main_signal` pipeline. `signal_pending` and `busy` flags serialize the asynchronous trade decisions so multiple Pyth ticks can't race. Order placement helpers `_place_buy`/`_place_sell` update `auto.holding_up`/`auto.holding_down` on success.

   Strategy logic (in priority order, all gated by `T = m.end_ts − now`):
   - **Exits** (only when `T > STRAT_IDLE_BELOW_SECS`): momentum reversal OR profit target on each holding.
   - **Δ entry** (any T ≤ 300 s, capped at `auto.buy_count < 3`): if `|btc_price − target| > STRAT_DELTA_THRESHOLD` and the side has no holding and there's ask liquidity, buy that side.
   - **Last-window rule** (`T ≤ STRAT_LAST_WINDOW_SECS`): buy the in-the-money side iff its ask exceeds `STRAT_LAST_WINDOW_PRICE`.
   - **Idle zone** (`STRAT_LAST_WINDOW_SECS < T < STRAT_IDLE_BELOW_SECS`): no entries.
   - **Momentum entry** (`T ≥ STRAT_IDLE_BELOW_SECS`): combined direction (`btc_price` vs `target`) and 2-second momentum (`change_2s` vs `STRAT_MOMENTUM_THRESHOLD`), with `up_ask`/`dn_ask ≤ STRAT_PRICE_CAP`.

3. **`server.py` — FastAPI lifespan wrapper.** Constructs one module-level `engine = BotEngine()`, starts it in the lifespan context, mounts:
   - `GET /api/health`, `GET /api/state` (full snapshot, same shape as the WS `snapshot` event).
   - `POST /api/auto/toggle`, `POST /api/auto/config`, `POST /api/manual/buy`, `POST /api/manual/sell` — manual endpoints validate direction, that a market exists, and that there's bid/ask liquidity, and call into the strategy's `_place_buy`/`_place_sell`. They return 503 if the CLOB never authenticated, 409 if `auto.busy`.
   - `WS /ws` — sends the snapshot first, then forwards events from the per-connection queue. A `shutdown` event tells clients to disconnect when the engine stops.
   - Static `web/dist/` mounted at `/` only if the directory exists.

Helper modules: `api.py` is HTTP-only (markets and positions, with a `bullpen polymarket positions --output json` subprocess fallback). `models.py` holds `BtcMarket`, `Position`, `OpenOrder`, the slug helper `_btc_slug` (5-minute floor), and formatting utilities. `config.py` reads `.env` and exposes endpoint URLs plus optional `py_clob_client` re-exports (`CLOB_OK` is the shim for missing dependency; do **not** try-import `py_clob_client` again elsewhere — go through `config`).

## Frontend architecture

`web/` is a single-page React + Vite + TypeScript app with Zustand state (`web/src/store.ts`) and `lightweight-charts` for the price chart. The store opens `/ws`, applies the `snapshot` to its full state, then patches itself per typed event; on disconnect it tears down via a module-scope `stopWs` cleanup handle. Camel-cased store types intentionally mirror the snake-cased Python wire types in `web/src/types.ts` — keep both in sync when changing event payloads. Component tests live next to source (`format.test.ts`, `store.test.ts`) and run under `vitest` in a `node` environment.

## Conventions worth knowing

- **Polymarket Gamma API quirk**: `clobTokenIds` and `outcomePrices` come back as JSON-encoded strings inside the JSON response; `api.fetch_market` parses them with `json.loads(...)` if they're strings. Don't assume native arrays.
- **Outcome token decimals**: CLOB conditional balances are 10⁶ raw units (`OUTCOME_TOKEN_DECIMALS = 6` in `config.py`). USDC balance is read directly from the Polygon USDC contract (`0x2791Bca1...`) via `eth_call` against a list of public RPCs in `POLYGON_RPCS` — first one to respond wins.
- **Spot history retention**: 310 seconds (one full window + 10 s) trimmed in `_on_pyth_tick`. Mirrored on the frontend (`HISTORY_RETENTION_SECONDS = 310`).
- **Logging**: legacy call sites pass Rich-markup strings; `BotEngine.log_markup` and `_infer_level_and_source` strip tags and infer `(source, level)` from the markup before broadcasting plain text. New code should call `self.log(source, msg, level)` directly with no markup.
- **Read-only mode**: any change that touches `_clob` must tolerate `self._clob is None` (no key, lib missing, or auth failed). Manual REST handlers gate this with `_require_clob()`; the strategy gates it inside `_check_main_signal`.
