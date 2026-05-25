# BTC 5M Monitor

Real-time Polymarket BTC 5-minute up/down monitor. A single-process Python service that streams price feeds, market windows, and order books, exposes a typed WebSocket event stream, and serves a React web UI. Read-only: there is no trading.

> **TypeScript backend available.** A wire-compatible Node port lives in [`ts-server/`](./ts-server/) and can run instead of `python server.py` against the same frontend and `.env`. See [`ts-server/README.md`](./ts-server/README.md). The Python implementation in this repo root is the reference.

## Production setup

```bash
pip install -r requirements.txt
cp .env.example .env  # PRIVATE_KEY is optional — only needed for authenticated reads
cd web && npm install && npm run build && cd ..
python server.py
```

Then open <http://127.0.0.1:8000>.

## Development setup (hot-reload UI)

In one terminal: `python server.py`
In another:      `cd web && npm run dev`

Then open <http://127.0.0.1:5173>. Vite proxies `/api` and `/ws` to the FastAPI backend on port 8000.

## Architecture

Two layers, each independently usable:

- [engine.py](engine.py) — `BotEngine`, the headless monitor core. Owns the full live state (`EngineState`) and runs eight long-lived asyncio workers: Pyth Hermes (SSE) / Pyth Pro Lazer (WS), Polymarket CLOB market WS, Chainlink WS, market-rotation poll, price-to-beat poll, CLOB auth, positions/orders/balance refresh, preflight.
- [server.py](server.py) — FastAPI lifespan wrapper. Constructs one module-level `BotEngine`, mounts `/ws` and `/api/*`, and serves the built frontend at `/` when `web/dist/` exists.
- [api.py](api.py), [models.py](models.py), [config.py](config.py) — framework-agnostic helpers (HTTP fetchers for Gamma + Data API, dataclasses + slug helper, env loading + optional `py_clob_client` shim).
- [web/](web/) — React + Vite + TypeScript single-page app. Zustand store at [web/src/store.ts](web/src/store.ts), wire types at [web/src/types.ts](web/src/types.ts), `lightweight-charts` for the price chart.

## REST surface (under `/api/`)

| Endpoint      | Method | Body | Effect                                          |
|---------------|--------|------|-------------------------------------------------|
| `/api/health` | GET    | —    | Liveness + uptime                               |
| `/api/state`  | GET    | —    | Full snapshot (same shape as the WS `snapshot`) |

There are no trade-related endpoints.

## WebSocket events (at `/ws`)

On connect the server sends a `snapshot` event with `{state, logs}`. After that, typed events stream as state changes:

`btc_tick`, `target`, `connection`, `market`, `orderbook`, `chainlink`, `balance`, `positions`, `orders`, `log`, `shutdown`.

Order-book updates are coalesced: bursts of CLOB `book` / `price_change` / `last_trade_price` messages are flushed as a single `orderbook` event every ~100 ms. Spot history is trimmed to 310 seconds (one full window + 10 s).

## Configuration

All env vars live in `.env`. Defaults shown.

### Wallet / signing (optional)

| Var               | Default            | Purpose                                          |
|-------------------|--------------------|--------------------------------------------------|
| `PRIVATE_KEY`     | —                  | EOA private key for authenticating CLOB reads    |
| `WALLET_ADDRESS`  | —                  | EOA address                                      |
| `FUNDER_ADDRESS`  | `WALLET_ADDRESS`   | Polymarket proxy/funder                          |
| `SIG_TYPE`        | `0`                | 0 = EOA, 1 = Email proxy, 2 = Browser proxy      |

Leave `PRIVATE_KEY` blank to run with public feeds only — the chart, market panel, and order book still work, but `balance`, `positions`, and `open_orders` will stay empty.

### Server

| Var           | Default     | Purpose       |
|---------------|-------------|---------------|
| `SERVER_HOST` | `127.0.0.1` | Bind address  |
| `SERVER_PORT` | `8000`      | Bind port     |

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
