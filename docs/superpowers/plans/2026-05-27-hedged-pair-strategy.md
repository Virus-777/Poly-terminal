# Hedged-Pair Paper Strategy — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the single-leg paper trading strategy in `ts-server/` with a hedged-pair model where every entry buys both a "main" leg (UP or DOWN) and an "opposite" leg at a discount, then exits both together via profit / emergency / resolution.

**Architecture:** Add a `PaperPair` type that owns both legs. Rewrite the `Action` discriminated union to `BuyPair | SellPair`. Replace `state.paperUp + state.paperDown` with `state.paperPair`. Entry triggers (Strategy A/B in `strategy.ts`) keep their existing gates but now return `BuyPair` actions; exits in `engine.checkPaperExits` use main-bid thresholds derived from `STRAT_HEDGE_*` env vars; `onMarketRotation` settles the open pair against the Chainlink price.

**Tech Stack:** TypeScript (ts-server), Node.js, vitest. Frontend: React + Zustand + lightweight-charts (mirror-only changes to the wire shape).

**Commit policy:** The user has instructed *not* to create git commits. The plan therefore omits `git commit` steps. Use `git status` / `git diff` between tasks to checkpoint progress instead.

**Reference spec:** `docs/superpowers/specs/2026-05-27-hedged-pair-strategy-design.md`

---

## File map

| File | Action | Why |
|---|---|---|
| `ts-server/src/config.ts` | Modify | Add 7 hedge env vars; drop `STRAT_TAKE_PROFIT`, `STRAT_MAX_HOLD_S`, `STRAT_FLUSH_WINDOW_S`, `STRAT_LOSS_COOLDOWN_S`, `STRAT_REVERSE_EXIT`. |
| `ts-server/src/models.ts` | Modify | Add `PaperPair`; remove `PaperPosition`. |
| `ts-server/src/strategy.ts` | Modify | New `Action` union; rewrite `computeActions`; update `EngineStateForStrategy`. |
| `ts-server/src/engine.ts` | Modify | Replace `paperUp`/`paperDown` with `paperPair`; rewrite `applyPaperAction`, `doPaperFill`, `checkPaperExits`, `onMarketRotation`, `snapshot`, `broadcastStrategyState`. |
| `ts-server/src/wire.ts` | Modify | New `WireStrategy.paper_pair` field. |
| `ts-server/src/workers/strategy.ts` | Modify | Adjust startup log line to new params. |
| `ts-server/tests/strategy.test.ts` | Rewrite | New action shape + `paperPair` gate. |
| `ts-server/tests/paper-fill.test.ts` | Rewrite | New pair-fill/exit semantics. |
| `web/src/types.ts` | Modify | Mirror wire change. |
| `web/src/store.ts` | Modify | Replace four paper fields with `paperPair`. |
| `web/src/components/PriceBar.tsx` | Modify | `PaperBadge` reads `paperPair`. |

---

## Task 1: Add hedge params to `StratCfg`; remove deprecated fields

**Files:**
- Modify: `ts-server/src/config.ts`

- [ ] **Step 1: Update `StratCfg` type and `STRAT_CFG` literal**

Replace the `StratCfg` type definition (around line 70) and the `STRAT_CFG` literal (around line 85) with:

```ts
export type StratCfg = {
  avgGap: number;
  targetGapA: number;
  targetGapB: number;
  bSustainSeconds: number;
  maxEntryPrice: number;
  minTimeToClose: number;
  minTimeFromOpen: number;
  deadZone: number;
  // Hedge params (all in cents — divided by 100 at the comparison/fill site)
  hedgeOffset: number;
  hedgeDeltaMain: number;
  hedgeDeltaOpp: number;
  hedgeEmergencyMain: number;
  hedgeEmergencyOpp: number;
  hedgeOppFloor: number;
  hedgeOppFloorTrigger: number;
};

export const STRAT_CFG: StratCfg = {
  avgGap:           num('STRAT_AVG_GAP',             5.0),
  targetGapA:       num('STRAT_TARGET_GAP_A',        10.0),
  targetGapB:       num('STRAT_TARGET_GAP_B',        50.0),
  bSustainSeconds:  num('STRAT_B_SUSTAIN_S',         10.0),
  maxEntryPrice:    num('STRAT_MAX_ENTRY_PRICE',     0.90),
  minTimeToClose:   num('STRAT_MIN_TIME_TO_CLOSE_S', 30.0),
  minTimeFromOpen:  num('STRAT_MIN_TIME_FROM_OPEN_S', 30.0),
  deadZone:         num('STRAT_DEAD_ZONE',           10.0),
  hedgeOffset:           num('STRAT_HEDGE_OFFSET',            3),
  hedgeDeltaMain:        num('STRAT_HEDGE_DELTA_MAIN',        15),
  hedgeDeltaOpp:         num('STRAT_HEDGE_DELTA_OPP',         8),
  hedgeEmergencyMain:    num('STRAT_HEDGE_EMERGENCY_MAIN',    51),
  hedgeEmergencyOpp:     num('STRAT_HEDGE_EMERGENCY_OPP',     57),
  hedgeOppFloor:         num('STRAT_HEDGE_OPP_FLOOR',         10),
  hedgeOppFloorTrigger:  num('STRAT_HEDGE_OPP_FLOOR_TRIGGER', 8),
};
```

- [ ] **Step 2: Remove `STRAT_REVERSE_EXIT` export**

Delete the lines:
```ts
export const STRAT_REVERSE_EXIT     = bool1('STRAT_REVERSE_EXIT', '1');
```
And the multi-line comment above it (the block starting `// Reversal exit: when an entry signal fires on the opposite side ...`).

Add a one-line note in its place:
```ts
// Deprecated env vars (ignored if set): STRAT_TAKE_PROFIT, STRAT_FLUSH_WINDOW_S,
// STRAT_MAX_HOLD_S, STRAT_LOSS_COOLDOWN_S, STRAT_REVERSE_EXIT.
```

- [ ] **Step 3: Verify no TypeScript errors in config.ts itself**

Run: `npx tsc --noEmit -p ts-server` from the repo root (or `cd ts-server && npx tsc --noEmit`).

Expected: errors will appear in `engine.ts`, `strategy.ts`, `workers/strategy.ts`, and the test files because they reference the removed fields. These are fixed in later tasks. `config.ts` itself should compile clean.

