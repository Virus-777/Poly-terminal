# TypeScript Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port the Python backend (engine, server, api, config, models, strategy) to a TypeScript Node service in `ts-server/`, wire-compatible with the existing `web/` frontend.

**Architecture:** Single-process Node service. One `BotEngine` instance owns `EngineState`. Eight long-lived workers run as `Promise`s, write to state, broadcast events through a bounded pub/sub queue. Fastify exposes `/api/health`, `/api/state`, `/ws`, and serves `../web/dist/`. Python code stays in place for side-by-side comparison.

**Tech Stack:** Node.js (latest LTS), TypeScript, Fastify + @fastify/websocket + @fastify/static, @polymarket/clob-client-v2, ws, dotenv, vitest, tsx, @ethersproject/wallet.

**Spec:** [docs/superpowers/specs/2026-05-25-typescript-port-design.md](../specs/2026-05-25-typescript-port-design.md)

---

## Task 1: Project scaffolding

**Files:**
- Create: `ts-server/package.json`
- Create: `ts-server/.gitignore`
- Create: `ts-server/tsconfig.json`
- Create: `ts-server/vitest.config.ts`

- [ ] **Step 1: Create `ts-server/package.json`**

```json
{
  "name": "btc-5m-ts-server",
  "version": "0.1.0",
  "description": "TypeScript port of the BTC 5M monitor backend",
  "private": true,
  "type": "module",
  "main": "dist/server.js",
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "build": "tsc",
    "start": "node dist/server.js",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "@fastify/static": "^7.0.0",
    "@fastify/websocket": "^10.0.0",
    "@polymarket/clob-client-v2": "^1.0.6",
    "@ethersproject/wallet": "^5.8.0",
    "dotenv": "^16.4.5",
    "fastify": "^4.28.0",
    "ws": "^8.18.0"
  },
  "devDependencies": {
    "@types/node": "^22.5.0",
    "@types/ws": "^8.5.10",
    "tsx": "^4.19.0",
    "typescript": "^5.5.0",
    "vitest": "^2.0.0"
  }
}
```

- [ ] **Step 2: Create `ts-server/.gitignore`**

```
node_modules/
dist/
*.log
```

- [ ] **Step 3: Create `ts-server/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "outDir": "./dist",
    "rootDir": "./src",
    "strict": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true,
    "skipLibCheck": true,
    "resolveJsonModule": true,
    "declaration": false,
    "sourceMap": true,
    "allowImportingTsExtensions": false,
    "verbatimModuleSyntax": false
  },
  "include": ["src/**/*.ts"],
  "exclude": ["node_modules", "dist", "tests"]
}
```

- [ ] **Step 4: Create `ts-server/vitest.config.ts`**

```ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 5000,
  },
});
```

- [ ] **Step 5: Install dependencies**

Run: `cd ts-server && npm install`
Expected: completes without errors (warnings about deprecated transitive deps are OK).

- [ ] **Step 6: Commit**

```bash
git add ts-server/package.json ts-server/.gitignore ts-server/tsconfig.json ts-server/vitest.config.ts ts-server/package-lock.json
git commit -m "feat(ts-server): scaffold Node TS project"
```

---

## Task 2: Configuration module

**Files:**
- Create: `ts-server/src/config.ts`

- [ ] **Step 1: Create `ts-server/src/config.ts`**

```ts
import { config as loadEnv } from 'dotenv';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/ (tsx) and dist/ (compiled) are one level under ts-server/,
// so two levels up always lands at the project root.
loadEnv({ path: resolve(__dirname, '../../.env') });

const env = process.env;
const num = (k: string, d: number) => Number(env[k] ?? d);
const str = (k: string, d: string) => env[k] ?? d;
const bool1 = (k: string, d: string) => (env[k] ?? d) === '1';

// ── Wallet credentials ──────────────────────────────────────────────────────
export const PRIVATE_KEY = str('PRIVATE_KEY', '');
export const WALLET_ADDR = str('WALLET_ADDRESS', '');
export const FUNDER_ADDR = str('FUNDER_ADDRESS', WALLET_ADDR);
export const SIG_TYPE    = num('SIG_TYPE', 0);

// ── Server bind ─────────────────────────────────────────────────────────────
export const SERVER_HOST = str('SERVER_HOST', '127.0.0.1');
export const SERVER_PORT = num('SERVER_PORT', 8000);

// ── Network endpoints ───────────────────────────────────────────────────────
export const CLOB_HOST     = 'https://clob.polymarket.com';
export const GAMMA_HOST    = 'https://gamma-api.polymarket.com';
export const DATA_HOST     = 'https://data-api.polymarket.com';
export const POLY_WS_URL   = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
export const POLY_LIVE_WS  = 'wss://ws-live-data.polymarket.com';
export const BINANCE_WS_URL = 'wss://stream.binance.com:9443/ws/btcusdt@trade';
export const CHAIN_ID      = 137;
export const OUTCOME_TOKEN_DECIMALS = 6;

// ── Strategy v4 (paper) ─────────────────────────────────────────────────────
export const STRAT_ENABLED          = bool1('STRAT_ENABLED', '0');
export const STRAT_SIZE_USD         = num('STRAT_SIZE_USD', 5.0);
export const STRAT_INITIAL_BALANCE  = num('STRAT_INITIAL_BALANCE', 50.0);
export const STRAT_LATENCY_MS       = num('STRAT_LATENCY_MS', 200);

export type StratCfg = {
  avgGap: number;
  targetGapA: number;
  targetGapB: number;
  bSustainSeconds: number;
  takeProfit: number;
  maxEntryPrice: number;
  minTimeToClose: number;
  deadZone: number;
  flushWindowS: number;
};

export const STRAT_CFG: StratCfg = {
  avgGap:           num('STRAT_AVG_GAP',             5.0),
  targetGapA:       num('STRAT_TARGET_GAP_A',        10.0),
  targetGapB:       num('STRAT_TARGET_GAP_B',        50.0),
  bSustainSeconds:  num('STRAT_B_SUSTAIN_S',         10.0),
  takeProfit:       num('STRAT_TAKE_PROFIT',         0.08),
  maxEntryPrice:    num('STRAT_MAX_ENTRY_PRICE',     0.90),
  minTimeToClose:   num('STRAT_MIN_TIME_TO_CLOSE_S', 30.0),
  deadZone:         num('STRAT_DEAD_ZONE',           10.0),
  flushWindowS:     num('STRAT_FLUSH_WINDOW_S',      10.0),
};
```

- [ ] **Step 2: Verify TypeScript compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0 with no output.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/config.ts
git commit -m "feat(ts-server): config module reads project-root .env"
```

---

## Task 3: Models module

**Files:**
- Create: `ts-server/src/models.ts`
- Create: `ts-server/tests/models.test.ts`

- [ ] **Step 1: Write the failing test**

Create `ts-server/tests/models.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { btcSlug, fmtUsd, windowTs } from '../src/models.js';

describe('windowTs', () => {
  it('floors to 5-minute boundary in epoch seconds', () => {
    expect(windowTs(1_000_000_100)).toBe(1_000_000_100 - (1_000_000_100 % 300));
  });
});

describe('btcSlug', () => {
  it('formats slug with explicit ts', () => {
    expect(btcSlug(1_700_000_000)).toBe('btc-updown-5m-1700000000');
  });
  it('formats slug from current 5-min floor when ts omitted', () => {
    const s = btcSlug();
    expect(s).toMatch(/^btc-updown-5m-\d+$/);
    const tail = Number(s.replace('btc-updown-5m-', ''));
    expect(tail % 300).toBe(0);
  });
});

