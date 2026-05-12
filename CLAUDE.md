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

The system is a single-process Python service that streams Polymarket BTC up/down 5-minute binary markets and exposes a manual-trade UI. There is currently **no auto-trade strategy attached** — `/api/auto/*` endpoints exist as flag-flippers (the frontend's auto-on toggle round-trips state but no strategy reads `auto.enabled`). A new strategy will be wired in a future change.

The service is split into two layers, each independently usable:

1. **`engine.py` — `BotEngine` (headless core).** Owns all live state in a single `EngineState` dataclass (price feeds, order books, market window, positions, balance, manual-trade state). Runs eight long-lived asyncio workers spawned in `BotEngine.start()`:
   - `_worker_pyth` — Pyth Hermes SSE stream → `_on_pyth_tick` → broadcasts `btc_tick` and trims `spot_history` to 310 seconds.
   - `_worker_market_loop` — every 30 s, derives the current market slug from `_btc_slug()` (5-minute-boundary timestamp), fetches it via `api.fetch_market`. On rotation, `_on_market_rotation` clears order books, target price, and per-window manual holdings — but **deliberately does NOT clear `spot_history`** (chart line continuity across windows).
   - `_worker_poly_price_to_beat` — polls `polymarket.com/api/crypto/crypto-price` until the window's `openPrice` is set as `target_price`.
   - `_worker_chainlink_live` — separate Polymarket live-data WS for the Chainlink BTC/USD oracle price (used as a sanity-check display).
   - `_worker_poly_ws` — Polymarket CLOB market WS for `up_token`/`down_token`. Handles `book`, `price_change`, and `last_trade_price` events; level-2 book lives in `up_bids/up_asks/down_bids/down_asks` dicts. Reconnects on token rotation or error.
   - `_worker_clob_init` — instantiates `py_clob_client.ClobClient` from `PRIVATE_KEY` + `SIG_TYPE` (+ `FUNDER_ADDR` for proxy types). If `CLOB_OK` is false (lib missing) or no key is set, the engine runs **read-only** — manual trades raise / no-op.
   - `_worker_positions_loop` — refreshes positions (Data API `data-api.polymarket.com/positions`), open orders (`py_clob_client_v2.get_open_orders`), USDC balance (`py_clob_client_v2.get_balance_allowance(COLLATERAL)`), and broadcasts each. All on-chain reads go through the SDK; there is no Polygon RPC fallback.
   - `_worker_preflight` — once `_worker_clob_init` has authenticated, runs `get_ok` + `get_server_time` to confirm CLOB transport, then `get_balance_allowance(COLLATERAL)` to verify USDC balance and allowance. After the first market arrives, it also checks `get_balance_allowance(CONDITIONAL, token_id=up_token)` to confirm the ERC-1155 sell approval. A zero allowance on either is a soft warn telling the user to approve the CTF Exchange before trading.

   Manual trade rails (`_place_buy`, `_place_sell`, `_submit_order`, `_simulate_paper_fill`, helpers, and `toggle_auto` / `set_auto_config` / `_broadcast_auto_state` flag flippers) are methods on `BotEngine` itself.

   Pub/sub: `BotEngine.subscribe()` returns an `asyncio.Queue` (drops oldest on overflow). `broadcast()` fans an event dict (`{type, ts, data}`) to every queue. `snapshot()` builds a one-shot frame `{state, logs}` for new clients. Order-book updates are **coalesced** through `_mark_ob_dirty` → `_ob_flusher` (single 100 ms `orderbook` event per burst). Logs go through `BotEngine.log(source, msg, level)` which prints, appends to a 500-entry deque, and broadcasts a `log` event; trade actions also call `log_trade` to append to `logs/YYYY-MM-DD.log`.

2. **`server.py` — FastAPI lifespan wrapper.** Constructs one module-level `engine = BotEngine()`, starts it in the lifespan context, mounts:
   - `GET /api/health`, `GET /api/state` (full snapshot, same shape as the WS `snapshot` event).
   - `POST /api/auto/toggle`, `POST /api/auto/config` — flag-flippers (set `auto.enabled` / `auto.size` / `auto.order_type` and broadcast `auto_state`). No strategy reads these flags.
   - `POST /api/manual/buy`, `POST /api/manual/sell` — validate direction, that a market exists, and that there's bid/ask liquidity, and call into `engine._place_buy` / `_place_sell`. They return 503 if the CLOB never authenticated, 409 if `auto.busy`.
   - `WS /ws` — sends the snapshot first, then forwards events from the per-connection queue. A `shutdown` event tells clients to disconnect when the engine stops.
   - Static `web/dist/` mounted at `/` only if the directory exists.

Helper modules: `api.py` is HTTP-only for the two Polymarket surfaces with no Python SDK — `fetch_market(slug)` hits Gamma's `/markets/slug/{slug}` (the SDK only knows `get_market(condition_id)`) and `fetch_positions(address)` hits the Data API (no SDK method for per-user positions). Every other Polymarket operation goes through `py_clob_client_v2`. `models.py` holds `BtcMarket`, `Position`, `OpenOrder`, the slug helper `_btc_slug` (5-minute floor), and formatting utilities. `config.py` reads `.env` and exposes endpoint URLs plus optional `py_clob_client` re-exports (`CLOB_OK` is the shim for missing dependency; do **not** try-import `py_clob_client` again elsewhere — go through `config`).

## Frontend architecture

`web/` is a single-page React + Vite + TypeScript app with Zustand state (`web/src/store.ts`) and `lightweight-charts` for the price chart. The store opens `/ws`, applies the `snapshot` to its full state, then patches itself per typed event; on disconnect it tears down via a module-scope `stopWs` cleanup handle. Camel-cased store types intentionally mirror the snake-cased Python wire types in `web/src/types.ts` — keep both in sync when changing event payloads. Component tests live next to source (`format.test.ts`, `store.test.ts`) and run under `vitest` in a `node` environment.

## Conventions worth knowing

- **Polymarket Gamma API quirk**: `clobTokenIds` and `outcomePrices` come back as JSON-encoded strings inside the JSON response; `api.fetch_market` parses them with `json.loads(...)` if they're strings. Don't assume native arrays.
- **Outcome token decimals**: CLOB conditional balances and USDC balance are 10⁶ raw units (`OUTCOME_TOKEN_DECIMALS = 6` in `config.py`). Both come from `py_clob_client_v2.get_balance_allowance` — the SDK already knows the funder/proxy address from `signature_type`, so the returned balance reflects the wallet that actually holds the USDC (important for proxy/safe setups where the EOA holds $0).
- **Order submission**: `_submit_order` uses `create_and_post_market_order` (FOK) / `create_and_post_order` (GTC) — the SDK bundles create+sign+post atomically and handles version-update retries internally. For FOK orders the engine computes a slippage cap from the WS top-of-book (3¢ wider, clamped to `[0.01, 0.99]`) and passes it as `MarketOrderArgs.price`, skipping the SDK's internal `calculate_market_price` round-trip.
- **Spot history retention**: 310 seconds (one full window + 10 s) trimmed in `_on_pyth_tick`. Mirrored on the frontend (`HISTORY_RETENTION_SECONDS = 310`).
- **Logging**: legacy call sites pass Rich-markup strings; `BotEngine.log_markup` and `_infer_level_and_source` strip tags and infer `(source, level)` from the markup before broadcasting plain text. New code should call `self.log(source, msg, level)` directly with no markup.
- **Read-only mode**: any change that touches `_clob` must tolerate `self._clob is None` (no key, lib missing, or auth failed). Manual REST handlers gate this with `_require_clob()`. The `/api/auto/*` endpoints are inert flag-flippers — they update `auto.enabled` / `auto.size` / `auto.order_type` and broadcast `auto_state`, but no strategy is currently attached, so toggling auto-on has no trading effect.
