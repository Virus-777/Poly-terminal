# BTC 5M Bot

Real-time Polymarket BTC 5-minute up/down trading bot. A single-process Python
service that streams price feeds and order books, exposes a typed WebSocket
event stream, and serves a React web UI. Includes a built-in **momentum signal**
that auto-buys on a sharp BTC move past the window's open price.

## Production setup

```bash
pip install -r requirements.txt
cp .env.example .env  # fill in PRIVATE_KEY, WALLET_ADDRESS, FUNDER_ADDRESS, SIG_TYPE
cd web && npm install && npm run build && cd ..
python server.py
```

Then open <http://127.0.0.1:8000>.

## Development setup (hot-reload UI)

In one terminal: `python server.py`
In another:      `cd web && npm run dev`

Then open <http://127.0.0.1:5173>. Vite proxies `/api` and `/ws` to the FastAPI
backend on port 8000.

## Architecture

Two layers, each independently usable:

- [engine.py](engine.py) — `BotEngine`, the headless trading core. Owns the
  full live state (`EngineState`) and runs all long-lived asyncio workers
  (Pyth Hermes / Pyth Pro Lazer, Polymarket CLOB market WS, Chainlink WS,
  market-rotation poll, price-to-beat poll, CLOB auth, positions/orders/balance
  refresh, preflight). Manual-trade rails (`_place_buy`, `_place_sell`,
  `_submit_order`, paper-mode book-walking simulator) live here too. The
  **momentum auto-trade signal** is driven directly from `_on_pyth_tick`.
- [server.py](server.py) — FastAPI lifespan wrapper. Constructs one
  module-level `BotEngine`, mounts `/ws` and `/api/*`, and serves the built
  frontend at `/` when `web/dist/` exists.
- [api.py](api.py), [models.py](models.py), [config.py](config.py) —
  framework-agnostic helpers (HTTP fetchers, dataclasses + slug helper, env
  loading + optional `py_clob_client` shim).
- [web/](web/) — React + Vite + TypeScript single-page app. Zustand store at
  [web/src/store.ts](web/src/store.ts), wire types at
  [web/src/types.ts](web/src/types.ts), `lightweight-charts` for the price
  chart. Source under `web/src/`, build output goes to `web/dist/`.

## REST surface (under `/api/`)

| Endpoint           | Method | Body                                                                          | Effect                                              |
|--------------------|--------|-------------------------------------------------------------------------------|-----------------------------------------------------|
| `/api/health`      | GET    | —                                                                             | Liveness + uptime                                   |
| `/api/state`       | GET    | —                                                                             | Full snapshot (same shape as the WS `snapshot`)     |
| `/api/auto/toggle` | POST   | `{}` or `{"enabled": bool}`                                                   | Flip `auto.enabled` and broadcast `auto_state`      |
| `/api/auto/config` | POST   | `{"size": float, "order_type": "FAK"\|"GTC"}`                                | Update the auto-trade size / order type             |
| `/api/manual/buy`  | POST   | `{"direction": "UP"\|"DOWN", "size_usd": float, "order_type": "FAK"\|"GTC"}` | Place a manual buy at best ask (409 if `auto.busy`) |
| `/api/manual/sell` | POST   | `{"direction": "UP"\|"DOWN", "shares": float,   "order_type": "FAK"\|"GTC"}` | Place a manual sell at best bid (409 if `auto.busy`)|

Manual endpoints return 503 if the CLOB never authenticated (no `PRIVATE_KEY`,
`py_clob_client` missing, or auth failed) and `STRAT_PAPER_MODE` is off.

## WebSocket events (at `/ws`)

On connect the server sends a `snapshot` event with `{state, logs}`. After that,
typed events stream as state changes:

`btc_tick`, `chart_history`, `target`, `connection`, `market`, `orderbook`,
`chainlink`, `balance`, `positions`, `orders`, `auto_state`, `log`, `trade`,
`shutdown`.

Order-book updates are coalesced: bursts of CLOB `book` / `price_change` /
`last_trade_price` messages are flushed as a single `orderbook` event every
~100 ms. Spot history is trimmed to 310 seconds (one full window + 10 s).

See [docs/superpowers/specs/2026-05-02-backend-extraction-design.md](docs/superpowers/specs/2026-05-02-backend-extraction-design.md)
for full event payload shapes and
[docs/superpowers/specs/2026-05-02-web-ui-design.md](docs/superpowers/specs/2026-05-02-web-ui-design.md)
for how the frontend consumes them.

## Auto-trade: momentum signal

The engine fires a buy signal when BTC suddenly accelerates past the window's
**price-to-beat** (the open price at the start of the 5-minute window). The
logic lives inline in `_on_pyth_tick` in [engine.py](engine.py) and is fully
described in the section below ("Momentum signal — line-by-line"). At a glance:

- **Trigger:** current price is at least `MOMENT_THRESHOLD_USD` above (or below)
  the rolling 10-tick BTC average **and** is on the matching side of the
  window's `target_price`.
