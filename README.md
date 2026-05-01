# BTC 5M Bot

Real-time Polymarket BTC 5-minute trading bot. Headless service with a built-in
React web UI.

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

- `engine.py` — `BotEngine` class. Owns all live state (`EngineState`) and runs
  Pyth, Polymarket WS, Chainlink, market-poll, CLOB, positions, preflight, and
  auto-trade workers as asyncio tasks.
- `server.py` — FastAPI app. Mounts `/ws` (typed event stream) and `/api/*` (REST
  control). Serves `web/dist/` at `/` when built.
- `strategy.py` — auto-trade strategy. Composed into `BotEngine`. No transport.
- `web/` — React + Vite + TypeScript single-page app. Source under `web/src/`,
  build output goes to `web/dist/`.
- `api.py`, `models.py`, `config.py` — framework-agnostic helpers.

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
for full event payload shapes and
[docs/superpowers/specs/2026-05-02-web-ui-design.md](docs/superpowers/specs/2026-05-02-web-ui-design.md)
for how the frontend consumes them.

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