---

## Task 2: Replace `PaperPosition` with `PaperPair` in models.ts

**Files:**
- Modify: `ts-server/src/models.ts`

- [ ] **Step 1: Delete the `PaperPosition` type (lines 34–40)**

Remove:
```ts
export type PaperPosition = {
  side: 'up' | 'down';
  entryPrice: number;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
};
```

- [ ] **Step 2: Add `PaperPair` in its place**

Insert:
```ts
export type PaperPair = {
  mainSide: 'up' | 'down';
  mainEntryPrice: number;
  oppEntryPrice: number | null;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
};
```

- [ ] **Step 3: Verify the import sites still typecheck (partial)**

`PaperPosition` was imported by `engine.ts` and indirectly via `strategy.ts`. Those will still fail to compile until later tasks. That's expected — leave the errors visible.

---

## Task 3: Rewrite `Action` union and `EngineStateForStrategy` in strategy.ts

**Files:**
- Modify: `ts-server/src/strategy.ts`

- [ ] **Step 1: Replace the `PaperPosition` import**

Top of file:
```ts
import type { BtcMarket, PaperPair } from './models.js';
```

(was: `import type { BtcMarket, PaperPosition } from './models.js';`)

- [ ] **Step 2: Replace the `Action` discriminated union (lines 5–15)**

Replace the existing union with:
```ts
export type Action =
  | { kind: 'BuyPair';  mainSide: 'up' | 'down'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellPair'; reason: 'profit' | 'emergency' | 'resolution' };
```

- [ ] **Step 3: Update `EngineStateForStrategy` (lines 18–31)**

Replace with:
```ts
export type EngineStateForStrategy = {
  btcPrice: number;
  targetPrice: number;
  last10Prices: number[];
  upAsks:   Map<number, number>;
  upBids:   Map<number, number>;
  downAsks: Map<number, number>;
  downBids: Map<number, number>;
  paperPair: PaperPair | null;
  btcAboveBandSince: number;
  btcBelowBandSince: number;
  market: BtcMarket | null;
};
```

(Replaces `paperUp: PaperPosition | null;` and `paperDown: PaperPosition | null;` with `paperPair: PaperPair | null;`.)

---

## Task 4: Rewrite `computeActions` to emit `BuyPair`

**Files:**
- Modify: `ts-server/src/strategy.ts`

- [ ] **Step 1: Update the function body**

Replace the entire `computeActions` body (the `// Strategy A (UP)` through `// Strategy B (DOWN)` blocks). New code:

```ts
export function computeActions(state: EngineStateForStrategy, cfg: StratCfg, now: number): Action[] {
  if (state.market === null) return [];
  if (state.paperPair !== null) return [];      // single-pair invariant

  const actions: Action[] = [];
  const tRemaining = state.market.endTs - now;
  const tFromOpen  = now - (state.market.endTs - 300);
  const btc = state.btcPrice;
  const target = state.targetPrice;
  const inDeadZone = Math.abs(btc - target) < cfg.deadZone;

  const commonGates =
    !inDeadZone
    && tRemaining > cfg.minTimeToClose
    && tFromOpen >= cfg.minTimeFromOpen
    && target > 0.0;

  const last10Prices = state.last10Prices.slice(1);
  const avg10 = last10Prices.length === 10
    ? last10Prices.reduce((s, x) => s + x, 0) / 10
    : 0;

  let pairPending = false;

  // Strategy A (UP)
  if (!pairPending && commonGates && last10Prices.length === 10 && state.upAsks.size > 0) {
    const bestAsk = minKey(state.upAsks);
    if (btc > avg10 + cfg.avgGap
        && avg10 > target + cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      console.log(`Strategy A UP triggered: btc=${btc} avg10=${avg10} delta=${btc - avg10} target=${target} deltaT=${avg10 - target} bestAsk=${bestAsk}`);
      actions.push({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      pairPending = true;
    }
  }

  // Strategy A (DOWN)
  if (!pairPending && commonGates && last10Prices.length === 10 && state.downAsks.size > 0) {
    const bestAsk = minKey(state.downAsks);
    if (btc < avg10 - cfg.avgGap
        && avg10 < target - cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      console.log(`Strategy A DOWN triggered: btc=${btc} avg10=${avg10} delta=${avg10 - btc} target=${target} deltaT=${target - avg10} bestAsk=${bestAsk}`);
      actions.push({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_a' });
      pairPending = true;
    }
  }

  // Strategy B (UP)
  if (!pairPending && commonGates && state.upAsks.size > 0
      && state.btcAboveBandSince > 0
      && now - state.btcAboveBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.upAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_b' });
      pairPending = true;
    }
  }

  // Strategy B (DOWN)
  if (!pairPending && commonGates && state.downAsks.size > 0
      && state.btcBelowBandSince > 0
      && now - state.btcBelowBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.downAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
      pairPending = true;
    }
  }

  return actions;
}
```

Notes:
- A single `pairPending` boolean replaces the old per-side `upPending` / `downPending` flags. Once any side fires, no other variant fires this tick — preserves the existing "A wins over B on same side" priority and also enforces single-pair-at-a-time across sides.
- The `// Exits live in engine.checkPaperExits` comment at the bottom of the old body can stay or be removed.

---

## Task 5: Rewrite `ts-server/tests/strategy.test.ts`

**Files:**
- Rewrite: `ts-server/tests/strategy.test.ts`

- [ ] **Step 1: Replace the entire file**