- **Range gate:** the side's top ask must satisfy
  `MOMENT_MIN_SHARE_PRICE ≤ ask < MOMENT_MAX_SHARE_PRICE` — block both
  lottery-ticket entries and no-upside entries.
- **Cooldown:** per-side cooldown of `MOMENT_COOLDOWN_SEC`.
- **Take-profit:** sell when the held side's top bid rises
  `MOMENT_TP_PER_SHARE` above entry.
- **Single-position rule:** never queue a new buy while either UP or DOWN is
  held.
- **`auto.busy` lock:** claimed synchronously before each `ensure_future` so
  back-to-back ticks at 50 ms cadence cannot pile up duplicate orders.

Toggle the signal on/off with the auto-trade switch in the UI (or
`POST /api/auto/toggle`). When `auto.enabled` is false, `_on_pyth_tick` only
broadcasts price ticks — no orders.

## Configuration

All env vars live in `.env`. Defaults shown.

### Wallet / signing

| Var               | Default            | Purpose                                          |
|-------------------|--------------------|--------------------------------------------------|
| `PRIVATE_KEY`     | —                  | EOA private key for signing orders               |
| `WALLET_ADDRESS`  | —                  | EOA address                                      |
| `FUNDER_ADDRESS`  | `WALLET_ADDRESS`   | Polymarket proxy/funder                          |
| `SIG_TYPE`        | `0`                | 0 = EOA, 1 = Email proxy, 2 = Browser proxy      |

Leave `PRIVATE_KEY` blank to run in **read-only mode** (price feed + order book
only; `/api/manual/*` returns 503).

### Server

| Var           | Default     | Purpose       |
|---------------|-------------|---------------|
| `SERVER_HOST` | `127.0.0.1` | Bind address  |
| `SERVER_PORT` | `8000`      | Bind port     |

### Manual-trade defaults

| Var         | Default | Purpose                                      |
|-------------|---------|----------------------------------------------|
| `AUTO_SIZE` | `5.0`   | Default size in USDC for the manual buy box  |

### Momentum signal

| Var                      | Default | Purpose                                                                                          |
|--------------------------|---------|--------------------------------------------------------------------------------------------------|
| `MOMENT_THRESHOLD_USD`   | `5.0`   | USD distance from the rolling 10-tick average required to fire a BUY UP/DOWN MOMENT              |
| `MOMENT_COOLDOWN_SEC`    | `5.0`   | Per-side cooldown after each fired signal                                                        |
| `MOMENT_MIN_SHARE_PRICE` | `0.30`  | Lottery-ticket floor — suppress when the top ask is below this                                   |
| `MOMENT_MAX_SHARE_PRICE` | `0.95`  | No-upside ceiling — suppress when the top ask is at or above this                                |
| `MOMENT_TP_PER_SHARE`    | `0.08`  | Take-profit per share (sell when top bid ≥ entry + this)                                         |

### Paper mode

| Var                        | Default | Purpose                                                                       |
|----------------------------|---------|-------------------------------------------------------------------------------|
| `STRAT_PAPER_MODE`         | `0`     | `1` = simulate fills locally (no CLOB calls; manual endpoints stop requiring auth) |
| `STRAT_PAPER_REJECT_PROB`  | `0.01`  | Random FOK reject probability per submit (latency-style failures)             |
| `STRAT_PAPER_BALANCE_INIT` | `50.0`  | Starting paper-mode balance shown in the snapshot                             |

### Pyth Pro (Lazer) low-latency feed

| Var                  | Default                | Purpose                                                                                  |
|----------------------|------------------------|------------------------------------------------------------------------------------------|
| `PYTH_PRO_ENABLED`   | `0`                    | `1` swaps the Hermes SSE worker for the Pyth Lazer WebSocket (~50 ms vs ~400 ms ticks)   |
| `PYTH_PRO_API_KEY`   | —                      | Bearer token from <https://pythdata.app>. If missing while `PYTH_PRO_ENABLED=1`, falls back to Hermes with a warning. |
| `PYTH_PRO_CHANNEL`   | `fixed_rate@50ms`      | One of `real_time`, `fixed_rate@1ms`, `fixed_rate@50ms`, `fixed_rate@200ms`, `fixed_rate@1000ms` |

## Testing

Backend (Python 3.13):

```bash
pytest                                              # all backend tests
pytest tests/test_engine_state.py                   # one file
pytest tests/test_market_rotation.py::test_market_rotation_clears_state
```

Frontend (Vitest, in `web/`):

```bash
cd web
npm test
npm run test:watch
```

## Approving the exchange

Before trading for the first time, you must approve the Polymarket exchange
contracts. `py-clob-client` does this automatically on first `create_order()`.
Alternatively, run the bullpen helper:

```bash
bullpen polymarket approve --yes
```

The `_worker_preflight` worker shells out to `bullpen polymarket preflight` and
`bullpen polymarket approve --check` once at startup; a failed approve check
prints a warning telling you to run the line above before trading.

Useful Polygon contract addresses (mainnet):

- USDC:               `0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174`
- Exchange:           `0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E`
- Neg-risk exchange:  `0xC5d563A36AE78145C45a50134d48A1215220f80a`
