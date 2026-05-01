# Web UI Design

**Date:** 2026-05-02
**Sub-project:** #2 of 3 (decomposition: backend extraction → web UI → strategy redesign)
**Status:** Design

## Context

Sub-project #1 turned the Textual TUI into a headless FastAPI service. The bot now runs as `python server.py`, binds `127.0.0.1:8000`, and exposes:

- `GET /api/health`, `GET /api/state`
- `POST /api/auto/toggle`, `POST /api/auto/config`
- `POST /api/manual/buy`, `POST /api/manual/sell`
- `GET /ws` — WebSocket that sends a `snapshot` event on connect, then streams typed events: `btc_tick`, `chart_history`, `target`, `connection`, `market`, `orderbook`, `chainlink`, `balance`, `positions`, `orders`, `auto_state`, `log`, `trade`.
- `GET /` — currently serves a stub `web/index.html` saying "the web UI ships in sub-project #2."

This sub-project replaces the stub with a single-page React app that mirrors the deleted Textual TUI's full feature set and renders a chart that visually matches Polymarket's BTC 5m chart.

Sub-project #3 (strategy redesign) is independent of the web UI and follows this one in its own brainstorming session.

## Goals

- Faithfully reproduce Polymarket's BTC 5m chart aesthetic: smoothed orange area line, dashed orange target line with a floating right-edge "Target" pill, dark background, minute-tick time axis, right-aligned price y-axis (per the user-supplied screenshot).
- Mirror every user-facing element of the deleted TUI: BTC price + change, target price, balance, portfolio value, Pyth/Poly/CLOB connection dots, wall-clock time, market slug + end UTC + countdown bar/timer, UP/DOWN buy/sell prices + percentages, order book with depth bars, auto-trade form (size + order type + on/off + status line), positions table with P&L, open orders table, log panel.
- Add manual trading to the UI: "Buy UP" / "Buy DOWN" buttons, plus a "Sell now" action on each held bot position.
- Run as `python server.py` (production) — the FastAPI server serves the built bundle from `web/dist/` via the existing static mount.
- Keep developer-friendly: `npm run dev` from `web/` for hot-reloading Vite dev server proxying to the backend on 8000.

## Non-goals