```ts
import { describe, it, expect } from 'vitest';
import {
  computeActions,
  type EngineStateForStrategy,
  type StratCfg,
} from '../src/strategy.js';
import type { PaperPair } from '../src/models.js';

function defaultCfg(): StratCfg {
  return {
    avgGap: 5.0, targetGapA: 10.0, targetGapB: 50.0,
    bSustainSeconds: 10.0, maxEntryPrice: 0.90,
    minTimeToClose: 30.0, minTimeFromOpen: 30.0, deadZone: 10.0,
    hedgeOffset: 3, hedgeDeltaMain: 15, hedgeDeltaOpp: 8,
    hedgeEmergencyMain: 51, hedgeEmergencyOpp: 57,
    hedgeOppFloor: 10, hedgeOppFloorTrigger: 8,
  };
}

function emptyState(): EngineStateForStrategy {
  return {
    btcPrice: 0, targetPrice: 0,
    last10Prices: [],
    upAsks: new Map(), upBids: new Map(),
    downAsks: new Map(), downBids: new Map(),
    paperPair: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    market: null,
  };
}

function stateForWindow(opts: {
  btc: number; target: number;
  last10?: number[];
  upAsks?: Record<number, number>; upBids?: Record<number, number>;
  downAsks?: Record<number, number>; downBids?: Record<number, number>;
  paperPair?: PaperPair | null;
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
  s.paperPair = opts.paperPair ?? null;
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

function pair(mainSide: 'up' | 'down'): PaperPair {
  return {
    mainSide, mainEntryPrice: 0.50, oppEntryPrice: 0.45,
    sizeShares: 10, entryTs: 999_999, trigger: 'strat_a',
  };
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
      .toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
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

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
      paperPair: pair('up'),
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
      .toEqual([{ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_a' }]);
  });

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
      paperPair: pair('down'),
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
    expect(out).toContainEqual({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_902,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out.some(a => a.kind === 'BuyPair' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
      paperPair: pair('up'),
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyPair' && a.trigger === 'strat_b')).toBe(false);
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
      .toContainEqual({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
  });
});

describe('priority', () => {
  it('A wins over B on the same side (only the A action emitted)', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      last10: Array(10).fill(107_450),
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out).toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
  });

  it('A UP wins over A DOWN when both gates pass on one tick (impossible in practice — just verifying priority)', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
      downAsks: { 0.50: 100 },
    });
    const out = computeActions(s, defaultCfg(), 1_000_000 - 200);
    // Only UP emitted; DOWN's gates wouldn't actually pass with these numbers,
    // but if they did the single-pair invariant means only one wins.
    expect(out).toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
  });
});
```

- [ ] **Step 2: Run the strategy test suite**

Run: `cd ts-server && npx vitest run tests/strategy.test.ts`

Expected: all tests pass.

---

## Task 6: Update `EngineState` in engine.ts

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Update imports**

At the top of the file (around line 15):
```ts
import type { BtcMarket, Position, OpenOrder, PaperPair } from './models.js';
```

(removed: `PaperPosition`; added: `PaperPair`.)

Remove `STRAT_REVERSE_EXIT` from the imports at line 5–8:
```ts
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
  STRAT_CFG, STRAT_FEE_RATE,
} from './config.js';
```

- [ ] **Step 2: Update `EngineState` type (around line 25)**

Replace the `EngineState` type with:
```ts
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
```

(No structural change to this type — it inherits the new `paperPair` field via `EngineStateForStrategy`.)

- [ ] **Step 3: Update `freshState`**

Replace `paperUp: null, paperDown: null,` with `paperPair: null,`. The block becomes:
```ts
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
    paperPair: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    paperRealizedPnl: 0,
    paperBalance: STRAT_INITIAL_BALANCE,
  };
}
```

- [ ] **Step 4: Update `inFlight` map**

Find `readonly inFlight: Map<'up' | 'down', Action> = new Map();` (around line 106). Replace with:
```ts
readonly inFlight: Map<'pair', Action> = new Map();
```

- [ ] **Step 5: Delete `lastLossAt` field**

Remove the line:
```ts
private lastLossAt = 0;
```

And the surrounding comment block (the `// Loss cooldown: ...` block).

---

## Task 7: Rewrite `applyPaperAction`

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the `applyPaperAction` method**

Replace the entire method (currently around lines 486–558) with:

```ts
applyPaperAction(a: Action): void {
  if (this.startedAt > 0 && this.uptimeSeconds < BotEngine.WARMUP_SECONDS) {
    if (!this.warmupLogged) {
      this.warmupLogged = true;
      this.log('strategy',
        `Warmup active: trades blocked for first ${BotEngine.WARMUP_SECONDS}s ` +
        `(${this.uptimeSeconds.toFixed(0)}s elapsed)`,
        'warn');
    }
    return;
  }

  if (this.inFlight.has('pair')) return;

  if (a.kind === 'BuyPair') {
    // Worst-case bound: two legs at $5 notional + fee on each. takerFee maxes
    // at shares × rate × 0.25 = (size/p) × rate × p(1−p) ≤ size × rate, so
    // each leg's fee is capped at STRAT_SIZE_USD × STRAT_FEE_RATE.
    const maxEntryCost = STRAT_SIZE_USD * 2 * (1 + STRAT_FEE_RATE);
    if (this.state.paperBalance < maxEntryCost) {
      this.log('strategy',
        `Paper BuyPair skipped: balance $${this.state.paperBalance.toFixed(2)} < ` +
        `bound $${maxEntryCost.toFixed(2)} [${a.trigger}]`,
        'warn');
      return;
    }
  }

  this.inFlight.set('pair', a);
  setTimeout(() => {
    try {
      if (this.stopped) return;
      this.doPaperFill(a);
    } finally {
      this.inFlight.delete('pair');
    }
  }, STRAT_LATENCY_MS);
}
```

Removed:
- Reversal-exit recursion (no longer applicable; single-pair invariant prevents opposite-side entries while one is held).
- Loss cooldown (no longer applicable).
- Per-side inFlight dedupe (replaced by single 'pair' key).

---

## Task 8: Rewrite `doPaperFill` for `BuyPair`

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the entire `doPaperFill` method**

Replace the whole method (currently around lines 569–743) with:

