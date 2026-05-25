# btc-5m TypeScript backend

TypeScript port of the Python backend in the repo root. Same wire format as
the Python server — the existing `web/` frontend connects unchanged.

## Run

```bash
cd ts-server
npm install
npm run dev      # tsx watch src/server.ts on :8000
npm run build    # tsc → dist/
npm start        # node dist/server.js
npm test         # vitest run
```

Reads `.env` from the project root (one level up). Same variable names as the
Python build — see [.env.example](../.env.example).

## Layout

- `src/server.ts` — Fastify app (`/api/health`, `/api/state`, `/ws`).
- `src/engine.ts` — `BotEngine` class. Owns `EngineState`, pub/sub, log buffer.
- `src/strategy.ts` — pure `computeActions(state, cfg, now)`.
- `src/api.ts` — REST clients (Gamma + Data API).
- `src/clob.ts` — `@polymarket/clob-client-v2` wrapper.
- `src/wire.ts` — snake_case wire-shape types + camelCase → snake_case serializers.
- `src/workers/` — eight background workers (binance, poly-ws, chainlink,
  market-loop, clob-init, positions-loop, preflight, strategy).
- `src/util/` — `pubsub.ts` (bounded queue), `ws-client.ts` (reconnect loop),
  `deferred.ts` (Promise helper).
- `tests/` — vitest. Pure-logic coverage only (strategy, paper-fill,
  orderbook-coalesce, pubsub, models).