- Multi-user support, accounts, login. Local-only.
- Mobile-first design. Target is a desktop browser (Chrome / Firefox / Safari) on a 1280×720+ display. Nothing should *break* on mobile but layout is not optimized for it.
- Trade history / candlestick mode / time-range pickers (the screenshot's "Past" / "1:05 PM / 1:10 PM" pills and candlestick toggle are out of scope per Q1).
- Charting libraries other than `lightweight-charts`. Decision is locked.
- Strategy parameter editing in the UI. The auto-trade form changes only `size` and `order_type`; deeper strategy params are env-var controlled.
- Persisting any UI state across reloads beyond what the backend snapshot already provides.

## Architecture

### Tech stack

- **Build:** Vite
- **Framework:** React 18, TypeScript
- **State:** Zustand (one store, slice-style selectors with `shallow`)
- **Styling:** Tailwind CSS (dark trading-dashboard theme, no shadcn/ui)
- **Chart:** `lightweight-charts` (TradingView, ~40 KB)

No router, no global CSS-in-JS, no toast library, no test mocking framework beyond Vitest's built-in. The page is a single view.

### Process model in dev vs. prod

- **Dev:** two processes. (1) `python server.py` on `127.0.0.1:8000`. (2) `npm run dev` from `web/` on `127.0.0.1:5173`. Vite is configured to proxy `/api` and `/ws` to `http://127.0.0.1:8000`. Browser opens `http://127.0.0.1:5173`.
- **Prod:** single process. `npm run build` produces `web/dist/`. `python server.py` mounts `web/dist/` at `/`. Browser opens `http://127.0.0.1:8000`.

### File structure

```
web/
├── package.json
├── vite.config.ts
├── tsconfig.json
├── tailwind.config.ts
├── postcss.config.js
├── index.html               # Vite entry (replaces the existing stub)
├── src/
│   ├── main.tsx             # React mount + global CSS
│   ├── App.tsx              # top-level layout (price bar / chart / right column / footer)
│   ├── store.ts             # Zustand store + WebSocket lifecycle
│   ├── api.ts               # fetch wrappers for the REST endpoints
│   ├── types.ts             # TS shapes for every WS event payload + REST request/response
│   ├── format.ts            # money / percent / duration formatters (mirror models.py)
│   ├── styles.css           # Tailwind directives + a few CSS variables
│   └── components/
│       ├── PriceBar.tsx
│       ├── PriceChart.tsx
│       ├── MarketPanel.tsx
│       ├── OrderBook.tsx
│       ├── AutoTradeForm.tsx
│       ├── ManualTradePanel.tsx
│       ├── PositionsTable.tsx
│       ├── OrdersTable.tsx
│       └── LogPanel.tsx
└── dist/                    # build output, served by FastAPI in prod (gitignored)
```

Each component reads only the slices of the store it needs via shallow selectors. Files target ~80–200 lines.

### Backend changes

`server.py` currently mounts `StaticFiles(directory="web", html=True)`. Update the mount target to `web/dist`. If `web/dist` does not exist, log a warning and skip the mount (so the server still starts cleanly during initial dev before the first build, and the API/WS still work).

`.gitignore` adds `web/dist/`, `web/node_modules/`.

## Data flow

```
                ┌──── snapshot, btc_tick, orderbook, market, target,
                │     chainlink, connection, balance, positions, orders,
                │     auto_state, log, trade
WebSocket (/ws) ─┼──► store.ts dispatch by event.type
                │
                └──► slices: btc, target, market, orderbook, spotHistory,
                              conn, balance, portfolioVal, positions, orders,
                              auto, logs, trades

components ── shallow-selected slices ──► render
            (e.g. <PriceChart> uses { spotHistory, target, marketSlug })

UI actions ──► fetch /api/auto/{toggle,config}, /api/manual/{buy,sell}
            ──► server emits log + trade + auto_state events
            ──► store updates, components re-render
```

Manual REST actions trigger optimistic feedback only when meaningful (e.g. "AUTO TRADE: ON" pill flips on toggle). Definitive feedback comes from the corresponding WS event arriving milliseconds later. For manual orders, the UI shows an inline status near the button derived from the next `trade` event whose `reason === "Manual"` — `submitted` (yellow), `confirmed` (green), `failed` (red with error text).

## State store

Single Zustand store at `src/store.ts`:

```ts
type State = {
  // mirrors EngineState from the backend
  btc:          { price: number; prev: number };
  target:       number;
  market:       Market | null;
  orderbook:    Orderbook;
  spotHistory:  [number, number][];   // [unix_seconds, price]
  conn:         { pyth: boolean; poly: boolean; clob: boolean;
                  ws: 'connecting' | 'open' | 'closed' };
  balance:      number;               // -1 = unknown
  portfolioVal: number;
  positions:    Position[];
  orders:       OpenOrder[];
  auto:         AutoState;
  // UI extras
  logs:         LogEntry[];           // capped 500 (matches engine ring buffer)
  trades:       TradeEvent[];         // capped 200, separate from logs
  serverTimeOffsetMs: number;         // serverTs - clientTs at last snapshot
  // actions
  connect():    void;
  disconnect(): void;
};
```

WebSocket lifecycle: `connect()` opens `ws://${location.host}/ws` (in dev, Vite proxy rewrites to backend port). On `message` JSON-decode and dispatch by `type`. On `close` schedule reconnect with exponential backoff (1 → 2 → 4 → 8 → 16 → 30s, capped). On `open` set `conn.ws = 'open'` and clear backoff.

`btc_tick` appends to `spotHistory` and trims entries older than 310 seconds. `chart_history` replaces the array entirely (engine sends an empty one on market rotation). `market` updates `market`. `target` updates `target`. `orderbook` replaces the four book sides + best bid/ask. `connection` flips conn dots. `balance` / `positions` / `orders` / `auto_state` replace their slices. `log` appends to `logs` (cap). `trade` appends to `trades` (cap).

`serverTimeOffsetMs` is recorded on the snapshot event so countdown timers compute remaining time as `market.endTs * 1000 - (Date.now() + serverTimeOffsetMs)`. Prevents drift if the client clock is off.

## Components

Each component is described by what slice it reads and what it renders. Behaviors that mirror the TUI's existing rendering are preserved.

### PriceBar (`src/components/PriceBar.tsx`)

Top header bar. Reads `btc`, `target`, `balance`, `portfolioVal`, `conn`. Single horizontal flex row.

Renders, left to right:
- "BTC/USD" label
- BTC price (large, cyan); `▲ +$0.98` / `▼ -$0.50` change pill (green / red) computed from `btc.price - btc.prev`
- "Target" + target price (yellow), shown only when `target > 0`
- "Bal" + USDC balance (white), shown only when `balance >= 0`
- "Port" + portfolio value (cyan), shown only when `portfolioVal > 0`
- Right-aligned: connection dots — Pyth (●), Poly (●), CLOB (●) — green when `true`, red when `false`. Each dot has a tooltip with the label.
- Wall-clock time `HH:MM:SS` (locale-aware), updated once per second by a `setInterval` inside the component.

### PriceChart (`src/components/PriceChart.tsx`)

The centerpiece. Reads `{ spotHistory, target, market }` and renders the `lightweight-charts` chart.

Above the chart, a small flex header: "Price To Beat" small grey label + the target value formatted as `$78,188.65`. Below it, a small ▲/▼ change pill computed from `btc.price - btc.prev` (color-coded). Mirrors the layout in the user's screenshot.

Chart options:
- Layout: `background.color = "#0a0a0a"`, `textColor = "#888"`
- Grid: `horzLines.color = "#1a1a1a"`, `vertLines.color = "#1a1a1a"`
- Right price scale, no border, `secondsVisible = false`
- Time scale, no border, `timeVisible = true`, `secondsVisible = false`
- Crosshair: `CrosshairMode.Normal`

Series: `addAreaSeries` with `lineType = LineType.Curved`, `lineColor = "#f5a623"`, `lineWidth = 2`, gradient `topColor = rgba(245,166,35,0.18)` → `bottomColor = rgba(245,166,35,0.0)`, `priceLineVisible = false`, `lastValueVisible = false`.

Target line: `series.createPriceLine({ price: target, color: "#f5a623", lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: true, title: "Target" })`. The library renders the floating "Target" label on the right edge automatically.

Update rules:
- On `spotHistory` change: `series.setData(spotHistory.map(([t, p]) => ({ time: Math.floor(t) as UTCTimestamp, value: p })))`.
- On `target` change: remove the prior priceLine and create a new one with the new value (also the slug-key remount handles initial market rotation cleanly).
- On `market.slug` change: the component is wrapped by a parent `<PriceChart key={slug} />` so it fully remounts and resets its axis range.
- `ResizeObserver` calls `chart.applyOptions({ width, height })` on container resize.

Cleanup on unmount removes the chart to prevent leaks.

### MarketPanel (`src/components/MarketPanel.tsx`)

Reads `market`, `orderbook` (best bid/ask only), `serverTimeOffsetMs`. Renders:
- Slug suffix (the trailing unix_ts from `btc-updown-5m-{ts}`)
- "Ends HH:MM:SS UTC" line
- Countdown bar (Tailwind progress-bar style) + countdown timer "M:SS", color-coded green > 60s, yellow 20–60s, red < 20s. Bar fills proportionally from `(remaining / 300)`.
- UP row: `▶ UP   Buy 0.521   Sell 0.516   52.1%` (green text). Buy = best ask UP; Sell = best bid UP. % = `market.upPrice * 100`.
- DOWN row: `▶ DOWN Buy 0.487   Sell 0.482   48.7%` (red text).

Component uses a `setInterval` of 250 ms to re-render the countdown smoothly.

### OrderBook (`src/components/OrderBook.tsx`)

Reads `orderbook`. Renders the UP token's order book (DOWN is implied by `1 - upPrice`):
- "ASKS" header (red), top 5 asks sorted ascending shown with cheapest at the bottom (i.e. closest to mid-spread). Each row: price (3 dp), size (right-aligned, 1 dp), depth bar (filled by size relative to max in view).
- Spread line: `─ … ─  spr 0.0040`
- "BIDS" header (green), top 5 bids sorted descending (highest at top). Same row format, depth bars.

Depth bar uses 14 character cells of `█` and `░` proportional to size (mirrors `_depth_bar` from the deleted `models.py`).

### AutoTradeForm (`src/components/AutoTradeForm.tsx`)

Reads `auto`, `conn.clob`, `balance`. Renders:
- "Size $" labeled number input — controlled component bound to `auto.size` locally; on blur or Enter, POST `/api/auto/config` with `{ size, order_type: auto.order_type }`.
- "Type" labeled select with `Market FOK` / `Limit GTC` — on change, POST `/api/auto/config` with `{ size: auto.size, order_type }`.
- Button: "◉ AUTO TRADE: ON" (green) / "◉ AUTO TRADE: OFF" (grey). Click POSTs `/api/auto/toggle` (no body — the server flips it). Disabled when `!conn.clob` with tooltip "CLOB not authenticated."
- Status line below the button:
  - If holding UP and/or DOWN: e.g. `Holding UP@0.512 + DOWN@0.488   T=42s`
  - Otherwise: `Flat   T=42s   2s=+0.85   buys=2/3` (only show buys segment when > 0)

The "T=" countdown reads from the same source as MarketPanel and reuses a small shared hook `useCountdown(endTs)`.

### ManualTradePanel (`src/components/ManualTradePanel.tsx`)

Reads `market`, `orderbook`, `auto`, `conn.clob`, the most recent `trade` event with `reason === "Manual"`. Renders:
- "Manual" section heading
- Two big buttons stacked: `BUY UP @ 0.521` (green outline) and `BUY DOWN @ 0.487` (red outline). Prices are pulled live from `orderbook.upBuy` / `orderbook.downBuy`. Buttons disabled when `!conn.clob`, when `auto.busy`, or when there's no liquidity (price == 0).
- Click → POST `/api/manual/buy` with `{ direction, size_usd: auto.size, order_type: auto.order_type }`. Note: this reuses the same `size` and `order_type` the auto-trade form configures, so the user has one place to set them.
- Status pill below the buttons reflecting the latest manual trade event: yellow "submitted", green "confirmed", red "failed: {error}". Auto-clears after 6 seconds.

A "Sell now" button per held bot position lives on the PositionsTable (next section) — we don't duplicate it here.

### PositionsTable (`src/components/PositionsTable.tsx`)

Reads `positions`, `auto.holdingUp`, `auto.holdingDown`, `orderbook`. Renders a compact table:
- Columns: Time, Token (UP / DOWN, bold green / bold red), Qty, Entry, Now, P&L $, P&L %
- Rows: union of `positions` (from CLOB poll, shown as-is) and the bot's currently-held positions (`auto.holdingUp`, `auto.holdingDown` — each rendered with `created_at = ts`, `cur_price = orderbook.upSell or downSell`, P&L computed live).
- Each bot-held row has an inline "Sell now" button — POSTs `/api/manual/sell` with `{ direction, shares: holding.shares, order_type: auto.order_type }`. Button is disabled when `auto.busy`.

Empty state: a single dim line "No open positions."

### OrdersTable (`src/components/OrdersTable.tsx`)

Reads `orders`. Renders a compact table:
- Columns: Time, Token, Side, Price, Size, Filled, Status
- Rows: every CLOB open order from the `orders` slice.

Empty state: "No open orders."

### LogPanel (`src/components/LogPanel.tsx`)

Reads `logs` and `trades`. Renders a virtualized scrollable list (no extra lib — manual `overflow-y: auto` with a `useEffect` to scroll to bottom when new events arrive AND the user hasn't scrolled away from the bottom).

Each row: `HH:MM:SS  source  msg` with the source colored by source (`pyth` cyan, `poly` magenta, `auto` yellow, `clob` blue, `market` green, `chainlink` purple, `engine` gray, `error`-level always red, `warn`-level orange).

A small toggle above the panel: `[Logs] [Trades] [All]` filters the list. "Trades" view shows formatted trade events: `▶ BUY UP [Accel] @ 0.521 size=$5.00 — confirmed`.

Keyboard shortcut: `L` to toggle the log drawer collapsed/expanded.

## Layout

`App.tsx` composes everything into a CSS grid:

```
┌───────────────────────────────────────────────────────────────────────┐
│  PriceBar                                                             │  h-12
├──────────────────────────────────────────┬────────────────────────────┤
│                                          │  MarketPanel               │  h-auto
│                                          ├────────────────────────────┤
│                                          │  AutoTradeForm             │
│  PriceChart                              ├────────────────────────────┤
│                                          │  ManualTradePanel          │
│                                          ├────────────────────────────┤
│                                          │  OrderBook                 │
├──────────────────────────────────────────┴────────────────────────────┤
│  PositionsTable     │  OrdersTable     │  LogPanel                    │  h-56
└───────────────────────────────────────────────────────────────────────┘
```

Tailwind grid classes: `grid-cols-[1fr_360px]` for the chart row, `grid-rows-[auto_1fr_auto]` overall, `grid-cols-3` for the footer. On viewports narrower than 1024 px the right column collapses below the chart; the footer remains a single-row 3-column grid.

Color tokens (Tailwind config):
- `--bg`: `#0a0a0a`
- `--bg-elev`: `#13131a`
- `--border`: `#1f1f2a`
- `--orange`: `#f5a623`
- `--green`: `#22c55e` / `--red`: `#ef4444`
- `--text`: `#e5e5e5` / `--text-dim`: `#888`

## REST client

`src/api.ts` is ~30 lines:

```ts
async function postJSON(path: string, body?: unknown) {
  const res = await fetch(path, {
    method: 'POST',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body:    body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new Error(`${res.status} ${detail}`);
  }
  return res.json();
}

export const api = {
  toggleAuto: () => postJSON('/api/auto/toggle'),
  setAutoConfig: (size: number, order_type: 'FOK' | 'GTC') =>
    postJSON('/api/auto/config', { size, order_type }),
  manualBuy: (direction: 'UP' | 'DOWN', size_usd: number, order_type: 'FOK' | 'GTC') =>
    postJSON('/api/manual/buy', { direction, size_usd, order_type }),
  manualSell: (direction: 'UP' | 'DOWN', shares: number, order_type: 'FOK' | 'GTC') =>
    postJSON('/api/manual/sell', { direction, shares, order_type }),
};
```

Components catch errors and route them into the `trades` slice as a synthetic failed event so the UI surfaces them consistently.

## Manual trade feedback

Known limitation from sub-project #1's review: `/api/manual/buy` and `/api/manual/sell` always return `{"ok": true}` even when the underlying order is skipped (direction guard, no liquidity, etc.). The actual outcome is on the WS `trade` event stream.

UI handles this by:
1. On click, send the REST request. Don't use its body for status — only catch HTTP errors (e.g. 503 CLOB-not-authenticated, 409 busy, 409 no-liquidity).
2. Watch the `trades` slice. The next event with `reason === "Manual"` and matching direction is the truth.
3. ManualTradePanel shows the "submitted → confirmed/failed" pill driven by these events.

If the backend is later changed to return the real outcome in the REST response, the UI can switch to using that — but the WS-event-based approach works today and survives reconnects.

## Connection-status banner

When `conn.ws !== 'open'`, the page shows a thin red banner across the top: "Disconnected — reconnecting…" for `'connecting'`, "Disconnected" for `'closed'`. The banner is an overlay strip above the PriceBar; it does not replace any content.

Pyth / Poly / CLOB dots in the PriceBar reflect server-side connection status independently — those are about the bot's upstream connections, not the browser-to-bot link.

## Build configuration

`vite.config.ts`:

```ts
export default defineConfig({
  root: '.',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8000',
      '/ws':  { target: 'ws://127.0.0.1:8000', ws: true },
    },
  },
});
```

`tailwind.config.ts` extends with the color tokens listed above.

`tsconfig.json` uses strict mode, target ES2022, JSX `react-jsx`.

## Testing

Unit tests with Vitest (added as a dev-dep alongside Vite):

- `format.test.ts`: money/percent/duration formatters parity with the Python helpers.
- `store.test.ts`: simulated WS message stream produces the expected slice updates (snapshot, btc_tick appends + trims, chart_history replaces, market rotation clears the right things, target update lands, log/trade caps work, reconnect resets `conn.ws` correctly).

No component-level rendering tests in this sub-project — the chart and tables are visually verified through the existing manual smoke test (Task 18 from sub-project #1, extended). Adding RTL would balloon scope without much gain.

Manual smoke test before declaring done:
1. `python server.py`. `npm run dev`. Open `http://127.0.0.1:5173`.
2. Verify each of the 9 components renders and updates against a live BTC market window.
3. Toggle auto on/off — UI flip + log entry.
4. Click "BUY UP" — pill shows submitted then failed with the 503 error (CLOB not authenticated, since dev typically runs without `.env`).
5. With a valid `.env`: do one BUY UP on a low size; verify positions table updates from the auto_state event; click "Sell now"; verify the position clears.
6. Disconnect the server (Ctrl+C); UI banner shows "Disconnected — reconnecting…"; restart server; banner clears within ~5s.
7. Resize the browser window; chart redraws; layout reflows.

## Migration / cutover

This sub-project doesn't delete anything. It adds a `web/` source tree alongside the existing stub HTML.

Steps:

1. Initialize Vite project in `web/`. Replace the stub `web/index.html` with Vite's. Add `web/dist/` and `web/node_modules/` to `.gitignore`.
2. Build out the components incrementally (see implementation plan).
3. Update `server.py`'s static mount from `web/` to `web/dist/`. Skip the mount with a startup log warning if `web/dist/` doesn't exist (so `python server.py` still serves the API for `npm run dev`).
4. Update README with the dev workflow (`npm run dev` + `python server.py`) and the prod workflow (`npm run build` + `python server.py`).
5. Manual smoke test passes.

## Risks

- **Lightweight Charts breaking changes:** the library has shipped breaking API changes between minor versions. Pin to a specific version in `package.json` (e.g. `~5.0`) and document the version chosen.
- **Resize jitter:** if `ResizeObserver` fires very frequently (CSS animation, window dragging), the chart can stutter. Mitigation: debounce the `applyOptions` call to ~50 ms.
- **Browser tab throttling:** when the page is backgrounded for hours, browsers throttle timers and may pause WS receive callbacks. The reconnect-on-close logic handles this but the user should know that backgrounded tabs may show stale state for a beat after refocus.
- **Trade-event pill race:** if two manual orders are fired quickly, the `trade` event filter might match the wrong one. Mitigation: only the most recent `trade` event with `reason === "Manual"` is shown, and the button is debounced to one click per second.
- **Bundle size:** React 18 + Tailwind + Lightweight Charts ≈ 200 KB gzipped. Acceptable for a localhost-served app; not a concern.