```ts
doPaperFill(a: Action): void {
  const now = Date.now() / 1000;
  const minKey = (m: Map<number, number>) => {
    let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
  };
  const maxKey = (m: Map<number, number>) => {
    let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
  };
  const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

  if (a.kind === 'BuyPair') {
    const mainAsks = a.mainSide === 'up' ? this.state.upAsks : this.state.downAsks;
    const oppAsks  = a.mainSide === 'up' ? this.state.downAsks : this.state.upAsks;
    if (mainAsks.size === 0) {
      this.log('strategy',
        `Paper BuyPair rejected: no ${a.mainSide.toUpperCase()} asks ` +
        `(${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
        'warn');
      return;
    }
    const bestAskMain = minKey(mainAsks);
    if (bestAskMain > STRAT_CFG.maxEntryPrice) {
      this.log('strategy',
        `Paper BuyPair rejected: ${a.mainSide.toUpperCase()} ask drifted to ${bestAskMain.toFixed(4)} > ` +
        `max ${STRAT_CFG.maxEntryPrice.toFixed(2)} during latency [${a.trigger}]`,
        'warn');
      return;
    }
    const mainEntryPrice = bestAskMain;
    const sizeShares     = STRAT_SIZE_USD / mainEntryPrice;
    const mainFee        = this.takerFee(sizeShares, mainEntryPrice);

    const oppLimitCents = 99 - mainEntryPrice * 100 - STRAT_CFG.hedgeOffset;
    const oppLimit      = clamp(oppLimitCents, 1, 99) / 100;

    let oppEntryPrice: number | null = null;
    let oppCost = 0;
    let oppFee  = 0;
    if (oppAsks.size > 0) {
      const bestAskOpp = minKey(oppAsks);
      if (bestAskOpp <= oppLimit) {
        // Paper-mode assumption: limit order fills at our price, not at bestAskOpp.
        oppEntryPrice = oppLimit;
        oppCost       = sizeShares * oppEntryPrice;
        oppFee        = this.takerFee(sizeShares, oppEntryPrice);
      }
    }

    this.state.paperBalance -= (STRAT_SIZE_USD + mainFee + oppCost + oppFee);
    this.state.paperPair = {
      mainSide: a.mainSide, mainEntryPrice, oppEntryPrice,
      sizeShares, entryTs: now, trigger: a.trigger,
    };
    const oppLabel = oppEntryPrice !== null
      ? `+ opp ${a.mainSide === 'up' ? 'DOWN' : 'UP'} @ ${oppEntryPrice.toFixed(4)} fee $${oppFee.toFixed(4)}`
      : '(opp skipped — ask > limit)';
    this.log('strategy',
      `Paper BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
      `size ${sizeShares.toFixed(2)}sh fee $${mainFee.toFixed(4)} ${oppLabel} ` +
      `[${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
    this.broadcastStrategyState();
    return;
  }

  if (a.kind === 'SellPair') {
    const p = this.state.paperPair;
    if (p === null) return;

    if (a.reason === 'resolution') {
      const ref = this.state.chainlinkPrice > 0 ? this.state.chainlinkPrice : this.state.btcPrice;
      const upWon  = ref > this.state.targetPrice;
      const mainWon = (p.mainSide === 'up') === upWon;
      const oppHeld = p.oppEntryPrice !== null;
      const oppWon  = oppHeld && !mainWon;

      const mainPayout = mainWon ? p.sizeShares : 0;
      const oppPayout  = oppWon  ? p.sizeShares : 0;
      const proceeds   = mainPayout + oppPayout;

      const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
      const buyOppCost = oppHeld ? p.sizeShares * (p.oppEntryPrice as number) : 0;
      const buyOppFee  = oppHeld ? this.takerFee(p.sizeShares, (p.oppEntryPrice as number)) : 0;
      const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
      const pnl = proceeds - totalCost;

      this.state.paperBalance     += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperPair = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SellPair [resolution] main ${p.mainSide.toUpperCase()} ${mainWon ? 'WON' : 'LOST'} ` +
        `(ref ${ref.toFixed(2)} vs target ${this.state.targetPrice.toFixed(2)}) ` +
        `proceeds $${proceeds.toFixed(2)} cost $${totalCost.toFixed(2)} ` +
        `PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    let mainSellPrice: number;
    let oppSellPrice:  number;

    if (a.reason === 'profit') {
      mainSellPrice = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
      const sellMainCents = mainSellPrice * 100;
      const inverseCents  = 100 - sellMainCents;
      const sellOppCents  = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
        ? STRAT_CFG.hedgeOppFloor
        : 100 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeDeltaOpp;
      oppSellPrice = clamp(sellOppCents, 1, 99) / 100;
    } else {
      // emergency
      mainSellPrice = STRAT_CFG.hedgeEmergencyMain / 100;
      oppSellPrice  = STRAT_CFG.hedgeEmergencyOpp  / 100;
    }

    const mainGross = p.sizeShares * mainSellPrice;
    const mainFee   = this.takerFee(p.sizeShares, mainSellPrice);
    let oppGross = 0, oppFee = 0;
    const oppHeld = p.oppEntryPrice !== null;
    if (oppHeld) {
      oppGross = p.sizeShares * oppSellPrice;
      oppFee   = this.takerFee(p.sizeShares, oppSellPrice);
    }
    const proceeds = mainGross - mainFee + oppGross - oppFee;

    const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
    const buyOppCost = oppHeld ? p.sizeShares * (p.oppEntryPrice as number) : 0;
    const buyOppFee  = oppHeld ? this.takerFee(p.sizeShares, (p.oppEntryPrice as number)) : 0;
    const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
    const pnl = proceeds - totalCost;

    this.state.paperBalance     += proceeds;
    this.state.paperRealizedPnl += pnl;
    this.state.paperPair = null;
    const sign = pnl >= 0 ? '+' : '';
    const cum = this.state.paperRealizedPnl;
    const cumSign = cum >= 0 ? '+' : '';
    const oppLogPart = oppHeld
      ? `+ opp @ ${oppSellPrice.toFixed(4)} fee $${oppFee.toFixed(4)}`
      : '(no opp)';
    this.log('strategy',
      `Paper SellPair [${a.reason}] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
      `fee $${mainFee.toFixed(4)} ${oppLogPart} ` +
      `proceeds $${proceeds.toFixed(2)} PnL ${sign}$${pnl.toFixed(2)} ` +
      `cum ${cumSign}$${cum.toFixed(2)} bal $${this.state.paperBalance.toFixed(2)}`);
    this.broadcastStrategyState();
    return;
  }
}
```

The `takerFee` private helper is unchanged.

---

## Task 9: Rewrite `checkPaperExits`

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the entire `checkPaperExits` method**

Replace the existing private method (around lines 415–466) with:

```ts
private checkPaperExits(): void {
  const s = this.state;
  if (s.market === null) return;
  if (s.paperPair === null) return;

  const maxKey = (m: Map<number, number>) => {
    let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
  };

  const p = s.paperPair;
  const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
  if (mainBids.size === 0) return;

  const bestMainBid   = maxKey(mainBids);
  const sellMainLimit = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
  const emergencyMain = STRAT_CFG.hedgeEmergencyMain / 100;

  if (bestMainBid >= sellMainLimit) {
    this.applyPaperAction({ kind: 'SellPair', reason: 'profit' });
  } else if (bestMainBid <= emergencyMain) {
    this.applyPaperAction({ kind: 'SellPair', reason: 'emergency' });
  }
}
```

- [ ] **Step 2: Update `flushOrderBook` (no logic change needed, only verify it still calls `checkPaperExits`)**

Confirm the existing call at the end of `flushOrderBook`:
```ts
this.checkPaperExits();
```

stays as-is.

---

## Task 10: Update `onMarketRotation`

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the pair-flush block at the top of `onMarketRotation`**

Find (around lines 745–754):
```ts
if (this.state.paperUp !== null) {
  this.doPaperFill({ kind: 'SellUp', reason: 'resolution' });
}
if (this.state.paperDown !== null) {
  this.doPaperFill({ kind: 'SellDown', reason: 'resolution' });
}
```

Replace with:
```ts
if (this.state.paperPair !== null) {
  this.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
}
```

Leave the rest of `onMarketRotation` untouched (book clearing, target reset, etc.).

---

## Task 11: Update `snapshot` and `broadcastStrategyState`

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Update `snapshot` — `strategy` field (around lines 240–250)**

Replace the `strategy` object inside `snapshot()` with:
```ts
const strategy: WireStrategy = {
  enabled: STRAT_ENABLED,
  size_usd: STRAT_SIZE_USD,
  latency_ms: STRAT_LATENCY_MS,
  balance: s.paperBalance,
  realized_pnl: s.paperRealizedPnl,
  paper_pair: s.paperPair === null ? null : {
    main_side: s.paperPair.mainSide,
    main_entry_price: s.paperPair.mainEntryPrice,
    opp_entry_price: s.paperPair.oppEntryPrice,
    size_shares: s.paperPair.sizeShares,
    entry_ts: s.paperPair.entryTs,
    trigger: s.paperPair.trigger,
  },
};
```

- [ ] **Step 2: Update `broadcastStrategyState` (around lines 468–484)**

Replace the method body with:
```ts
broadcastStrategyState(): void {
  const p = this.state.paperPair;
  this.broadcast({
    type: 'strategy',
    ts: Date.now() / 1000,
    data: {
      enabled: STRAT_ENABLED,
      size_usd: STRAT_SIZE_USD,
      latency_ms: STRAT_LATENCY_MS,
      balance: this.state.paperBalance,
      realized_pnl: this.state.paperRealizedPnl,
      paper_pair: p === null ? null : {
        main_side: p.mainSide,
        main_entry_price: p.mainEntryPrice,
        opp_entry_price: p.oppEntryPrice,
        size_shares: p.sizeShares,
        entry_ts: p.entryTs,
        trigger: p.trigger,
      },
    },
  });
}
```

---

## Task 12: Update `WireStrategy` in wire.ts

**Files:**
- Modify: `ts-server/src/wire.ts`

- [ ] **Step 1: Replace the `WireStrategy` type (lines 50–62)**

Replace with:
```ts
export type WirePaperPair = {
  main_side: 'up' | 'down';
  main_entry_price: number;
  opp_entry_price: number | null;
  size_shares: number;
  entry_ts: number;
  trigger: 'strat_a' | 'strat_b';
};

export type WireStrategy = {
  enabled: boolean;
  size_usd: number;
  latency_ms: number;
  balance: number;
  realized_pnl: number;
  paper_pair: WirePaperPair | null;
};
```

(The `WireEvent` union references `WireStrategy` by name and does not need changes.)

---

## Task 13: Update workers/strategy.ts startup log

**Files:**
- Modify: `ts-server/src/workers/strategy.ts`

- [ ] **Step 1: Replace the startup log line**

Replace the existing `engine.log('strategy', ...)` call (around lines 13–26) with:
```ts
engine.log(
  'strategy',
  `Paper mode, balance $${engine.state.paperBalance.toFixed(2)}, ` +
  `size $${STRAT_SIZE_USD.toFixed(2)}, latency ${STRAT_LATENCY_MS.toFixed(0)}ms, ` +
  `avg_gap=$${STRAT_CFG.avgGap.toFixed(1)} ` +
  `target_gap_a=$${STRAT_CFG.targetGapA.toFixed(1)} ` +
  `target_gap_b=$${STRAT_CFG.targetGapB.toFixed(1)} ` +
  `sustain=${STRAT_CFG.bSustainSeconds.toFixed(0)}s ` +
  `max_entry=${STRAT_CFG.maxEntryPrice.toFixed(2)} ` +
  `min_t=${STRAT_CFG.minTimeToClose.toFixed(0)}s ` +
  `dead_zone=$${STRAT_CFG.deadZone.toFixed(1)} ` +
  `hedge_offset=${STRAT_CFG.hedgeOffset}c ` +
  `delta_main=${STRAT_CFG.hedgeDeltaMain}c ` +
  `delta_opp=${STRAT_CFG.hedgeDeltaOpp}c ` +
  `emerg_main=${STRAT_CFG.hedgeEmergencyMain}c ` +
  `emerg_opp=${STRAT_CFG.hedgeEmergencyOpp}c ` +
  `opp_floor=${STRAT_CFG.hedgeOppFloor}c@${STRAT_CFG.hedgeOppFloorTrigger}c`,
);
```

- [ ] **Step 2: Verify the file compiles**

Run: `cd ts-server && npx tsc --noEmit`

Expected: no errors in `workers/strategy.ts`, `engine.ts`, `wire.ts`, `strategy.ts`, `config.ts`, `models.ts`. Errors may remain in `tests/paper-fill.test.ts` (fixed in next task).

---

## Task 14: Rewrite `ts-server/tests/paper-fill.test.ts`

**Files:**
- Rewrite: `ts-server/tests/paper-fill.test.ts`

- [ ] **Step 1: Replace the entire file**

```ts
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BotEngine } from '../src/engine.js';
import type { PaperPair } from '../src/models.js';

function setMarket(eng: BotEngine, endTs: number): void {
  eng.state.market = {
    slug: 'btc-updown-5m-test',
    conditionId: '0xc',
    upToken: '0xup',
    downToken: '0xdown',
    endTs,
    upPrice: 0.5, downPrice: 0.5,
  };
}

function existingPair(opts: {
  mainSide: 'up' | 'down';
  mainEntryPrice: number;
  oppEntryPrice: number | null;
  sizeShares: number;
}): PaperPair {
  return {
    mainSide: opts.mainSide,
    mainEntryPrice: opts.mainEntryPrice,
    oppEntryPrice: opts.oppEntryPrice,
    sizeShares: opts.sizeShares,
    entryTs: 1_000_000_000 - 30,
    trigger: 'strat_a',
  };
}

describe('doPaperFill(BuyPair)', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('fills both legs when opp ask <= oppLimit', () => {
    // main UP @ 0.80, oppLimit = (99 - 80 - 3)/100 = 0.16, opp DOWN ask = 0.15
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map([[0.15, 100]]);
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.paperPair!;
    expect(p).not.toBeNull();
    expect(p.mainSide).toBe('up');
    expect(p.mainEntryPrice).toBeCloseTo(0.80, 6);
    expect(p.oppEntryPrice).toBeCloseTo(0.16, 6);     // filled at limit, not at 0.15
    expect(p.sizeShares).toBeCloseTo(6.25, 6);
    // mainFee  = 6.25 * 0.07 * 0.80 * 0.20 = 0.07
    // oppCost  = 6.25 * 0.16 = 1.0
    // oppFee   = 6.25 * 0.07 * 0.16 * 0.84 = 0.0588
    // debit    = 5 + 0.07 + 1.0 + 0.0588 = 6.1288
    // balance  = 50 - 6.1288 = 43.8712
    expect(eng.state.paperBalance).toBeCloseTo(43.8712, 4);
  });

  it('fills main-only when opp ask > oppLimit', () => {
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map([[0.20, 100]]);       // 0.20 > 0.16 → skip
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.paperPair!;
    expect(p.oppEntryPrice).toBeNull();
    // Only main cost + main fee debited
    // mainFee = 6.25 * 0.07 * 0.80 * 0.20 = 0.07
    // balance = 50 - 5 - 0.07 = 44.93
    expect(eng.state.paperBalance).toBeCloseTo(44.93, 4);
  });

  it('fills main-only when opp book is empty', () => {
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map();
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair!.oppEntryPrice).toBeNull();
  });

  it('rejected when main ask is empty', () => {
    eng.state.upAsks = new Map();
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('rejected when main ask > max entry price', () => {
    eng.state.upAsks   = new Map([[0.95, 100]]);       // > STRAT_MAX_ENTRY_PRICE (0.90)
    eng.state.downAsks = new Map([[0.05, 100]]);
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('mirror: BuyPair mainSide=down with main DOWN @ 0.80 and opp UP @ 0.15', () => {
    eng.state.downAsks = new Map([[0.80, 100]]);
    eng.state.upAsks   = new Map([[0.15, 100]]);
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
    const p = eng.state.paperPair!;
    expect(p.mainSide).toBe('down');
    expect(p.mainEntryPrice).toBeCloseTo(0.80, 6);
    expect(p.oppEntryPrice).toBeCloseTo(0.16, 6);
    expect(p.trigger).toBe('strat_b');
  });
});

describe('doPaperFill(SellPair) — profit exit', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('worked example: main UP @ 0.80, opp DOWN @ 0.16 → sells main @ 0.95, opp @ 0.10 (floor)', () => {
    // Direct replay of the spec's profit-exit example.
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;             // post-entry balance
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    // mainSell = 0.80 + 0.15 = 0.95; sellMainCents 95 → inverse 5 < 8 → opp floor 10c
    // mainGross = 6.25 * 0.95 = 5.9375; mainFee = 6.25 * 0.07 * 0.95 * 0.05 = 0.0208
    // oppGross  = 6.25 * 0.10 = 0.625;  oppFee  = 6.25 * 0.07 * 0.10 * 0.90 = 0.0394
    // proceeds  = 5.9375 - 0.0208 + 0.625 - 0.0394 = 6.5023
    // totalCost = 5 + 0.07 + 1.0 + 0.0588 = 6.1288
    // pnl       = 6.5023 - 6.1288 = 0.3735
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.3735, 4);
    expect(eng.state.paperBalance).toBeCloseTo((50 - 6.1288) + 6.5023, 3);
  });

  it('profit exit without floor: main @ 0.60 → sellMain 0.75, sellOpp 0.32', () => {
    // sellMainCents = 75; inverseCents = 25 >= 8 → use natural formula:
    //   100 - 60 - 8 = 32 → sellOpp = 0.32
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.60, oppEntryPrice: 0.36, sizeShares: 5,
    });
    eng.state.paperBalance = 50.0;
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    // Verify PnL is positive (the pair was profitable in this scenario)
    expect(eng.state.paperRealizedPnl).toBeGreaterThan(0);
  });

  it('profit exit with no opp leg: only main contributes to proceeds', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: null, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 5 - 0.07;             // post-entry, main-only
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    // mainGross 5.9375 - mainFee 0.0208 = 5.9167 proceeds (no opp leg)
    // totalCost = 5 + 0.07 = 5.07
    // pnl = 5.9167 - 5.07 = 0.8467
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.8467, 4);
  });
});

describe('doPaperFill(SellPair) — emergency exit', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('worked example: emergency sells main @ 0.51, opp @ 0.57', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.doPaperFill({ kind: 'SellPair', reason: 'emergency' });
    expect(eng.state.paperPair).toBeNull();
    // mainGross 6.25*0.51=3.1875; mainFee 6.25*0.07*0.51*0.49=0.10933
    // oppGross  6.25*0.57=3.5625; oppFee  6.25*0.07*0.57*0.43=0.10723
    // proceeds  = 3.1875 - 0.10933 + 3.5625 - 0.10723 = 6.53344
    // pnl       = 6.53344 - 6.1288 = 0.40464
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.4046, 4);
  });

  it('emergency with no opp leg: main fills at 0.51', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: null, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 5.07;
    eng.doPaperFill({ kind: 'SellPair', reason: 'emergency' });
    expect(eng.state.paperPair).toBeNull();
    // mainGross 3.1875 - mainFee 0.10933 = 3.07817
    // totalCost 5.07; pnl = 3.07817 - 5.07 = -1.9918
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-1.9918, 4);
  });
});

describe('doPaperFill(SellPair) — resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('main UP wins: chainlinkPrice > target → main pays $1/sh, opp $0', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // proceeds = 6.25 (main wins). totalCost = 6.1288. pnl = 0.1212.
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.1212, 4);
  });

  it('main UP loses: chainlinkPrice < target → opp pays $1/sh, main $0', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // proceeds = 6.25 (opp wins). pnl = 6.25 - 6.1288 = 0.1212.
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.1212, 4);
  });

  it('main UP loses with no opp leg: total loss of entry cost', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: null, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 5.07;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    // proceeds = 0. totalCost = 5.07. pnl = -5.07.
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-5.07, 4);
  });

  it('fallback to btcPrice when chainlinkPrice is 0', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.chainlinkPrice = 0;
    eng.state.btcPrice    = 107_300;
    eng.state.targetPrice = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // ref = btcPrice = 107_300 < target → upWon=false → mainSide='down' wins (true===false is false... wait)
    // mainWon = (mainSide==='up') === upWon = ('down'==='up') === false = false===false = true.
    // So main DOWN wins.
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.1212, 4);
  });

  it('does nothing when no pair held', () => {
    eng.state.paperPair = null;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(50.0);
  });
});

describe('applyPaperAction(BuyPair) — latency + dedupe', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('schedules fill after latency, marks pair in-flight', () => {
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map([[0.15, 100]]);
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.inFlight.has('pair')).toBe(true);
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.inFlight.has('pair')).toBe(false);
  });

  it('dedupes during latency window', () => {
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map([[0.15, 100]]);
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });  // dropped
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperPair!.mainSide).toBe('up');
    expect(eng.state.paperPair!.trigger).toBe('strat_a');
  });

  it('skips buy when balance insufficient', () => {
    eng.state.upAsks = new Map([[0.80, 100]]);
    eng.state.paperBalance = 1.0;
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.inFlight.has('pair')).toBe(false);
    expect(eng.state.paperBalance).toBe(1.0);
  });
});

describe('checkPaperExits via flushOrderBook', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000_000_000));
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  function trigger(): void {
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);                // flushOrderBook → checkPaperExits
    vi.advanceTimersByTime(250);                // STRAT_LATENCY_MS → doPaperFill
  }

  it('profit exit fires when main bid >= entry + deltaMain', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.upBids = new Map([[0.95, 100]]);  // exactly at sellMainLimit
    trigger();
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.3735, 4);
  });

  it('profit exit does not fire below threshold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.upBids = new Map([[0.94, 100]]);  // < 0.95
    trigger();
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('emergency exit fires when main bid <= 0.51', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.4046, 4);
  });

  it('no-op zone: bid between 0.51 and 0.94 → hold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.upBids = new Map([[0.70, 100]]);
    trigger();
    expect(eng.state.paperPair).not.toBeNull();
  });

  it('does nothing when no pair held', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.upBids = new Map([[0.99, 100]]);
    trigger();
    expect(eng.state.paperPair).toBeNull();
  });

  it('warmup blocks trades for the first 300s after start', () => {
    setMarket(eng, 1_000_000_000 + 3600);
    (eng as unknown as { startedAt: number }).startedAt = Date.now() / 1000;
    eng.state.upAsks   = new Map([[0.80, 100]]);
    eng.state.downAsks = new Map([[0.15, 100]]);

    vi.advanceTimersByTime(100_000);                  // t=100s — still in warmup
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).toBeNull();

    vi.advanceTimersByTime(201_000);                  // t=301s — past warmup
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
  });
});

describe('onMarketRotation settles the pair via resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('settles main-wins on rotation', async () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    await eng.onMarketRotation({
      slug: 'btc-updown-5m-next', conditionId: '0xd',
      upToken: '0xup2', downToken: '0xdown2',
      endTs: 1_000_000_000 + 300, upPrice: 0.5, downPrice: 0.5,
    });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.1212, 4);
  });
});
```

- [ ] **Step 2: Run the paper-fill test suite**

Run: `cd ts-server && npx vitest run tests/paper-fill.test.ts`

Expected: all tests pass.

---

## Task 15: Update wire-mirror types in web/src/types.ts

**Files:**
- Modify: `web/src/types.ts`

- [ ] **Step 1: Locate the strategy section (around lines 64–67)**

Read [web/src/types.ts](web/src/types.ts) and find the four fields:
```ts
  has_paper_up:   boolean;
  has_paper_down: boolean;
  paper_up_entry_price:   number | null;
  paper_down_entry_price: number | null;
```

- [ ] **Step 2: Replace those four lines**

Replace with:
```ts
  paper_pair: {
    main_side: 'up' | 'down';
    main_entry_price: number;
    opp_entry_price: number | null;
    size_shares: number;
    entry_ts: number;
    trigger: 'strat_a' | 'strat_b';
  } | null;
```

---

## Task 16: Update store.ts to use `paperPair`

**Files:**
- Modify: `web/src/store.ts`

- [ ] **Step 1: Update `StrategyState` shape (around lines 70–73)**

Replace:
```ts
  hasPaperUp:    boolean;
  hasPaperDown:  boolean;
  paperUpEntryPrice:   number | null;
  paperDownEntryPrice: number | null;
```

With:
```ts
  paperPair: {
    mainSide: 'up' | 'down';
    mainEntryPrice: number;
    oppEntryPrice: number | null;
    sizeShares: number;
    entryTs: number;
    trigger: 'strat_a' | 'strat_b';
  } | null;
```

- [ ] **Step 2: Update the initial state (around lines 98–99)**

Replace:
```ts
  hasPaperUp: false, hasPaperDown: false,
  paperUpEntryPrice: null, paperDownEntryPrice: null,
```

With:
```ts
  paperPair: null,
```

- [ ] **Step 3: Update the snapshot handler (around lines 204–207)**

Replace:
```ts
    hasPaperUp:   s.has_paper_up,
    hasPaperDown: s.has_paper_down,
    paperUpEntryPrice:   s.paper_up_entry_price,
    paperDownEntryPrice: s.paper_down_entry_price,
```

With:
```ts
    paperPair: s.paper_pair === null ? null : {
      mainSide:       s.paper_pair.main_side,
      mainEntryPrice: s.paper_pair.main_entry_price,
      oppEntryPrice:  s.paper_pair.opp_entry_price,
      sizeShares:     s.paper_pair.size_shares,
      entryTs:        s.paper_pair.entry_ts,
      trigger:        s.paper_pair.trigger,
    },
```

(Replace `s` with the appropriate snapshot reference — match the existing pattern in the file.)

- [ ] **Step 4: Update the `strategy` event handler (around lines 363–366)**

Replace:
```ts
          hasPaperUp:   ev.data.has_paper_up,
          hasPaperDown: ev.data.has_paper_down,
          paperUpEntryPrice:   ev.data.paper_up_entry_price,
          paperDownEntryPrice: ev.data.paper_down_entry_price,
```

With:
```ts
          paperPair: ev.data.paper_pair === null ? null : {
            mainSide:       ev.data.paper_pair.main_side,
            mainEntryPrice: ev.data.paper_pair.main_entry_price,
            oppEntryPrice:  ev.data.paper_pair.opp_entry_price,
            sizeShares:     ev.data.paper_pair.size_shares,
            entryTs:        ev.data.paper_pair.entry_ts,
            trigger:        ev.data.paper_pair.trigger,
          },
```

---

## Task 17: Update `PaperBadge` in PriceBar.tsx

**Files:**
- Modify: `web/src/components/PriceBar.tsx`

- [ ] **Step 1: Replace the held-labels block (lines 30–45)**

Find:
```tsx
  const heldLabels: string[] = [];
  if (strategy.hasPaperUp) {
    heldLabels.push(
      strategy.paperUpEntryPrice !== null
        ? `UP at ${fmtCents(strategy.paperUpEntryPrice)}`
        : 'UP',
    );
  }
  if (strategy.hasPaperDown) {
    heldLabels.push(
      strategy.paperDownEntryPrice !== null
        ? `DOWN at ${fmtCents(strategy.paperDownEntryPrice)}`
        : 'DOWN',
    );
  }
  const heldText = heldLabels.join(' + ');
```

Replace with:
```tsx
  let heldText = '';
  if (strategy.paperPair) {
    const p = strategy.paperPair;
    const mainLabel = `${p.mainSide.toUpperCase()} at ${fmtCents(p.mainEntryPrice)}`;
    const oppSide   = p.mainSide === 'up' ? 'DOWN' : 'UP';
    const oppLabel  = p.oppEntryPrice !== null
      ? ` + ${oppSide} at ${fmtCents(p.oppEntryPrice)}`
      : '';
    heldText = mainLabel + oppLabel;
  }
```

---

## Task 18: Update web store tests (if they exist)

**Files:**
- Check: `web/src/store.test.ts`

- [ ] **Step 1: Read the existing store test**

Run: `cat web/src/store.test.ts` (or use the Read tool). If it asserts any of `hasPaperUp`, `hasPaperDown`, `paperUpEntryPrice`, `paperDownEntryPrice`, replace those assertions with `paperPair`-based equivalents.

- [ ] **Step 2: If no such assertions exist, skip**

If the existing store test doesn't reach into the strategy fields, no changes are required.

---

## Task 19: Final verification

**Files:** none

- [ ] **Step 1: TypeScript check (server)**

Run: `cd ts-server && npx tsc --noEmit`

Expected: zero errors.

- [ ] **Step 2: Backend tests**

Run: `cd ts-server && npx vitest run`

Expected: all tests pass. Specifically:
- `tests/strategy.test.ts` — new `BuyPair` action shape.
- `tests/paper-fill.test.ts` — pair buy/sell semantics, profit/emergency/resolution exits.
- `tests/orderbook-coalesce.test.ts`, `tests/pubsub.test.ts`, `tests/models.test.ts` — unchanged behavior.

- [ ] **Step 3: TypeScript check (frontend)**

Run: `cd web && npx tsc --noEmit`

Expected: zero errors.

- [ ] **Step 4: Frontend tests**

Run: `cd web && npm test -- --run`

Expected: all tests pass.

- [ ] **Step 5: Frontend build**

Run: `cd web && npm run build`

Expected: build succeeds; `web/dist/` populated.

- [ ] **Step 6: Smoke test (manual)**

Start the server: `cd ts-server && npm run start` (or `npx tsx src/server.ts`). Open the UI; verify `PriceBar` renders without errors (paper badge will show only if `STRAT_ENABLED=1`).

Stop the server.

- [ ] **Step 7: Final status report**

Summarize:
- Which tasks completed
- Any test runs and their results
- Confirmation that no `git commit` was made (per user instruction)
- Files changed (use `git status`)

---

## Self-review

**Spec coverage:** every section of `2026-05-27-hedged-pair-strategy-design.md` maps to a task — types in Tasks 1–2, strategy in Tasks 3–5, engine state in Task 6, dispatcher in Task 7, fills in Task 8, exits in Task 9, rotation in Task 10, snapshot/broadcast in Task 11, wire in Task 12, worker log in Task 13, server tests in Tasks 5/14, frontend in Tasks 15–17, verification in Task 19.

**Placeholder scan:** no `TBD`, no `TODO`, no "implement later", no "similar to Task N". Every code change includes the full snippet.

**Type consistency:** `PaperPair` field names (`mainSide`, `mainEntryPrice`, `oppEntryPrice`, `sizeShares`, `entryTs`, `trigger`) are identical across Task 2 (models.ts), Task 7 (engine.ts), Task 11 (snapshot), Task 16 (store.ts), and Task 17 (PriceBar.tsx). `WirePaperPair` field names (`main_side`, `main_entry_price`, `opp_entry_price`, `size_shares`, `entry_ts`, `trigger`) are consistent in Task 11 (engine snapshot/broadcast), Task 12 (wire.ts), Task 15 (types.ts), Task 16 (store.ts). `Action` union (`{ kind: 'BuyPair', mainSide, trigger }` and `{ kind: 'SellPair', reason }`) is consistent in Tasks 3, 4, 7, 8, 9, 14. `StratCfg` hedge fields (`hedgeOffset`, `hedgeDeltaMain`, `hedgeDeltaOpp`, `hedgeEmergencyMain`, `hedgeEmergencyOpp`, `hedgeOppFloor`, `hedgeOppFloorTrigger`) consistent in Tasks 1, 5, 8, 9, 13.