describe('fmtUsd', () => {
  it('formats with $ and 2 decimals + thousands separators', () => {
    expect(fmtUsd(1234.567)).toBe('$1,234.57');
    expect(fmtUsd(0)).toBe('$0.00');
    expect(fmtUsd(107_500)).toBe('$107,500.00');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts-server && npx vitest run tests/models.test.ts`
Expected: FAIL with "Cannot find module '../src/models.js'".

- [ ] **Step 3: Create `ts-server/src/models.ts`**

```ts
// ── Wire-side data types (snake_case keys serialized by wire.ts) ──────────────
// Internal types kept here use camelCase; conversion to snake_case happens in
// wire.ts at broadcast time.

export type BtcMarket = {
  slug: string;
  conditionId: string;
  upToken: string;
  downToken: string;
  endTs: number;
  upPrice: number;
  downPrice: number;
};

export type Position = {
  label: string;
  size: number;
  avgPrice: number;
  curPrice: number;
  createdAt: string;
};

export type OpenOrder = {
  orderId: string;
  label: string;
  side: string;
  price: number;
  originalSize: number;
  sizeMatched: number;
  status: string;
  createdAt: string;
};

export type PaperPosition = {
  side: 'up' | 'down';
  entryPrice: number;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
};

// ── Computed helpers (mirror Python @property pnl / pnl_pct) ─────────────────
export function positionPnl(p: Position): number {
  return p.size * (p.curPrice - p.avgPrice);
}

export function positionPnlPct(p: Position): number {
  return p.avgPrice ? ((p.curPrice / p.avgPrice) - 1) * 100 : 0;
}

// ── Slug helpers ─────────────────────────────────────────────────────────────
export function windowTs(nowSec: number = Date.now() / 1000): number {
  return Math.floor(nowSec / 300) * 300;
}

export function btcSlug(ts?: number): string {
  return `btc-updown-5m-${ts ?? windowTs()}`;
}

// ── Formatting ───────────────────────────────────────────────────────────────
const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function fmtUsd(v: number): string {
  return USD.format(v);
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts-server && npx vitest run tests/models.test.ts`
Expected: 4 tests pass.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/models.ts ts-server/tests/models.test.ts
git commit -m "feat(ts-server): data models + slug/fmt helpers"
```

---

## Task 4: Strategy module (TDD — port test_strategy.py)

**Files:**
- Create: `ts-server/src/strategy.ts`
- Create: `ts-server/tests/strategy.test.ts`

- [ ] **Step 1: Write the failing tests (port of tests/test_strategy.py)**

Create `ts-server/tests/strategy.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  computeActions,
  type Action,
  type EngineStateForStrategy,
  type StratCfg,
} from '../src/strategy.js';

function defaultCfg(): StratCfg {
  return {
    avgGap: 5.0, targetGapA: 10.0, targetGapB: 50.0,
    bSustainSeconds: 10.0, takeProfit: 0.08, maxEntryPrice: 0.90,
    minTimeToClose: 30.0, deadZone: 10.0, flushWindowS: 10.0,
  };
}

function emptyState(): EngineStateForStrategy {
  return {
    btcPrice: 0, targetPrice: 0,
    last10Prices: [],
    upAsks: new Map(), upBids: new Map(),
    downAsks: new Map(), downBids: new Map(),
    paperUp: null, paperDown: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    market: null,
  };
}

function stateForWindow(opts: {
  btc: number; target: number;
  last10?: number[];
  upAsks?: Record<number, number>; upBids?: Record<number, number>;
  downAsks?: Record<number, number>; downBids?: Record<number, number>;
  paperUp?: { side: 'up'; entryPrice: number; sizeShares: number; entryTs: number; trigger: 'strat_a' | 'strat_b' } | null;
  paperDown?: { side: 'down'; entryPrice: number; sizeShares: number; entryTs: number; trigger: 'strat_a' | 'strat_b' } | null;
  btcAboveBandSince?: number;
  btcBelowBandSince?: number;
  endTs?: number;
}): EngineStateForStrategy {
  const s = emptyState();
  s.btcPrice = opts.btc;
  s.targetPrice = opts.target;
  s.last10Prices = opts.last10 ?? [];
  s.upAsks = new Map(Object.entries(opts.upAsks ?? {}).map(([k, v]) => [Number(k), v]));
  s.upBids = new Map(Object.entries(opts.upBids ?? {}).map(([k, v]) => [Number(k), v]));
  s.downAsks = new Map(Object.entries(opts.downAsks ?? {}).map(([k, v]) => [Number(k), v]));
  s.downBids = new Map(Object.entries(opts.downBids ?? {}).map(([k, v]) => [Number(k), v]));
  s.paperUp = opts.paperUp ?? null;
  s.paperDown = opts.paperDown ?? null;
  s.btcAboveBandSince = opts.btcAboveBandSince ?? 0;
  s.btcBelowBandSince = opts.btcBelowBandSince ?? 0;
  s.market = {
    slug: 'btc-updown-5m-test',
    conditionId: '0xc',
    upToken: '0xup',
    downToken: '0xdown',
    endTs: opts.endTs ?? 1_000_000.0,
    upPrice: 0.5, downPrice: 0.5,
  };
  return s;
}

describe('computeActions empty', () => {
  it('returns no actions on empty state', () => {
    expect(computeActions(emptyState(), defaultCfg(), 0)).toEqual([]);
  });

  it('returns no actions when market is null', () => {
    const s = stateForWindow({ btc: 100_000, target: 100_000 });
    s.market = null;
    expect(computeActions(s, defaultCfg(), 1_000_000 - 100)).toEqual([]);
  });
});

describe('Strategy A UP', () => {
  it('fires under canonical conditions', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyUp', trigger: 'strat_a' }]);
  });

  it('blocked by warmup (< 10 prices)', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(9).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by dead zone', () => {
    const s = stateForWindow({
      btc: 107_405, target: 107_400,
      last10: Array(10).fill(107_400),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by max entry price', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.95: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by min time to close', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 20)).toEqual([]);
  });

  it('blocked by existing UP paper position', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_999, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked when no UP ask liquidity', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: {},
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked when target not set (cold start)', () => {
    const s = stateForWindow({
      btc: 107_500, target: 0,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });
});

describe('Strategy A DOWN', () => {
  it('fires under canonical conditions', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyDown', trigger: 'strat_a' }]);
  });

  it('blocked by dead zone', () => {
    const s = stateForWindow({
      btc: 107_395, target: 107_400,
      last10: Array(10).fill(107_400),
      downAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by existing DOWN paper position', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_999, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });
});

describe('Strategy B UP (sustained breakout)', () => {
  it('fires after 10s continuous above band', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out).toContainEqual({ kind: 'BuyUp', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_902,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out.some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('does not fire when band-since is zero', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 0,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by existing UP paper position', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
      paperUp: { side: 'up', entryPrice: 0.50, sizeShares: 10, entryTs: 999_900, trigger: 'strat_b' },
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by max entry price', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.95: 100 },
      btcAboveBandSince: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by min time to close', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_870,
      endTs: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_889)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });
});

describe('A wins over B on same side', () => {
  it('emits only the A action when both would fire', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      last10: Array(10).fill(107_450),
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    const upBuys = out.filter(a => a.kind === 'BuyUp');
    expect(upBuys).toEqual([{ kind: 'BuyUp', trigger: 'strat_a' }]);
  });
});

describe('Strategy B DOWN (sustained breakout)', () => {
  it('fires after 10s continuous below band', () => {
    const s = stateForWindow({
      btc: 107_340, target: 107_400,
      downAsks: { 0.70: 100 },
      btcBelowBandSince: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_911))
      .toContainEqual({ kind: 'BuyDown', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_340, target: 107_400,
      downAsks: { 0.70: 100 },
      btcBelowBandSince: 999_902,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyDown' && a.trigger === 'strat_b')).toBe(false);
  });
});

describe('Take profit', () => {
  it('UP fires when bid reaches entry + 8¢', () => {
    const s = stateForWindow({
      btc: 107_450, target: 107_400,
      upBids: { 0.53: 100, 0.52: 50 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellUp', reason: 'take_profit' });
  });

  it('UP does not fire below threshold', () => {
    const s = stateForWindow({
      btc: 107_450, target: 107_400,
      upBids: { 0.52: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950)
      .some(a => a.kind === 'SellUp' && a.reason === 'take_profit')).toBe(false);
  });

  it('UP ignores dead zone', () => {
    const s = stateForWindow({
      btc: 107_405, target: 107_400,
      upBids: { 0.53: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellUp', reason: 'take_profit' });
  });

  it('DOWN fires when bid reaches entry + 8¢', () => {
    const s = stateForWindow({
      btc: 107_350, target: 107_400,
      downBids: { 0.53: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellDown', reason: 'take_profit' });
  });
});

describe('Flush loser', () => {
  it('UP fires at window-end when underwater', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.40: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
      endTs: 1_000_000,
    });
    expect(computeActions(s, defaultCfg(), 999_995))
      .toContainEqual({ kind: 'SellUp', reason: 'flush_loser' });
  });

  it('UP does not fire when winning', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.46: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_995)
      .some(a => a.kind === 'SellUp' && a.reason === 'flush_loser')).toBe(false);
  });

  it('UP does not fire outside window', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.40: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_980)
      .some(a => a.kind === 'SellUp' && a.reason === 'flush_loser')).toBe(false);
  });

  it('DOWN fires at window-end when underwater', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      downBids: { 0.40: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_995))
      .toContainEqual({ kind: 'SellDown', reason: 'flush_loser' });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd ts-server && npx vitest run tests/strategy.test.ts`
Expected: FAIL with "Cannot find module '../src/strategy.js'".

- [ ] **Step 3: Create `ts-server/src/strategy.ts`**

```ts
import type { BtcMarket, PaperPosition } from './models.js';
import type { StratCfg } from './config.js';
export type { StratCfg };

// ── Action types (discriminated union — replaces Python's frozen dataclasses) ─
export type Action =
  | { kind: 'BuyUp';   trigger: 'strat_a' | 'strat_b' }
  | { kind: 'BuyDown'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellUp';   reason: 'take_profit' | 'flush_loser' | 'resolution' }
  | { kind: 'SellDown'; reason: 'take_profit' | 'flush_loser' | 'resolution' };

// State surface the pure strategy reads. EngineState extends/satisfies this.
export type EngineStateForStrategy = {
  btcPrice: number;
  targetPrice: number;
  last10Prices: number[];
  upAsks:   Map<number, number>;
  upBids:   Map<number, number>;
  downAsks: Map<number, number>;
  downBids: Map<number, number>;
  paperUp:   PaperPosition | null;
  paperDown: PaperPosition | null;
  btcAboveBandSince: number;
  btcBelowBandSince: number;
  market: BtcMarket | null;
};

function minKey(m: Map<number, number>): number {
  let r = Infinity;
  for (const k of m.keys()) if (k < r) r = k;
  return r;
}

function maxKey(m: Map<number, number>): number {
  let r = -Infinity;
  for (const k of m.keys()) if (k > r) r = k;
  return r;
}

/** Pure function: read state, return action list. No I/O, no mutation. */
export function computeActions(state: EngineStateForStrategy, cfg: StratCfg, now: number): Action[] {
  if (state.market === null) return [];

  const actions: Action[] = [];
  const tRemaining = state.market.endTs - now;
  const btc = state.btcPrice;
  const target = state.targetPrice;
  const inDeadZone = Math.abs(btc - target) < cfg.deadZone;

  let upPending = state.paperUp !== null;
  let downPending = state.paperDown !== null;

  const commonGates =
    !inDeadZone
    && tRemaining > cfg.minTimeToClose
    && target > 0.0;

  // Strategy A (UP)
  if (!upPending && commonGates && state.last10Prices.length === 10 && state.upAsks.size > 0) {
    const avg = state.last10Prices.reduce((s, x) => s + x, 0) / state.last10Prices.length;
    const bestAsk = minKey(state.upAsks);
    if (btc > avg + cfg.avgGap
        && avg > target + cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyUp', trigger: 'strat_a' });
      upPending = true;
    }
  }

  // Strategy A (DOWN)
  if (!downPending && commonGates && state.last10Prices.length === 10 && state.downAsks.size > 0) {
    const avg = state.last10Prices.reduce((s, x) => s + x, 0) / state.last10Prices.length;
    const bestAsk = minKey(state.downAsks);
    if (btc < avg - cfg.avgGap
        && avg < target - cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyDown', trigger: 'strat_a' });
      downPending = true;
    }
  }

  // Strategy B (UP) — sustained breakout
  if (!upPending && commonGates && state.upAsks.size > 0
      && state.btcAboveBandSince > 0
      && now - state.btcAboveBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.upAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyUp', trigger: 'strat_b' });
      upPending = true;
    }
  }

  // Strategy B (DOWN) — sustained breakout
  if (!downPending && commonGates && state.downAsks.size > 0
      && state.btcBelowBandSince > 0
      && now - state.btcBelowBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.downAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyDown', trigger: 'strat_b' });
      downPending = true;
    }
  }

  // Exit: take profit (UP)
  if (state.paperUp !== null && state.upBids.size > 0) {
    const bestBid = maxKey(state.upBids);
    if (bestBid >= state.paperUp.entryPrice + cfg.takeProfit) {
      actions.push({ kind: 'SellUp', reason: 'take_profit' });
    }
  }

  // Exit: take profit (DOWN)
  if (state.paperDown !== null && state.downBids.size > 0) {
    const bestBid = maxKey(state.downBids);
    if (bestBid >= state.paperDown.entryPrice + cfg.takeProfit) {
      actions.push({ kind: 'SellDown', reason: 'take_profit' });
    }
  }

  // Exit: flush losers UP
  if (state.paperUp !== null && state.upBids.size > 0 && tRemaining <= cfg.flushWindowS) {
    const bestBid = maxKey(state.upBids);
    if (bestBid < state.paperUp.entryPrice) {
      actions.push({ kind: 'SellUp', reason: 'flush_loser' });
    }
  }

  // Exit: flush losers DOWN
  if (state.paperDown !== null && state.downBids.size > 0 && tRemaining <= cfg.flushWindowS) {
    const bestBid = maxKey(state.downBids);
    if (bestBid < state.paperDown.entryPrice) {
      actions.push({ kind: 'SellDown', reason: 'flush_loser' });
    }
  }

  return actions;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd ts-server && npx vitest run tests/strategy.test.ts`
Expected: All tests pass (≈ 30 tests across the describe blocks).

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/strategy.ts ts-server/tests/strategy.test.ts
git commit -m "feat(ts-server): pure strategy module with full test port"
```

---

## Task 5: Wire-shape serializers

**Files:**
- Create: `ts-server/src/wire.ts`

- [ ] **Step 1: Create `ts-server/src/wire.ts`**

```ts
// Snake-case wire-shape types matching the existing `web/src/types.ts`,
// plus serializers from internal camelCase shapes to wire-bound objects.
//
// The frontend reads these keys exactly — every renaming here is load-bearing.

import type {
  BtcMarket, Position, OpenOrder, PaperPosition,
} from './models.js';
import { positionPnl, positionPnlPct } from './models.js';

// ── Wire-side types (mirror web/src/types.ts) ───────────────────────────────
export type WireMarket = {
  slug: string;
  end_ts: number;
  up_token: string;
  down_token: string;
  up_price: number;
  down_price: number;
};

export type WirePosition = {
  label: string;
  size: number;
  avg_price: number;
  cur_price: number;
  pnl: number;
  pnl_pct: number;
  created_at: string;
};

export type WireOpenOrder = {
  order_id: string;
  label: string;
  side: string;
  price: number;
  original_size: number;
  size_matched: number;
  status: string;
  created_at: string;
};

export type WireLogEntry = {
  ts: number;
  source: string;
  level: 'info' | 'warn' | 'error' | 'debug';
  msg: string;
};

export type WireStrategy = {
  enabled: boolean;
  size_usd: number;
  latency_ms: number;
  balance: number;
  realized_pnl: number;
  has_paper_up: boolean;
  has_paper_down: boolean;
};

export type WireEngineState = {
  btc_price: number;
  btc_prev: number;
  target_price: number;
  chainlink_price: number;
  chainlink_ts: number;
  spot_history: [number, number][];
  spot_connected: boolean;
  poly_connected: boolean;
  clob_authenticated: boolean;
  market: WireMarket | null;
  target_ts: number;
  up_bids:   { [price: string]: number };
  up_asks:   { [price: string]: number };
  down_bids: { [price: string]: number };
  down_asks: { [price: string]: number };
  balance: number;
  portfolio_val: number;
  positions: WirePosition[];
  open_orders: WireOpenOrder[];
};

export type WireEvent =
  | { type: 'snapshot';  ts: number; data: { state: WireEngineState; logs: WireLogEntry[]; strategy: WireStrategy } }
  | { type: 'btc_tick';  ts: number; data: { price: number; prev: number } }
  | { type: 'target';    ts: number; data: { price: number } }
  | { type: 'connection'; ts: number; data: { spot: boolean; poly: boolean; clob: boolean } }
  | { type: 'market';    ts: number; data: WireMarket }
  | { type: 'orderbook'; ts: number; data: {
      up_bids:   [number, number][]; up_asks:   [number, number][];
      down_bids: [number, number][]; down_asks: [number, number][];
      up_buy:   number; up_sell:   number;
      down_buy: number; down_sell: number;
    } }
  | { type: 'chainlink'; ts: number; data: { price: number } }
  | { type: 'balance';   ts: number; data: { balance: number; portfolio_val: number } }
  | { type: 'positions'; ts: number; data: { positions: WirePosition[] } }
  | { type: 'orders';    ts: number; data: { orders: WireOpenOrder[] } }
  | { type: 'log';       ts: number; data: WireLogEntry }
  | { type: 'strategy';  ts: number; data: WireStrategy }
  | { type: 'shutdown';  ts: number; data: Record<string, never> };

// ── Serializers ─────────────────────────────────────────────────────────────
export function toWireMarket(m: BtcMarket): WireMarket {
  return {
    slug: m.slug,
    end_ts: m.endTs,
    up_token: m.upToken,
    down_token: m.downToken,
    up_price: m.upPrice,
    down_price: m.downPrice,
  };
}

export function toWirePosition(p: Position): WirePosition {
  return {
    label: p.label,
    size: p.size,
    avg_price: p.avgPrice,
    cur_price: p.curPrice,
    pnl: positionPnl(p),
    pnl_pct: positionPnlPct(p),
    created_at: p.createdAt,
  };
}

export function toWireOpenOrder(o: OpenOrder): WireOpenOrder {
  return {
    order_id: o.orderId,
    label: o.label,
    side: o.side,
    price: o.price,
    original_size: o.originalSize,
    size_matched: o.sizeMatched,
    status: o.status,
    created_at: o.createdAt,
  };
}

export function mapToObj(m: Map<number, number>): { [price: string]: number } {
  const out: { [price: string]: number } = {};
  for (const [k, v] of m) out[String(k)] = v;
  return out;
}

export function mapToEntries(m: Map<number, number>): [number, number][] {
  return Array.from(m.entries());
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/wire.ts
git commit -m "feat(ts-server): snake_case wire-shape types + serializers"
```

---

## Task 6: Deferred utility

**Files:**
- Create: `ts-server/src/util/deferred.ts`

- [ ] **Step 1: Create `ts-server/src/util/deferred.ts`**

```ts
export type Deferred<T> = {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
};

export function makeDeferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/util/deferred.ts
git commit -m "feat(ts-server): deferred Promise helper"
```

---

## Task 7: PubSub queue with drop-oldest

**Files:**
- Create: `ts-server/src/util/pubsub.ts`
- Create: `ts-server/tests/pubsub.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `ts-server/tests/pubsub.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { SubscriberQueue } from '../src/util/pubsub.js';

describe('SubscriberQueue', () => {
  it('take resolves with previously pushed value', async () => {
    const q = new SubscriberQueue<number>(8);
    q.push(1);
    expect(await q.take()).toBe(1);
  });

  it('take suspends until push arrives', async () => {
    const q = new SubscriberQueue<number>(8);
    const p = q.take();
    setTimeout(() => q.push(42), 5);
    expect(await p).toBe(42);
  });

  it('drops oldest when full', async () => {
    const q = new SubscriberQueue<number>(3);
    q.push(1); q.push(2); q.push(3); q.push(4);
    expect(await q.take()).toBe(2);
    expect(await q.take()).toBe(3);
    expect(await q.take()).toBe(4);
  });

  it('close rejects pending take', async () => {
    const q = new SubscriberQueue<number>(8);
    const p = q.take();
    q.close();
    await expect(p).rejects.toThrow();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd ts-server && npx vitest run tests/pubsub.test.ts`
Expected: FAIL with "Cannot find module".

- [ ] **Step 3: Create `ts-server/src/util/pubsub.ts`**

```ts
import { makeDeferred, type Deferred } from './deferred.js';

export class SubscriberQueue<T> {
  private buffer: T[] = [];
  private pendingTake: Deferred<T> | null = null;
  private closed = false;

  constructor(private readonly maxSize: number = 256) {}

  push(value: T): void {
    if (this.closed) return;
    if (this.pendingTake) {
      const d = this.pendingTake;
      this.pendingTake = null;
      d.resolve(value);
      return;
    }
    if (this.buffer.length >= this.maxSize) {
      this.buffer.shift();  // drop oldest
    }
    this.buffer.push(value);
  }

  take(): Promise<T> {
    if (this.closed) return Promise.reject(new Error('queue closed'));
    if (this.buffer.length > 0) {
      return Promise.resolve(this.buffer.shift()!);
    }
    this.pendingTake = makeDeferred<T>();
    return this.pendingTake.promise;
  }

  close(): void {
    this.closed = true;
    if (this.pendingTake) {
      const d = this.pendingTake;
      this.pendingTake = null;
      d.reject(new Error('queue closed'));
    }
    this.buffer.length = 0;
  }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd ts-server && npx vitest run tests/pubsub.test.ts`
Expected: 4 tests pass.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/util/pubsub.ts ts-server/tests/pubsub.test.ts
git commit -m "feat(ts-server): bounded subscriber queue with drop-oldest"
```

---

## Task 8: Reconnecting WS client wrapper

**Files:**
- Create: `ts-server/src/util/ws-client.ts`

- [ ] **Step 1: Create `ts-server/src/util/ws-client.ts`**

```ts
import { WebSocket } from 'ws';

export type WsOpts = {
  url: string;
  signal: AbortSignal;
  /** Called once per connect attempt, after `open` event. Use to send subscribe payloads. */
  onOpen?: (ws: WebSocket) => void | Promise<void>;
  /** Called for every message. */
  onMessage: (raw: string, ws: WebSocket) => void | Promise<void>;
  /** Recv-timeout: connection killed if no message arrives within this many ms. 0 disables. */
  recvTimeoutMs?: number;
  /** Application-level ping. */
  appPing?: { intervalMs: number; payload: string };
  /** Called once per connect (after open, before message loop). For status updates. */
  onConnected?: () => void;
  /** Called once per disconnect (after close or error). For status updates. */
  onDisconnected?: (reason: string) => void;
  /** Heart-beat options for the low-level WS protocol. */
  pingIntervalMs?: number;
};

/**
 * Connect to a WebSocket, reconnect with exponential backoff (3 → 60s) on
 * close/error. Returns when `signal` aborts.
 */
export async function runWithReconnect(opts: WsOpts): Promise<void> {
  let retryDelay = 3000;
  while (!opts.signal.aborted) {
    try {
      await runOnce(opts);
      retryDelay = 3000;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      opts.onDisconnected?.(reason);
      if (opts.signal.aborted) return;
      await sleep(retryDelay, opts.signal);
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }
}

async function runOnce(opts: WsOpts): Promise<void> {
  const ws = new WebSocket(opts.url, { handshakeTimeout: 10000 });

  let lastMessageAt = Date.now();
  let recvTimer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (recvTimer) { clearInterval(recvTimer); recvTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    try { ws.terminate(); } catch { /* swallow */ }
  };

  const onAbort = () => cleanup();
  opts.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });

    if (opts.onOpen) await opts.onOpen(ws);
    opts.onConnected?.();

    if (opts.appPing) {
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(opts.appPing!.payload);
      }, opts.appPing.intervalMs);
    }

    if (opts.recvTimeoutMs && opts.recvTimeoutMs > 0) {
      recvTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > opts.recvTimeoutMs!) {
          ws.terminate();
        }
      }, 1000);
    }

    await new Promise<void>((res, rej) => {
      ws.on('message', (data) => {
        lastMessageAt = Date.now();
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        Promise.resolve(opts.onMessage(raw, ws)).catch(rej);
      });
      ws.on('close', () => rej(new Error('socket closed')));
      ws.on('error', rej);
    });
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    cleanup();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/util/ws-client.ts
git commit -m "feat(ts-server): reconnecting WS client with backoff + app ping"
```

---

## Task 9: REST API clients (Gamma + Data API)

**Files:**
- Create: `ts-server/src/api.ts`

- [ ] **Step 1: Create `ts-server/src/api.ts`**

```ts
import { GAMMA_HOST, DATA_HOST } from './config.js';
import type { BtcMarket, Position } from './models.js';

/**
 * Fetch a market by slug from Polymarket Gamma API.
 *
 * Gamma quirk: `clobTokenIds` and `outcomePrices` come back as JSON-encoded
 * strings inside the JSON response. Parse them with JSON.parse if string.
 */
export async function fetchMarket(slug: string): Promise<BtcMarket | null> {
  try {
    const resp = await fetch(`${GAMMA_HOST}/markets/slug/${slug}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (resp.status !== 200) return null;
    const m: any = await resp.json();

    const idsRaw    = m.clobTokenIds  ?? '[]';
    const pricesRaw = m.outcomePrices ?? '["0.5","0.5"]';
    const ids: any[]    = typeof idsRaw    === 'string' ? JSON.parse(idsRaw)    : idsRaw;
    const prices: any[] = typeof pricesRaw === 'string' ? JSON.parse(pricesRaw) : pricesRaw;
    if (ids.length < 2) return null;

    const endTs = Date.parse(m.endDate) / 1000;
    return {
      slug,
      conditionId: m.conditionId,
      upToken:   String(ids[0]),
      downToken: String(ids[1]),
      endTs,
      upPrice:   Number(prices[0]),
      downPrice: Number(prices[1]),
    };
  } catch {
    return null;
  }
}

/**
 * Fetch a user's open positions from Polymarket Data API.
 *
 * Filters to slugs containing 'btc-updown-5m' and size > 0. Computes
 * curPrice from currentValue/size. Formats createdAt as 'MM-DD HH:MM'.
 */
export async function fetchPositions(address: string): Promise<Position[]> {
  if (!address) return [];
  try {
    const url = new URL(`${DATA_HOST}/positions`);
    url.searchParams.set('user', address);
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (resp.status !== 200) return [];
    const raw: any[] = await resp.json();

    const out: Position[] = [];
    for (const p of raw) {
      if (!String(p.slug ?? '').includes('btc-updown-5m')) continue;
      const size = Number(p.size ?? 0);
      if (size <= 0) continue;
      const avg = Number(p.avgPrice ?? 0);
      const curVal = Number(p.currentValue ?? 0);
      const curPrice = size > 0 ? curVal / size : avg;

      const rawTs = p.startDate ?? p.createdAt ?? p.startTime ?? '';
      let createdAt = '';
      if (rawTs) {
        const ms = typeof rawTs === 'number' || /^\d+$/.test(String(rawTs))
          ? Number(rawTs)
          : Date.parse(String(rawTs).replace('Z', '+00:00'));
        if (Number.isFinite(ms) && ms > 0) {
          createdAt = formatMMDDHHMM(new Date(ms));
        } else {
          createdAt = String(rawTs).slice(0, 16);
        }
      }
      out.push({
        label:     String(p.outcome ?? '?'),
        size, avgPrice: avg, curPrice, createdAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** "MM-DD HH:MM" in UTC, matching Python's strftime output. */
export function formatMMDDHHMM(d: Date): string {
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const MM = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${HH}:${MM}`;
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/api.ts
git commit -m "feat(ts-server): Gamma + Data API REST clients"
```

---

## Task 10: CLOB client wrapper

**Files:**
- Create: `ts-server/src/clob.ts`

- [ ] **Step 1: Create `ts-server/src/clob.ts`**

```ts
import { ClobClient, AssetType } from '@polymarket/clob-client-v2';
import { Wallet } from '@ethersproject/wallet';
import {
  CLOB_HOST, CHAIN_ID,
  PRIVATE_KEY, SIG_TYPE, FUNDER_ADDR,
  OUTCOME_TOKEN_DECIMALS,
} from './config.js';
import type { OpenOrder } from './models.js';
import { formatMMDDHHMM } from './api.js';

export type ClobAuthResult = {
  client: ClobClient;
  address: string;
};

/**
 * Construct and authenticate a CLOB client.
 *
 * Throws on any error — the caller (clob-init worker) decides whether the
 * error is transient (retry) or permanent (give up and stay read-only).
 */
export async function authenticateClob(): Promise<ClobAuthResult> {
  const wallet = new Wallet(PRIVATE_KEY);
  const sigType = SIG_TYPE || 0;
  const funder = FUNDER_ADDR || undefined;

  // Constructor signature from @polymarket/clob-client-v2:
  // new ClobClient(host, chainId, signer, creds?, signatureType?, funderAddress?)
  const client = new ClobClient(
    CLOB_HOST,
    CHAIN_ID,
    wallet,
    undefined,
    sigType,
    funder,
  );

  const creds = await client.createOrDeriveApiKey();
  client.setApiCreds(creds);

  // address is the signing wallet (EOA). For proxy/Safe accounts the balance
  // we want is the proxy/funder balance, but the SDK handles that lookup
  // internally based on signatureType.
  const address = await wallet.getAddress();
  return { client, address };
}

/**
 * Fetch USDC balance in whole units (e.g. 50.0). Returns null on transient error.
 */
export async function fetchBalance(client: ClobClient): Promise<number | null> {
  try {
    const r: any = await client.getBalanceAllowance({
      asset_type: AssetType.COLLATERAL,
    });
    if (!r || r.balance === undefined || r.balance === null) return null;
    const bal = Math.floor(Number(r.balance)) / (10 ** OUTCOME_TOKEN_DECIMALS);
    return bal;
  } catch (e) {
    if (isTransient(e)) return null;
    throw e;
  }
}

/**
 * Fetch open orders. Returns [] on transient error.
 *
 * `upToken` / `downToken` are passed so we can label each order.
 */
export async function fetchOpenOrders(
  client: ClobClient,
  upToken: string,
  downToken: string,
): Promise<OpenOrder[]> {
  try {
    const raw: any[] = (await client.getOpenOrders({} as any)) ?? [];
    const orders: OpenOrder[] = [];
    for (const o of raw) {
      const asset = String(o.asset_id ?? '');
      const label = asset === upToken ? 'UP' : asset === downToken ? 'DOWN' : '?';
      const rawTs = o.created_at ?? o.createdAt ?? '';
      let createdAt = '';
      if (rawTs) {
        const ms = /^\d+$/.test(String(rawTs))
          ? Number(rawTs) * 1000  // Python parsed as int(raw_ts) and fromtimestamp(secs)
          : Date.parse(String(rawTs).replace('Z', '+00:00'));
        if (Number.isFinite(ms) && ms > 0) {
          createdAt = formatMMDDHHMM(new Date(ms));
        } else {
          createdAt = String(rawTs).slice(0, 16);
        }
      }
      orders.push({
        orderId: String(o.id ?? '').slice(-10),
        label,
        side: String(o.side ?? ''),
        price: Number(o.price ?? 0),
        originalSize: Number(o.original_size ?? 0),
        sizeMatched: Number(o.size_matched ?? 0),
        status: String(o.status ?? ''),
        createdAt,
      });
    }
    return orders;
  } catch (e) {
    if (isTransient(e)) return [];
    throw e;
  }
}

/**
 * Preflight: confirm CLOB transport is reachable. Hits /ok and /time.
 * Returns the server time string on success. Throws on failure.
 */
export async function preflight(): Promise<string> {
  const ok = await fetch(`${CLOB_HOST}/ok`, { signal: AbortSignal.timeout(10000) });
  if (ok.status !== 200) throw new Error(`/ok status ${ok.status}`);
  const t = await fetch(`${CLOB_HOST}/time`, { signal: AbortSignal.timeout(10000) });
  if (t.status !== 200) throw new Error(`/time status ${t.status}`);
  return await t.text();
}

/** Returns true for network blips / 5xx — caller should swallow and retry. */
export function isTransient(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes('status_code=None')) return true;
  if (msg.includes('timed out') || msg.toLowerCase().includes('timeout')) return true;
  for (const code of [500, 502, 503, 504]) {
    if (msg.includes(`status_code=${code}`)) return true;
    if (msg.includes(` ${code} `)) return true;
  }
  return false;
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0. (Possible warning about `as any` on getOpenOrders — the v2 SDK's OpenOrderParams type may require a token_id; passing `{}` is what the Python code does.)

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/clob.ts
git commit -m "feat(ts-server): @polymarket/clob-client-v2 wrapper"
```

---

## Task 11: BotEngine skeleton (state, log, pub/sub, lifecycle)

**Files:**
- Create: `ts-server/src/engine.ts`

- [ ] **Step 1: Create `ts-server/src/engine.ts`**

```ts
import { ClobClient } from '@polymarket/clob-client-v2';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
} from './config.js';
import type { BtcMarket, Position, OpenOrder, PaperPosition } from './models.js';
import type { EngineStateForStrategy, Action } from './strategy.js';
import { SubscriberQueue } from './util/pubsub.js';
import { makeDeferred, type Deferred } from './util/deferred.js';
import {
  toWireMarket, toWirePosition, toWireOpenOrder, mapToObj, mapToEntries,
  type WireEvent, type WireLogEntry, type WireEngineState, type WireStrategy,
} from './wire.js';

// ── EngineState ──────────────────────────────────────────────────────────────
export type EngineState = EngineStateForStrategy & {
  btcPrev: number;
  chainlinkPrice: number;
  chainlinkTs: number;
  spotHistory: Array<[number, number]>;
  spotConnected: boolean;
  polyConnected: boolean;
  clobAuthenticated: boolean;
  targetTs: number;
  balance: number;
  portfolioVal: number;
  positions: Position[];
  openOrders: OpenOrder[];
  paperRealizedPnl: number;
  paperBalance: number;
};

function freshState(): EngineState {
  return {
    btcPrice: 0, btcPrev: 0,
    targetPrice: 0,
    chainlinkPrice: 0, chainlinkTs: 0,
    spotHistory: [],
    spotConnected: false, polyConnected: false, clobAuthenticated: false,
    market: null, targetTs: 0,
    upBids: new Map(), upAsks: new Map(),
    downBids: new Map(), downAsks: new Map(),
    balance: -1, portfolioVal: 0,
    positions: [], openOrders: [],
    last10Prices: [],
    paperUp: null, paperDown: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    paperRealizedPnl: 0,
    paperBalance: STRAT_INITIAL_BALANCE,
  };
}

// ── TickSignal ──────────────────────────────────────────────────────────────
class TickSignal {
  private deferred = makeDeferred<void>();
  wait(): Promise<void> { return this.deferred.promise; }
  set(): void {
    const d = this.deferred;
    this.deferred = makeDeferred<void>();
    d.resolve();
  }
}

// ── BotEngine ───────────────────────────────────────────────────────────────
export class BotEngine {
  static readonly LOG_BUFFER_SIZE = 500;

  readonly state: EngineState = freshState();
  readonly tickSignal = new TickSignal();

  /** Public for worker access. Set after clob-init succeeds. */
  clob: ClobClient | null = null;

  private readonly subscribers: SubscriberQueue<WireEvent>[] = [];
  private readonly logBuffer: WireLogEntry[] = [];
  private startedAt = 0;
  private stopped = false;
  private workerPromises: Promise<void>[] = [];
  private aborter = new AbortController();

  // Order-book coalescer
  private obDirty = false;
  private obTimer: NodeJS.Timeout | null = null;

  // Paper-fill latency dispatch dedupe (per side)
  readonly inFlight: Map<'up' | 'down', Action> = new Map();

  get signal(): AbortSignal { return this.aborter.signal; }
  get isStopped(): boolean { return this.stopped; }
  get uptimeSeconds(): number {
    return this.startedAt ? (Date.now() / 1000) - this.startedAt : 0;
  }

  // ── Logging ────────────────────────────────────────────────────────────────
  log(source: string, msg: string, level: 'info' | 'warn' | 'error' | 'debug' = 'info'): void {
    const ts = Date.now() / 1000;
    const entry: WireLogEntry = { ts, source, level, msg };
    this.logBuffer.push(entry);
    if (this.logBuffer.length > BotEngine.LOG_BUFFER_SIZE) this.logBuffer.shift();
    const hh = String(new Date(ts * 1000).getHours()).padStart(2, '0');
    const mm = String(new Date(ts * 1000).getMinutes()).padStart(2, '0');
    const ss = String(new Date(ts * 1000).getSeconds()).padStart(2, '0');
    process.stdout.write(`[${hh}:${mm}:${ss}] ${source.padStart(9)}  ${msg}\n`);
    this.broadcast({ type: 'log', ts, data: entry });
  }

  recentLogs(): WireLogEntry[] {
    return [...this.logBuffer];
  }

  // ── Pub/sub ────────────────────────────────────────────────────────────────
  subscribe(): SubscriberQueue<WireEvent> {
    const q = new SubscriberQueue<WireEvent>(256);
    this.subscribers.push(q);
    return q;
  }

  unsubscribe(q: SubscriberQueue<WireEvent>): void {
    const i = this.subscribers.indexOf(q);
    if (i >= 0) this.subscribers.splice(i, 1);
    q.close();
  }

  broadcast(event: WireEvent): void {
    for (const q of this.subscribers) q.push(event);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  async start(spawnWorkers: (engine: BotEngine, signal: AbortSignal) => Promise<void>[]): Promise<void> {
    this.startedAt = Date.now() / 1000;
    this.workerPromises = spawnWorkers(this, this.aborter.signal);
    this.log('engine', 'BotEngine started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.aborter.abort();
    if (this.obTimer) { clearTimeout(this.obTimer); this.obTimer = null; }
    const settled = Promise.allSettled(this.workerPromises);
    const timeout = new Promise<void>((res) => setTimeout(res, 5000));
    await Promise.race([settled, timeout]);
    this.broadcast({ type: 'shutdown', ts: Date.now() / 1000, data: {} });
    this.log('engine', 'BotEngine stopped');
  }

  // ── Snapshot ───────────────────────────────────────────────────────────────
  snapshot(): WireEvent {
    const s = this.state;
    const wireState: WireEngineState = {
      btc_price: s.btcPrice, btc_prev: s.btcPrev,
      target_price: s.targetPrice,
      chainlink_price: s.chainlinkPrice, chainlink_ts: s.chainlinkTs,
      spot_history: [...s.spotHistory],
      spot_connected: s.spotConnected,
      poly_connected: s.polyConnected,
      clob_authenticated: s.clobAuthenticated,
      market: s.market ? toWireMarket(s.market) : null,
      target_ts: s.targetTs,
      up_bids:   mapToObj(s.upBids),
      up_asks:   mapToObj(s.upAsks),
      down_bids: mapToObj(s.downBids),
      down_asks: mapToObj(s.downAsks),
      balance: s.balance, portfolio_val: s.portfolioVal,
      positions: s.positions.map(toWirePosition),
      open_orders: s.openOrders.map(toWireOpenOrder),
    };
    const strategy: WireStrategy = {
      enabled: STRAT_ENABLED,
      size_usd: STRAT_SIZE_USD,
      latency_ms: STRAT_LATENCY_MS,
      balance: s.paperBalance,
      realized_pnl: s.paperRealizedPnl,
      has_paper_up:   s.paperUp   !== null,
      has_paper_down: s.paperDown !== null,
    };
    return {
      type: 'snapshot',
      ts: Date.now() / 1000,
      data: { state: wireState, logs: [...this.logBuffer], strategy },
    };
  }

  // ── Connection flags + broadcast helper ────────────────────────────────────
  setSpotConnected(ok: boolean): void {
    if (this.state.spotConnected === ok) return;
    this.state.spotConnected = ok;
    this.broadcastConnection();
  }

  setPolyConnected(ok: boolean): void {
    if (this.state.polyConnected === ok) return;
    this.state.polyConnected = ok;
    this.broadcastConnection();
  }

  setClobAuthenticated(ok: boolean): void {
    if (this.state.clobAuthenticated === ok) return;
    this.state.clobAuthenticated = ok;
    this.broadcastConnection();
  }

  private broadcastConnection(): void {
    this.broadcast({
      type: 'connection',
      ts: Date.now() / 1000,
      data: {
        spot: this.state.spotConnected,
        poly: this.state.polyConnected,
        clob: this.state.clobAuthenticated,
      },
    });
  }

  // Stubs filled in later tasks
  onSpotTick(_price: number): void { /* Task 12 */ }
  capturetargetFromHistory(): void { /* Task 12 */ }
  markOrderBookDirty(): void { /* Task 14 */ }
  broadcastStrategyState(): void { /* Task 13 */ }
  applyPaperAction(_a: Action): void { /* Task 13 */ }
  doPaperFill(_a: Action): void { /* Task 13 */ }
  async onMarketRotation(_m: BtcMarket): Promise<void> { /* Task 15 */ }

  // Exposed for tests
  get _obDirty() { return this.obDirty; }
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/engine.ts
git commit -m "feat(ts-server): BotEngine skeleton — state, log, pub/sub, snapshot, lifecycle"
```

---

## Task 12: Spot tick handling + target capture

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the `onSpotTick` and `capturetargetFromHistory` stubs in `ts-server/src/engine.ts`**

Find the section labeled `// Stubs filled in later tasks` near the end of the class. Replace the `onSpotTick` and `capturetargetFromHistory` stubs with these full implementations:

```ts
  onSpotTick(price: number): void {
    const prev = this.state.btcPrice || price;
    this.state.btcPrev = prev;
    this.state.btcPrice = price;

    const now = Date.now() / 1000;
    this.state.spotHistory.push([now, price]);
    const cutoff = now - 310;
    while (this.state.spotHistory.length && this.state.spotHistory[0][0] < cutoff) {
      this.state.spotHistory.shift();
    }

    // Cold-start / late-rotation fallback: lock in target_price if we've
    // crossed the boundary but didn't capture during rotation.
    if (this.state.targetPrice === 0
        && this.state.targetTs > 0
        && now >= this.state.targetTs) {
      this.capturetargetFromHistory();
    }

    // Strategy v4 state maintenance
    this.state.last10Prices.push(price);
    if (this.state.last10Prices.length > 10) this.state.last10Prices.shift();

    if (this.state.market !== null && this.state.targetPrice > 0) {
      const tp = this.state.targetPrice;
      const gapB = STRAT_CFG.targetGapB;
      if (price >= tp + gapB) {
        if (this.state.btcAboveBandSince === 0) this.state.btcAboveBandSince = now;
      } else {
        this.state.btcAboveBandSince = 0;
      }
      if (price <= tp - gapB) {
        if (this.state.btcBelowBandSince === 0) this.state.btcBelowBandSince = now;
      } else {
        this.state.btcBelowBandSince = 0;
      }
    }
    this.tickSignal.set();

    this.broadcast({
      type: 'btc_tick',
      ts: now,
      data: { price, prev },
    });
  }

  capturetargetFromHistory(): void {
    const targetTs = this.state.targetTs;
    if (!targetTs || this.state.spotHistory.length === 0) return;
    let bestP: number | null = null;
    let bestDelta = Infinity;
    for (const [ts, p] of this.state.spotHistory) {
      const d = Math.abs(ts - targetTs);
      if (d < bestDelta) { bestDelta = d; bestP = p; }
    }
    if (bestP === null) return;
    this.state.targetPrice = bestP;
    const formatted = new Intl.NumberFormat('en-US', {
      style: 'currency', currency: 'USD',
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    }).format(bestP);
    this.log('market', `Target ${formatted} (Binance @ window open, delta ${bestDelta.toFixed(1)}s)`);
    this.broadcast({
      type: 'target',
      ts: Date.now() / 1000,
      data: { price: bestP },
    });
  }

```

- [ ] **Step 2: Update the import in `ts-server/src/engine.ts`**

Find the line `import { STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS, } from './config.js';` and replace with:

```ts
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
  STRAT_CFG,
} from './config.js';
```

- [ ] **Step 3: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 4: Commit**

```bash
git add ts-server/src/engine.ts
git commit -m "feat(ts-server): onSpotTick + spotHistory trim + target capture"
```

---

## Task 13: Paper-fill helpers (TDD)

**Files:**
- Modify: `ts-server/src/engine.ts`
- Create: `ts-server/tests/paper-fill.test.ts`

- [ ] **Step 1: Write the failing tests**

Create `ts-server/tests/paper-fill.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BotEngine } from '../src/engine.js';
import type { Action } from '../src/strategy.js';

describe('doPaperFill', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('BuyUp fills at best ask, decrements balance, sets paperUp', () => {
    eng.state.upAsks = new Map([[0.50, 100], [0.51, 200]]);
    eng.doPaperFill({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperUp!.entryPrice).toBe(0.50);
    expect(eng.state.paperUp!.sizeShares).toBeCloseTo(10.0, 4);
    expect(eng.state.paperUp!.trigger).toBe('strat_a');
    expect(eng.state.paperBalance).toBeCloseTo(45.0, 4);
  });

  it('BuyUp rejected when no asks', () => {
    eng.state.upAsks = new Map();
    eng.doPaperFill({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('SellUp realizes PnL and credits proceeds', () => {
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100], [0.52, 50]]);
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperUp).toBeNull();
    // proceeds = 0.53 * 11.11 = 5.8883; pnl = 0.8883
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.8883, 4);
    expect(eng.state.paperBalance).toBeCloseTo(50.8883, 4);
  });

  it('SellUp skipped when no position', () => {
    eng.state.upBids = new Map([[0.53, 100]]);
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('SellUp rejected when no bids — position held', () => {
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 10, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map();
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('BuyDown + SellDown mirror UP semantics', () => {
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.doPaperFill({ kind: 'BuyDown', trigger: 'strat_b' });
    expect(eng.state.paperDown).not.toBeNull();
    expect(eng.state.paperBalance).toBeCloseTo(45.0, 4);

    eng.state.downBids = new Map([[0.60, 100]]);
    eng.doPaperFill({ kind: 'SellDown', reason: 'take_profit' });
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(1.0, 4);
    expect(eng.state.paperBalance).toBeCloseTo(51.0, 4);
  });
});

describe('applyPaperAction (dispatcher)', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('schedules fill after latency, marks in-flight', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).toBeNull();
    expect(eng.inFlight.has('up')).toBe(true);

    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.inFlight.has('up')).toBe(false);
  });

  it('dedupes per side during latency window', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_b' });  // dropped
    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperUp!.trigger).toBe('strat_a');
    expect(eng.state.paperBalance).toBeCloseTo(45.0, 4);
  });

  it('skips buy when balance insufficient', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.state.paperBalance = 2.0;
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).toBeNull();
    expect(eng.inFlight.has('up')).toBe(false);
    expect(eng.state.paperBalance).toBe(2.0);
  });

  it('up and down dispatch independently', () => {
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.applyPaperAction({ kind: 'BuyUp',   trigger: 'strat_a' });
    eng.applyPaperAction({ kind: 'BuyDown', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperDown).not.toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd ts-server && npx vitest run tests/paper-fill.test.ts`
Expected: FAILS (stubs do nothing).

- [ ] **Step 3: Replace the paper-fill stubs in `ts-server/src/engine.ts`**

In the `// Stubs filled in later tasks` block of `BotEngine`, replace the `broadcastStrategyState`, `applyPaperAction`, and `doPaperFill` stubs with these implementations:

```ts
  broadcastStrategyState(): void {
    this.broadcast({
      type: 'strategy',
      ts: Date.now() / 1000,
      data: {
        enabled: STRAT_ENABLED,
        size_usd: STRAT_SIZE_USD,
        latency_ms: STRAT_LATENCY_MS,
        balance: this.state.paperBalance,
        realized_pnl: this.state.paperRealizedPnl,
        has_paper_up:   this.state.paperUp   !== null,
        has_paper_down: this.state.paperDown !== null,
      },
    });
  }

  applyPaperAction(a: Action): void {
    const side: 'up' | 'down' =
      (a.kind === 'BuyUp' || a.kind === 'SellUp') ? 'up' : 'down';
    if (this.inFlight.has(side)) return;
    if (a.kind === 'BuyUp' || a.kind === 'BuyDown') {
      if (this.state.paperBalance < STRAT_SIZE_USD) {
        const tag = a.trigger;
        this.log('strategy',
          `Paper ${a.kind} skipped: balance $${this.state.paperBalance.toFixed(2)} < ` +
          `entry $${STRAT_SIZE_USD.toFixed(2)} [${tag}]`,
          'warn');
        return;
      }
    }
    this.logSignal(a);
    this.inFlight.set(side, a);
    setTimeout(() => {
      try {
        if (this.stopped) return;
        this.doPaperFill(a);
      } finally {
        this.inFlight.delete(side);
      }
    }, STRAT_LATENCY_MS);
  }

  private logSignal(a: Action): void {
    if (a.kind === 'BuyUp')    this.log('strategy', `Signal: BUY UP [${a.trigger}]`);
    else if (a.kind === 'BuyDown')  this.log('strategy', `Signal: BUY DOWN [${a.trigger}]`);
    else if (a.kind === 'SellUp')   this.log('strategy', `Signal: SELL UP [${a.reason}]`);
    else if (a.kind === 'SellDown') this.log('strategy', `Signal: SELL DOWN [${a.reason}]`);
  }

  doPaperFill(a: Action): void {
    const now = Date.now() / 1000;
    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    if (a.kind === 'BuyUp') {
      if (this.state.upAsks.size === 0) {
        this.log('strategy',
          `Paper BUY UP rejected: no UP asks (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAsk = minKey(this.state.upAsks);
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      this.state.paperUp = {
        side: 'up', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= STRAT_SIZE_USD;
      this.log('strategy',
        `Paper BUY UP @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)}) [${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'BuyDown') {
      if (this.state.downAsks.size === 0) {
        this.log('strategy',
          `Paper BUY DOWN rejected: no DOWN asks (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAsk = minKey(this.state.downAsks);
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      this.state.paperDown = {
        side: 'down', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= STRAT_SIZE_USD;
      this.log('strategy',
        `Paper BUY DOWN @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)}) [${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellUp') {
      const pos = this.state.paperUp;
      if (pos === null || this.state.upBids.size === 0) {
        if (pos !== null) {
          this.log('strategy',
            `Paper SELL UP rejected: no UP bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
            'warn');
        }
        return;
      }
      const bestBid = maxKey(this.state.upBids);
      const proceeds = bestBid * pos.sizeShares;
      const pnl = proceeds - STRAT_SIZE_USD;
      this.state.paperBalance += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperUp = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL UP @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellDown') {
      const pos = this.state.paperDown;
      if (pos === null || this.state.downBids.size === 0) {
        if (pos !== null) {
          this.log('strategy',
            `Paper SELL DOWN rejected: no DOWN bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
            'warn');
        }
        return;
      }
      const bestBid = maxKey(this.state.downBids);
      const proceeds = bestBid * pos.sizeShares;
      const pnl = proceeds - STRAT_SIZE_USD;
      this.state.paperBalance += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperDown = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL DOWN @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }
  }
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd ts-server && npx vitest run tests/paper-fill.test.ts`
Expected: all tests pass.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/engine.ts ts-server/tests/paper-fill.test.ts
git commit -m "feat(ts-server): paper-fill dispatcher + sync fill with TDD"
```

---

## Task 14: Order-book coalescing (TDD)

**Files:**
- Modify: `ts-server/src/engine.ts`
- Create: `ts-server/tests/orderbook-coalesce.test.ts`

- [ ] **Step 1: Write the failing test**

Create `ts-server/tests/orderbook-coalesce.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BotEngine } from '../src/engine.js';

describe('orderbook coalescer', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('collapses a burst of dirty marks into one event', async () => {
    const eng = new BotEngine();
    const q = eng.subscribe();
    eng.state.upBids = new Map([[0.40, 100]]);
    eng.state.upAsks = new Map([[0.45, 100]]);

    eng.markOrderBookDirty();
    vi.advanceTimersByTime(20);
    eng.state.upAsks = new Map([[0.46, 50]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(20);
    eng.state.upAsks = new Map([[0.47, 25]]);
    eng.markOrderBookDirty();

    vi.advanceTimersByTime(150);

    // Drain the queue with real timers so take() promises resolve
    vi.useRealTimers();
    const events: any[] = [];
    while (true) {
      const ev = await Promise.race([
        q.take(),
        new Promise((res) => setTimeout(() => res(null), 30)),
      ]);
      if (ev === null) break;
      events.push(ev);
    }
    const obs = events.filter((e: any) => e.type === 'orderbook');
    expect(obs.length).toBe(1);
    expect(obs[0].data.up_asks).toEqual([[0.47, 25]]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ts-server && npx vitest run tests/orderbook-coalesce.test.ts`
Expected: FAIL (stub does nothing).

- [ ] **Step 3: Replace the `markOrderBookDirty` stub in `ts-server/src/engine.ts`**

Replace the `markOrderBookDirty` stub with:

```ts
  markOrderBookDirty(): void {
    this.obDirty = true;
    if (this.obTimer === null) {
      this.obTimer = setTimeout(() => this.flushOrderBook(), 100);
    }
  }

  private flushOrderBook(): void {
    this.obTimer = null;
    if (!this.obDirty) return;
    this.obDirty = false;
    const s = this.state;
    const minKey = (m: Map<number, number>) => {
      let r = 0, found = false;
      for (const k of m.keys()) { if (!found || k < r) { r = k; found = true; } }
      return found ? r : 0;
    };
    const maxKey = (m: Map<number, number>) => {
      let r = 0, found = false;
      for (const k of m.keys()) { if (!found || k > r) { r = k; found = true; } }
      return found ? r : 0;
    };
    this.broadcast({
      type: 'orderbook',
      ts: Date.now() / 1000,
      data: {
        up_bids:   mapToEntries(s.upBids),
        up_asks:   mapToEntries(s.upAsks),
        down_bids: mapToEntries(s.downBids),
        down_asks: mapToEntries(s.downAsks),
        up_buy:    minKey(s.upAsks),
        up_sell:   maxKey(s.upBids),
        down_buy:  minKey(s.downAsks),
        down_sell: maxKey(s.downBids),
      },
    });
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ts-server && npx vitest run tests/orderbook-coalesce.test.ts`
Expected: 1 test passes.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/engine.ts ts-server/tests/orderbook-coalesce.test.ts
git commit -m "feat(ts-server): 100ms orderbook coalescer with TDD"
```

---

## Task 15: Market rotation handler

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the `onMarketRotation` stub in `ts-server/src/engine.ts`**

```ts
  async onMarketRotation(market: BtcMarket): Promise<void> {
    // Flush held paper positions at the current best bid (held-to-resolution
    // simulation). Sync — no latency wait — because by rotation time the
    // market has already resolved.
    if (this.state.paperUp !== null) {
      this.doPaperFill({ kind: 'SellUp', reason: 'resolution' });
    }
    if (this.state.paperDown !== null) {
      this.doPaperFill({ kind: 'SellDown', reason: 'resolution' });
    }

    // No async mutex needed: JS event loop is single-threaded — the WS
    // workers' next handler runs only after this method's microtasks settle.
    this.state.upBids.clear();
    this.state.upAsks.clear();
    this.state.downBids.clear();
    this.state.downAsks.clear();
    this.state.targetPrice = 0;
    this.state.targetTs = market.endTs - 300;
    // spotHistory intentionally NOT cleared (chart continuity + target lookup).
    this.state.btcAboveBandSince = 0;
    this.state.btcBelowBandSince = 0;
    this.capturetargetFromHistory();
  }
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/engine.ts
git commit -m "feat(ts-server): onMarketRotation — flush positions + reset window state"
```

---

## Task 16: Worker — Binance @trade WS

**Files:**
- Create: `ts-server/src/workers/binance.ts`

- [ ] **Step 1: Create `ts-server/src/workers/binance.ts`**

```ts
import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { BINANCE_WS_URL } from '../config.js';

export async function workerBinance(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.log('binance', 'Connecting…');
  await runWithReconnect({
    url: BINANCE_WS_URL,
    signal,
    onConnected: () => { engine.setSpotConnected(true); engine.log('binance', 'Connected'); },
    onDisconnected: (reason) => {
      engine.setSpotConnected(false);
      engine.log('binance', `Disconnected – ${reason}`, 'warn');
    },
    recvTimeoutMs: 30000,
    onMessage: (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.e !== 'trade') return;
      const price = Number(msg.p);
      if (Number.isFinite(price)) engine.onSpotTick(price);
    },
  });
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/workers/binance.ts
git commit -m "feat(ts-server): Binance @trade WS worker"
```

---

## Task 17: Worker — Polymarket CLOB market WS

**Files:**
- Create: `ts-server/src/workers/poly-ws.ts`

- [ ] **Step 1: Create `ts-server/src/workers/poly-ws.ts`**

```ts
import { WebSocket } from 'ws';
import { BotEngine } from '../engine.js';
import { POLY_WS_URL } from '../config.js';
import { toWireMarket } from '../wire.js';

export async function workerPolyWs(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.log('poly', 'Waiting for market…');
  let currentUpToken = '';
  let retryDelay = 3000;

  while (!signal.aborted) {
    if (!engine.state.market) {
      await sleep(1000, signal);
      continue;
    }
    const market = engine.state.market;
    const upToken = market.upToken;
    const downToken = market.downToken;
    if (upToken === currentUpToken) {
      await sleep(1000, signal);
      continue;
    }
    currentUpToken = upToken;

    engine.state.upBids.clear();
    engine.state.upAsks.clear();
    engine.state.downBids.clear();
    engine.state.downAsks.clear();
    engine.log('poly', 'Subscribing…');

    try {
      await runOnce(engine, signal, [upToken, downToken], () => {
        // Continue running only while market token hasn't rotated again.
        return engine.state.market?.upToken === currentUpToken;
      });
      retryDelay = 3000;
    } catch (e) {
      engine.setPolyConnected(false);
      const msg = e instanceof Error ? e.message : String(e);
      engine.log('poly', `Error – ${msg} (retry in ${(retryDelay / 1000)}s)`, 'warn');
      await sleep(retryDelay, signal);
      retryDelay = Math.min(retryDelay * 2, 60000);
      currentUpToken = '';
    }
  }
}

async function runOnce(
  engine: BotEngine,
  signal: AbortSignal,
  tokens: string[],
  isStillCurrent: () => boolean,
): Promise<void> {
  const ws = new WebSocket(POLY_WS_URL, { handshakeTimeout: 10000 });
  const cleanup = () => { try { ws.terminate(); } catch { /* swallow */ } };
  signal.addEventListener('abort', cleanup, { once: true });

  try {
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    ws.send(JSON.stringify({
      assets_ids: tokens,
      type: 'market',
      initial_dump: true,
      level: 2,
      custom_feature_enabled: true,
    }));
    engine.setPolyConnected(true);
    engine.log('poly', 'Connected');

    let lastRecvAt = Date.now();
    const pinger = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastRecvAt > 12000) ws.send('PING');
    }, 4000);

    await new Promise<void>((res, rej) => {
      const upToken = tokens[0];
      const downToken = tokens[1];
      const tick = setInterval(() => {
        if (!isStillCurrent()) { clearInterval(tick); res(); }
      }, 500);
      ws.on('message', (data) => {
        lastRecvAt = Date.now();
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        if (raw === 'PONG') return;
        let events: any;
        try { events = JSON.parse(raw); } catch { return; }
        if (!Array.isArray(events)) events = [events];
        for (const ev of events) applyEvent(engine, ev, upToken, downToken);
      });
      ws.on('close', () => { clearInterval(tick); rej(new Error('socket closed')); });
      ws.on('error', (e) => { clearInterval(tick); rej(e); });
    });

    clearInterval(pinger);
  } finally {
    signal.removeEventListener('abort', cleanup);
    cleanup();
  }
}

function applyEvent(engine: BotEngine, ev: any, upToken: string, downToken: string): void {
  const asset = String(ev?.asset_id ?? '');
  const isUp   = asset === upToken;
  const isDown = asset === downToken;
  if (!isUp && !isDown) return;
  const etype = String(ev?.event_type ?? '');

  if (etype === 'book') {
    const bids = new Map<number, number>();
    const asks = new Map<number, number>();
    for (const b of (ev.bids ?? [])) {
      const p = Number(b.price), s = Number(b.size);
      if (s > 0) bids.set(p, s);
    }
    for (const a of (ev.asks ?? [])) {
      const p = Number(a.price), s = Number(a.size);
      if (s > 0) asks.set(p, s);
    }
    if (isUp) { engine.state.upBids = bids; engine.state.upAsks = asks; }
    else      { engine.state.downBids = bids; engine.state.downAsks = asks; }
    engine.markOrderBookDirty();

  } else if (etype === 'price_change') {
    const price = Number(ev.price ?? 0);
    const size = Number(ev.size ?? 0);
    const side = String(ev.side ?? '');
    let book: Map<number, number>;
    if (isUp) {
      book = side === 'BUY' ? engine.state.upBids : engine.state.upAsks;
    } else {
      book = side === 'BUY' ? engine.state.downBids : engine.state.downAsks;
    }
    if (size === 0) book.delete(price);
    else book.set(price, size);
    engine.markOrderBookDirty();

  } else if (etype === 'last_trade_price') {
    const lp = Number(ev.price ?? 0);
    const m = engine.state.market;
    if (m && lp > 0) {
      if (isUp) {
        m.upPrice = lp;
        m.downPrice = Math.round((1 - lp) * 10000) / 10000;
      } else {
        m.downPrice = lp;
        m.upPrice = Math.round((1 - lp) * 10000) / 10000;
      }
      engine.broadcast({
        type: 'market',
        ts: Date.now() / 1000,
        data: toWireMarket(m),
      });
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/workers/poly-ws.ts
git commit -m "feat(ts-server): Polymarket CLOB market WS worker"
```

---

## Task 18: Worker — Chainlink live-data WS

**Files:**
- Create: `ts-server/src/workers/chainlink.ts`

- [ ] **Step 1: Create `ts-server/src/workers/chainlink.ts`**

```ts
import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { POLY_LIVE_WS } from '../config.js';

export async function workerChainlink(engine: BotEngine, signal: AbortSignal): Promise<void> {
  const subscribePayload = JSON.stringify({
    action: 'subscribe',
    subscriptions: [{
      topic: 'crypto_prices_chainlink',
      type: '*',
      filters: '{"symbol":"btc/usd"}',
    }],
  });

  await runWithReconnect({
    url: POLY_LIVE_WS,
    signal,
    onOpen: (ws) => { ws.send(subscribePayload); },
    appPing: { intervalMs: 5000, payload: 'PING' },
    onDisconnected: (reason) => engine.log('chainlink', `live error: ${reason}`, 'warn'),
    onMessage: (raw) => {
      if (raw === 'PONG' || raw === 'PING') return;
      let msg: any;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.topic !== 'crypto_prices_chainlink') return;
      const payload = msg.payload ?? {};
      if (String(payload.symbol ?? '').toLowerCase() !== 'btc/usd') return;
      const val = payload.value;
      if (val) {
        const price = Number(val);
        if (!Number.isFinite(price)) return;
        engine.state.chainlinkPrice = price;
        engine.state.chainlinkTs = Date.now() / 1000;
        engine.broadcast({
          type: 'chainlink',
          ts: engine.state.chainlinkTs,
          data: { price },
        });
      }
    },
  });
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/chainlink.ts
git commit -m "feat(ts-server): Chainlink BTC/USD live-data WS worker"
```

---

## Task 19: Worker — market rotation loop

**Files:**
- Create: `ts-server/src/workers/market-loop.ts`

- [ ] **Step 1: Create `ts-server/src/workers/market-loop.ts`**

```ts
import { BotEngine } from '../engine.js';
import { btcSlug } from '../models.js';
import { fetchMarket } from '../api.js';
import { toWireMarket } from '../wire.js';

export async function workerMarketLoop(engine: BotEngine, signal: AbortSignal): Promise<void> {
  let lastSlug = '';
  while (!signal.aborted) {
    const slug = btcSlug();
    const market = await fetchMarket(slug);
    if (market) {
      if (slug !== lastSlug) {
        engine.log('market', slug);
        lastSlug = slug;
        await engine.onMarketRotation(market);
      }
      engine.state.market = market;
      engine.broadcast({
        type: 'market',
        ts: Date.now() / 1000,
        data: toWireMarket(market),
      });
    } else {
      engine.log('market', `Not found: ${slug}`, 'warn');
    }
    await sleep(30000, signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/market-loop.ts
git commit -m "feat(ts-server): 30s market-rotation worker"
```

---

## Task 20: Worker — CLOB client init

**Files:**
- Create: `ts-server/src/workers/clob-init.ts`

- [ ] **Step 1: Create `ts-server/src/workers/clob-init.ts`**

```ts
import { BotEngine } from '../engine.js';
import { PRIVATE_KEY } from '../config.js';
import { authenticateClob, isTransient } from '../clob.js';

export async function workerClobInit(engine: BotEngine, signal: AbortSignal): Promise<void> {
  if (!PRIVATE_KEY) {
    engine.log('clob', 'No PRIVATE_KEY in .env → read-only', 'warn');
    return;
  }
  let delay = 3000;
  let attempt = 0;
  while (!signal.aborted) {
    attempt += 1;
    try {
      const { client } = await authenticateClob();
      engine.clob = client;
      engine.setClobAuthenticated(true);
      engine.log('clob', 'Authenticated ✓');
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!isTransient(e)) {
        engine.log('clob', `Auth failed – ${msg}`, 'error');
        return;
      }
      engine.log('clob', `Auth attempt ${attempt} failed (${msg}); retrying in ${delay/1000}s`, 'warn');
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 60000);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/clob-init.ts
git commit -m "feat(ts-server): CLOB auth worker with transient-error retry"
```

---

## Task 21: Worker — positions/orders/balance refresh

**Files:**
- Create: `ts-server/src/workers/positions-loop.ts`

- [ ] **Step 1: Create `ts-server/src/workers/positions-loop.ts`**

```ts
import { BotEngine } from '../engine.js';
import { WALLET_ADDR } from '../config.js';
import { fetchPositions } from '../api.js';
import { fetchBalance, fetchOpenOrders, isTransient } from '../clob.js';
import { toWirePosition, toWireOpenOrder } from '../wire.js';
import type { Position } from '../models.js';
import { Wallet } from '@ethersproject/wallet';
import { PRIVATE_KEY } from '../config.js';

const FAST_INTERVAL_MS = 2000;
const SLOW_EVERY_N = 5;

export async function workerPositionsLoop(engine: BotEngine, signal: AbortSignal): Promise<void> {
  let counter = 0;
  while (!signal.aborted) {
    await sleep(FAST_INTERVAL_MS, signal);
    if (signal.aborted) return;
    counter += 1;
    const runSlow = (counter % SLOW_EVERY_N) === 0;

    if (engine.clob) {
      try {
        const bal = await fetchBalance(engine.clob);
        if (bal !== null) {
          engine.state.balance = bal;
          engine.broadcast({
            type: 'balance',
            ts: Date.now() / 1000,
            data: { balance: bal, portfolio_val: engine.state.portfolioVal },
          });
        }
      } catch (e) {
        if (!isTransient(e)) {
          const msg = e instanceof Error ? e.message : String(e);
          engine.log('clob', `Balance fetch error: ${msg}`, 'warn');
        }
      }
    }

    if (!runSlow) continue;

    let address = WALLET_ADDR;
    if (!address && PRIVATE_KEY) {
      try { address = await new Wallet(PRIVATE_KEY).getAddress(); }
      catch { /* swallow */ }
    }
    if (address) {
      const positions: Position[] = await fetchPositions(address);
      engine.state.positions = positions;
      const portfolio = positions.reduce((s, p) => s + p.size * p.curPrice, 0);
      engine.state.portfolioVal = portfolio;
      engine.broadcast({
        type: 'positions',
        ts: Date.now() / 1000,
        data: { positions: positions.map(toWirePosition) },
      });
      engine.broadcast({
        type: 'balance',
        ts: Date.now() / 1000,
        data: { balance: engine.state.balance, portfolio_val: portfolio },
      });
    }

    if (engine.clob && engine.state.market) {
      try {
        const orders = await fetchOpenOrders(
          engine.clob,
          engine.state.market.upToken,
          engine.state.market.downToken,
        );
        engine.state.openOrders = orders;
        engine.broadcast({
          type: 'orders',
          ts: Date.now() / 1000,
          data: { orders: orders.map(toWireOpenOrder) },
        });
      } catch (e) {
        if (!isTransient(e)) {
          const msg = e instanceof Error ? e.message : String(e);
          engine.log('clob', `Orders refresh error: ${msg}`, 'warn');
        }
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/positions-loop.ts
git commit -m "feat(ts-server): 2s balance / 10s positions+orders refresh worker"
```

---

## Task 22: Worker — CLOB preflight

**Files:**
- Create: `ts-server/src/workers/preflight.ts`

- [ ] **Step 1: Create `ts-server/src/workers/preflight.ts`**

```ts
import { BotEngine } from '../engine.js';
import { preflight } from '../clob.js';

export async function workerPreflight(engine: BotEngine, signal: AbortSignal): Promise<void> {
  for (let i = 0; i < 60 && !signal.aborted; i++) {
    if (engine.clob) break;
    await sleep(1000, signal);
  }
  if (!engine.clob) {
    engine.log('preflight', 'CLOB never authenticated — skipping', 'warn');
    return;
  }
  try {
    const srvTime = await preflight();
    engine.log('preflight', `CLOB reachable ✓ (server_time=${srvTime.trim()})`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    engine.log('preflight', `CLOB unreachable: ${msg}`, 'error');
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/preflight.ts
git commit -m "feat(ts-server): CLOB reachability preflight worker"
```

---

## Task 23: Worker — strategy evaluator

**Files:**
- Create: `ts-server/src/workers/strategy.ts`

- [ ] **Step 1: Create `ts-server/src/workers/strategy.ts`**

```ts
import { BotEngine } from '../engine.js';
import { computeActions } from '../strategy.js';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_LATENCY_MS, STRAT_CFG,
} from '../config.js';

export async function workerStrategy(engine: BotEngine, signal: AbortSignal): Promise<void> {
  if (!STRAT_ENABLED) {
    engine.log('strategy', 'STRAT_ENABLED=0 — strategy disabled');
    engine.broadcastStrategyState();
    return;
  }
  engine.log(
    'strategy',
    `Paper mode, balance $${engine.state.paperBalance.toFixed(2)}, ` +
    `size $${STRAT_SIZE_USD.toFixed(2)}, latency ${STRAT_LATENCY_MS.toFixed(0)}ms, ` +
    `avg_gap=$${STRAT_CFG.avgGap.toFixed(1)} ` +
    `target_gap_a=$${STRAT_CFG.targetGapA.toFixed(1)} ` +
    `target_gap_b=$${STRAT_CFG.targetGapB.toFixed(1)} ` +
    `sustain=${STRAT_CFG.bSustainSeconds.toFixed(0)}s ` +
    `tp=${STRAT_CFG.takeProfit.toFixed(2)} ` +
    `max_entry=${STRAT_CFG.maxEntryPrice.toFixed(2)} ` +
    `min_t=${STRAT_CFG.minTimeToClose.toFixed(0)}s ` +
    `dead_zone=$${STRAT_CFG.deadZone.toFixed(1)} ` +
    `flush=${STRAT_CFG.flushWindowS.toFixed(0)}s`,
  );
  engine.broadcastStrategyState();

  while (!signal.aborted) {
    await engine.tickSignal.wait();
    if (signal.aborted) return;
    if (engine.state.market === null) continue;
    const actions = computeActions(engine.state, STRAT_CFG, Date.now() / 1000);
    for (const a of actions) engine.applyPaperAction(a);
  }
}
```

- [ ] **Step 2: Commit**

```bash
git add ts-server/src/workers/strategy.ts
git commit -m "feat(ts-server): strategy evaluator worker"
```

---

## Task 24: Spawn all workers from engine.start

**Files:**
- Create: `ts-server/src/workers/index.ts`
- Modify: `ts-server/src/engine.ts` (only the imports — no behavior change)

- [ ] **Step 1: Create `ts-server/src/workers/index.ts`**

```ts
import { BotEngine } from '../engine.js';
import { workerBinance } from './binance.js';
import { workerPolyWs } from './poly-ws.js';
import { workerChainlink } from './chainlink.js';
import { workerMarketLoop } from './market-loop.js';
import { workerClobInit } from './clob-init.js';
import { workerPositionsLoop } from './positions-loop.js';
import { workerPreflight } from './preflight.js';
import { workerStrategy } from './strategy.js';

/**
 * Spawn every worker. Returns the array of promises so engine.stop() can
 * await them all. Each worker handles its own internal reconnect/retry —
 * the promise only settles when the AbortSignal fires (or, rarely, the
 * worker decides to exit, e.g. clob-init with no PRIVATE_KEY).
 */
export function spawnAllWorkers(engine: BotEngine, signal: AbortSignal): Promise<void>[] {
  return [
    workerBinance(engine, signal),
    workerMarketLoop(engine, signal),
    workerChainlink(engine, signal),
    workerPolyWs(engine, signal),
    workerClobInit(engine, signal),
    workerPositionsLoop(engine, signal),
    workerPreflight(engine, signal),
    workerStrategy(engine, signal),
  ];
}
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Run the full vitest suite**

Run: `cd ts-server && npm test`
Expected: all suites pass (models, strategy ~30, paper-fill ~10, orderbook-coalesce 1, pubsub 4).

- [ ] **Step 4: Commit**

```bash
git add ts-server/src/workers/index.ts
git commit -m "feat(ts-server): worker registry — spawnAllWorkers"
```

---

## Task 25: Fastify server with /api/* and /ws

**Files:**
- Create: `ts-server/src/server.ts`

- [ ] **Step 1: Create `ts-server/src/server.ts`**

```ts
import Fastify from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

import { SERVER_HOST, SERVER_PORT } from './config.js';
import { BotEngine } from './engine.js';
import { spawnAllWorkers } from './workers/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const distDir = resolve(__dirname, '../../web/dist');

async function main(): Promise<void> {
  const engine = new BotEngine();
  const fastify = Fastify({ logger: false });

  await fastify.register(fastifyWebsocket);

  fastify.get('/api/health', async () => ({
    ok: true,
    uptime_seconds: engine.uptimeSeconds,
  }));

  fastify.get('/api/state', async () => engine.snapshot());

  fastify.register(async (instance) => {
    instance.get('/ws', { websocket: true }, (connection /*, req */) => {
      // @fastify/websocket v10: connection is a SocketStream wrapping the
      // raw WebSocket at connection.socket.
      const socket = connection.socket;
      const queue = engine.subscribe();
      try { socket.send(JSON.stringify(engine.snapshot())); }
      catch { /* swallow */ }

      let alive = true;
      (async () => {
        try {
          while (alive) {
            const ev = await queue.take();
            if (ev.type === 'shutdown') {
              try { socket.send(JSON.stringify(ev)); } catch {}
              try { socket.close(); } catch {}
              break;
            }
            try { socket.send(JSON.stringify(ev)); }
            catch { break; }
          }
        } catch {
          // queue closed
        } finally {
          engine.unsubscribe(queue);
        }
      })();

      socket.on('close', () => { alive = false; });
      socket.on('error', () => { alive = false; });
    });
  });

  if (existsSync(distDir)) {
    await fastify.register(fastifyStatic, {
      root: distDir,
      prefix: '/',
    });
  } else {
    process.stdout.write(
      `[server] ${distDir} not found — skipping static mount. ` +
      `Run \`cd web && npm run build\` (or \`npm run dev\` in another terminal).\n`,
    );
  }

  fastify.addHook('onClose', async () => { await engine.stop(); });

  // Spawn workers before listen — matches FastAPI lifespan pattern.
  await engine.start(spawnAllWorkers);

  await fastify.listen({ host: SERVER_HOST, port: SERVER_PORT });
  process.stdout.write(`[server] listening on http://${SERVER_HOST}:${SERVER_PORT}\n`);

  const shutdown = async () => {
    try { await fastify.close(); }
    finally { process.exit(0); }
  };
  process.on('SIGINT',  shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  process.stderr.write(`[server] fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
```

- [ ] **Step 2: Verify TS compiles**

Run: `cd ts-server && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Build and confirm output**

Run: `cd ts-server && npm run build && ls dist/`
Expected: produces `dist/server.js`, `dist/engine.js`, and the workers/ subtree.

- [ ] **Step 4: Commit**

```bash
git add ts-server/src/server.ts
git commit -m "feat(ts-server): Fastify server — /api/health, /api/state, /ws, static mount"
```

---

## Task 26: Smoke test the server end-to-end

**Files:**
- None new. Verify everything works together.

- [ ] **Step 1: Start the server**

Run: `cd ts-server && npm run dev`
Expected: stdout shows
```
[HH:MM:SS]    engine  BotEngine started
[HH:MM:SS]  binance  Connecting…
[server] listening on http://127.0.0.1:8000
[HH:MM:SS]  binance  Connected
[HH:MM:SS]    market  btc-updown-5m-XXXXXXXXXX
[HH:MM:SS]      poly  Subscribing…
[HH:MM:SS]      poly  Connected
```
(If `PRIVATE_KEY` is set in `.env`, also `clob  Authenticated ✓` and `preflight  CLOB reachable ✓`.)

- [ ] **Step 2: Hit /api/health**

In a second terminal: `curl http://127.0.0.1:8000/api/health`
Expected: `{"ok":true,"uptime_seconds":<some-number>}`

- [ ] **Step 3: Hit /api/state**

Run: `curl http://127.0.0.1:8000/api/state`
Expected: a JSON blob with `type:"snapshot"`, `data.state.btc_price > 0` (after a tick or two), `data.state.market != null`, and `data.strategy.enabled` reflecting `STRAT_ENABLED`.

- [ ] **Step 4: Connect the frontend**

In a third terminal: `cd web && npm run dev`
Expected: Vite serves on :5173, proxies `/api` and `/ws` to :8000. Open `http://localhost:5173` and verify:
- PriceBar shows BTC price ticking
- PriceChart draws the line
- MarketPanel shows the current 5m slug and UP/DOWN prices
- OrderBook populates with bids/asks
- LogPanel shows incoming log entries
- If `PRIVATE_KEY` set: PositionsTable / OrdersTable / balance display populated

- [ ] **Step 5: Compare snapshot shape against Python (optional but recommended)**

Stop the TS server. Start the Python server: `python ../server.py` (it binds to the same port — only one at a time). Hit `curl http://127.0.0.1:8000/api/state > /tmp/py.json`. Stop Python, start TS again, then `curl http://127.0.0.1:8000/api/state > /tmp/ts.json`. Diff the *key sets*:

```bash
diff <(cd ts-server && python -c "import json,sys;print(sorted(json.load(open('/tmp/py.json'))['data']['state'].keys()))") <(python -c "import json;print(sorted(json.load(open('/tmp/ts.json'))['data']['state'].keys()))")
```

Expected: no diff (key sets identical).

- [ ] **Step 6: Verify graceful shutdown**

Stop the TS server with Ctrl-C. Expected: stdout shows
```
[HH:MM:SS]    engine  BotEngine stopped
```
and the process exits cleanly. No "unhandled rejection" warnings.

- [ ] **Step 7: Commit any fixes**

If steps 1-6 needed code adjustments, commit them with a clear message. If everything worked, skip this step.

---

## Task 27: README and final docs

**Files:**
- Modify: `README.md` (at repo root)
- Create: `ts-server/README.md`

- [ ] **Step 1: Create `ts-server/README.md`**

```markdown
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
```

- [ ] **Step 2: Append a note to the repo-root `README.md`**

Find the top of `README.md` (the project description section). Add this paragraph immediately after the first heading:

```markdown
> **TypeScript backend available.** A wire-compatible Node port lives in [`ts-server/`](./ts-server/) and can run instead of `python server.py` against the same frontend and `.env`. See [`ts-server/README.md`](./ts-server/README.md). The Python implementation in this repo root is the reference.
```

- [ ] **Step 3: Commit**

```bash
git add ts-server/README.md README.md
git commit -m "docs(ts-server): README + repo-root pointer to TS backend"
```

---

## Self-Review

**Spec coverage check (against [`2026-05-25-typescript-port-design.md`](../specs/2026-05-25-typescript-port-design.md)):**

- Module layout § → Tasks 1–10 (scaffolding through clob.ts), 11 (engine skeleton), 16–25 (workers + server). ✓
- EngineState fields § → Task 11 (`freshState()`). ✓
- Eight workers § → one task each, Tasks 16–23. ✓
- Tick event implementation § → Task 11 (`TickSignal` class). ✓
- Pub/sub § → Tasks 6 (`deferred`), 7 (`SubscriberQueue`). ✓
- Paper-fill dispatch § → Task 13 (TDD with full test port). ✓
- Order-book coalescing § → Task 14 (TDD). ✓
- Lifecycle § → Tasks 11 (`start`/`stop`), 24 (`spawnAllWorkers`), 25 (Fastify `onClose` + SIGINT/SIGTERM). ✓
- Wire compatibility rules § → Task 5 (`wire.ts`), enforced via direct broadcasts in workers and snapshot. ✓
- Polymarket CLOB SDK § → Task 10 (`clob.ts`), with `authenticateClob`, `fetchBalance`, `fetchOpenOrders`, `preflight`, `isTransient`. ✓
- REST (Gamma + Data) § → Task 9 (`api.ts`), with the `clobTokenIds`/`outcomePrices` string-decode quirk handled. ✓
- Three WebSockets § → Tasks 8 (`ws-client.ts`), 16/17/18 (per-worker). ✓
- Concurrency notes § → Tasks 15 (rotation comment), 11 (no `asyncio.to_thread` needed). ✓
- Strategy module § → Task 4 (full test port + impl). ✓
- Configuration § → Task 2 (`config.ts` with all env vars). ✓
- Testing scope § → Tasks 3 (models), 4 (strategy), 7 (pubsub), 13 (paper-fill), 14 (orderbook). ✓
- Dev workflow § → Task 1 (package.json scripts), Task 27 (README). ✓

**Placeholder scan:** No "TBD"/"TODO"/"implement later"/"similar to Task N" in any task body. Every code step shows complete code.

**Type consistency check:**
- `EngineState` defined in Task 11 (`engine.ts`) extends `EngineStateForStrategy` from Task 4 (`strategy.ts`) — Task 11 ensures the strategy worker can pass `engine.state` directly to `computeActions`.
- `BtcMarket` / `Position` / `OpenOrder` / `PaperPosition` defined once in Task 3 (`models.ts`), used by Task 4 (strategy), Task 5 (wire), Task 9 (api), Task 10 (clob), Task 11 (engine), Task 17/21 (workers).
- `Action` union defined once in Task 4 (`strategy.ts`), used by Task 11/13 (engine paper-fill), Task 23 (strategy worker).
- `WireEvent` defined once in Task 5 (`wire.ts`), used by Task 11 (engine broadcast), all workers via `engine.broadcast(...)`.
- `SubscriberQueue<WireEvent>` consistent name across Tasks 7, 11, 25.
- `BotEngine` method names consistent: `onSpotTick`, `markOrderBookDirty`, `capturetargetFromHistory`, `applyPaperAction`, `doPaperFill`, `broadcastStrategyState`, `onMarketRotation`, `start`, `stop`, `subscribe`, `unsubscribe`, `broadcast`, `snapshot`, `log`, `setSpotConnected`, `setPolyConnected`, `setClobAuthenticated`. All declared in Task 11 as stubs, then filled in Tasks 12–15. Workers in Tasks 16–23 call these names directly.
- `STRAT_CFG` keys are camelCase (`avgGap`, `targetGapA`, etc.) consistently from Task 2 onwards. Strategy worker (Task 23) and strategy module (Task 4) read the same names.

No inconsistencies found.
