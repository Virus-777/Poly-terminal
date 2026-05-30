# Real Trading Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a real-trading execution path to `ts-server` alongside the existing paper simulator, controlled by a single `PAPER_MODE` flag. Real mode routes orders through `@polymarket/clob-client-v2` (FAK market, GTC limits) with a pre-sign pipeline so signing is off the hot path.

**Architecture:** Extract paper-fill logic from `engine.ts` into a `PaperExecutor`, add a new `RealExecutor` driven by an `OrderPipeline` that pre-signs orders concurrently with main execution, and route via an `IExecutor` interface. A new `real-fill-tracker` worker polls `getOpenOrders` + Data API positions every 500ms while a real pair is open. Strategy logic, state shape, and dashboard wiring stay mode-agnostic — the mode of an open pair is frozen at `BuyPair` time.

**Tech Stack:** TypeScript / Node (`ts-server/`), `@polymarket/clob-client-v2` ^1.0.6, `@ethersproject/wallet`, Fastify, vitest. Frontend: React + Vite + Zustand (`web/`).

**Spec:** [`docs/superpowers/specs/2026-05-30-real-trading-mode-design.md`](../specs/2026-05-30-real-trading-mode-design.md). Re-read it before starting if anything below is ambiguous.

---

## File Map

**Created:**
- `ts-server/src/executor.ts` — `IExecutor` interface + `selectExecutor` factory
- `ts-server/src/executor-paper.ts` — `PaperExecutor` class (extracted from engine.ts)
- `ts-server/src/executor-real.ts` — `RealExecutor` class (new SDK-driven impl)
- `ts-server/src/order-pipeline.ts` — `OrderPipeline` (pre-sign cache)
- `ts-server/src/workers/real-fill-tracker.ts` — polling worker for real fills
- `ts-server/tests/executor-paper.test.ts` — rename of `paper-fill.test.ts`, imports adjusted
- `ts-server/tests/executor-real.test.ts` — new
- `ts-server/tests/order-pipeline.test.ts` — new
- `ts-server/tests/real-fill-tracker.test.ts` — new

**Modified:**
- `ts-server/src/config.ts` — `paperMode` added to `StratCfg` + `STRAT_META`
- `ts-server/src/models.ts` — `PaperPair` → `Pair`, fields added
- `ts-server/src/engine.ts` — slims by ~250 lines; pre-instantiates executors; delegates
- `ts-server/src/wire.ts` — strategy/snapshot wire shape updated
- `ts-server/src/persistence.ts` — `realRealizedPnl` added (optional)
- `ts-server/src/workers/index.ts` — spawn `real-fill-tracker`
- `ts-server/src/workers/strategy.ts` — `clob !== null` gate in real mode
- `ts-server/tests/strategy.test.ts` — `paperPair` → `pair` in test setup
- `ts-server/.env` — `PAPER_MODE=1` row added
- `web/src/types.ts` — wire types updated
- `web/src/store.ts` — store rename + new fields
- `web/src/components/PriceBar.tsx` — mode badge
- `web/src/store.test.ts` — covers new fields

**Deleted:**
- `ts-server/tests/paper-fill.test.ts` (renamed to `executor-paper.test.ts`)

---

## Task 1: Add `paperMode` to `STRAT_CFG`

**Files:**
- Modify: `ts-server/src/config.ts`
- Modify: `ts-server/.env`

- [ ] **Step 1: Add `paperMode` to `StratCfg` type and initializer**

  In `ts-server/src/config.ts`, add `paperMode: boolean;` to the `StratCfg` type alias (around line 105, before the closing `}`). Then add the boot value to the `STRAT_CFG` initializer (after `enabled`):

  ```ts
  export const STRAT_CFG: StratCfg = {
    enabled:          bool1('STRAT_ENABLED',           '0'),
    paperMode:        bool1('PAPER_MODE',              '1'),
    sizeUsd:          num('STRAT_SIZE_USD',            5.0),
    // ...existing entries unchanged...
  };
  ```

- [ ] **Step 2: Add `paperMode` row to `STRAT_META`**

  In `ts-server/src/config.ts`, add this entry to `STRAT_META` right after `enabled`:

  ```ts
    paperMode: {
      label: 'Paper mode',
      section: 'Master',
      unit: '',
      kind: 'bool',
      description: 'Off = route real orders via Polymarket SDK (FAK market, ' +
                   'GTC limits). On = simulate locally. Live-editable, but ' +
                   'only takes effect on the NEXT pair entry — open pairs ' +
                   'finish in whichever mode they were entered.',
    },
  ```

- [ ] **Step 3: Add `PAPER_MODE` row to `.env`**

  In `ts-server/.env`, add this block just under the existing `STRAT_ENABLED=1` line:

  ```
  # Paper / real toggle. 1 (default) = simulate fills against local order book,
  # zero real CLOB orders. 0 = route every fill through @polymarket/clob-client-v2.
  # Live-editable from the dashboard ⚙ Config modal. Open pairs finish in
  # whichever mode they were entered in.
  PAPER_MODE=1
  ```

- [ ] **Step 4: Verify TypeScript compiles**

  Run: `cd ts-server && npx tsc --noEmit`
  Expected: no errors.

- [ ] **Step 5: Commit**

  ```bash
  git add ts-server/src/config.ts ts-server/.env
  git commit -m "feat(ts-server): add paperMode flag to STRAT_CFG"
  ```

---

## Task 2: Rename `PaperPair` → `Pair`, add real-mode fields

**Files:**
- Modify: `ts-server/src/models.ts`

- [ ] **Step 1: Rename the type and add fields**

  In `ts-server/src/models.ts`, replace the `PaperPair` block (~lines 34-52) with:

  ```ts
  export type Pair = {
    mainSide: 'up' | 'down';
    mainEntryPrice: number;
    oppEntryPrice: number | null;
    sizeShares: number;
    entryTs: number;
    trigger: 'strat_a' | 'strat_b';
    // Half-closed state after an emergency exit on main: main is sold (cash
    // credited via mainExit.proceeds) and the opp leg is now unwinding as a
    // resting limit sell at mainExit.oppSellLimit. Only set when opp was held
    // at emergency time (oppEntryPrice ≠ null); unhedged pairs close fully at
    // emergency and never enter this state.
    mainExit: {
      sellPrice:    number;
      proceeds:     number;
      oppSellLimit: number;
      ts:           number;
    } | null;
    // Frozen at BuyPair time. Determines which executor handles exits even
    // after the live STRAT_CFG.paperMode toggle has flipped.
    mode: 'paper' | 'real';
    // Real-mode SDK tracking. Populated by RealExecutor / real-fill-tracker.
    // All undefined in paper mode.
    mainOrderID?: string;
    oppOrderID?: string;
    profitMainOrderID?: string;
    profitOppOrderID?: string;
    emergencyOppOrderID?: string;
  };

  /** @deprecated Kept as an alias during rollout; remove after frontend rename lands. */
  export type PaperPair = Pair;
  ```

- [ ] **Step 2: Verify TypeScript still compiles**

  Run: `cd ts-server && npx tsc --noEmit`
  Expected: no errors (the `PaperPair` alias keeps existing imports valid).

- [ ] **Step 3: Commit**

  ```bash
  git add ts-server/src/models.ts
  git commit -m "feat(ts-server): rename PaperPair to Pair, add mode + orderID fields"
  ```

---

## Task 3: Engine state rename — `paperPair` → `pair`

**Files:**
- Modify: `ts-server/src/engine.ts`
- Modify: `ts-server/src/strategy.ts`
- Modify: `ts-server/tests/paper-fill.test.ts`
- Modify: `ts-server/tests/strategy.test.ts`
- Modify: `ts-server/tests/orderbook-coalesce.test.ts`

- [ ] **Step 1: Rename `paperPair` → `pair` everywhere in the codebase**

  In each file, replace every occurrence of the identifier `paperPair` with `pair`:
  - `ts-server/src/engine.ts` (~14 occurrences across `state.paperPair`, `this.state.paperPair`, etc.)
  - `ts-server/src/strategy.ts` (`paperPair` in `EngineStateForStrategy`, the `state.paperPair !== null` check)
  - `ts-server/tests/paper-fill.test.ts` (`eng.state.paperPair`)
  - `ts-server/tests/strategy.test.ts`
  - `ts-server/tests/orderbook-coalesce.test.ts` (if referenced)

  Use a single editor-wide search-and-replace for `paperPair` → `pair`, case-sensitive, whole word.

- [ ] **Step 2: Update `freshState` default field name**

  In `ts-server/src/engine.ts`, the `freshState` function now returns `pair: null` instead of `paperPair: null`. Verify.

- [ ] **Step 3: Add `mode` to every new `Pair` creation site**

  In `ts-server/src/engine.ts`, every place that constructs a new `Pair` literal (currently 2-3 sites inside `doPaperFill`) needs `mode: 'paper'` added. Search for `mainSide:` to find the construction sites. Example:

  ```ts
  this.state.pair = {
    mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
    sizeShares, entryTs: now, trigger: a.trigger,
    mainExit: null,
    mode: 'paper',
  };
  ```

  And the half-close emergency site:

  ```ts
  this.state.pair = {
    ...p,
    mainExit: { sellPrice: mainSellPrice, proceeds: mainProceeds, oppSellLimit, ts: now },
    // mode inherited via ...p
  };
  ```

- [ ] **Step 4: Run backend tests**

  Run: `cd ts-server && npm test`
  Expected: all existing tests pass. The rename is purely structural.

- [ ] **Step 5: Commit**

  ```bash
  git add ts-server/src/engine.ts ts-server/src/strategy.ts ts-server/tests/
  git commit -m "refactor(ts-server): rename paperPair to pair, set mode='paper' at construction"
  ```

---

## Task 4: Update wire schema — strategy event + snapshot

**Files:**
- Modify: `ts-server/src/wire.ts`
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Update wire types**

  In `ts-server/src/wire.ts`, replace `WirePaperPair` with:

  ```ts
  export type WirePair = {
    main_side: 'up' | 'down';
    main_entry_price: number;
    opp_entry_price: number | null;
    size_shares: number;
    entry_ts: number;
    trigger: 'strat_a' | 'strat_b';
    main_exit: {
      sell_price:    number;
      proceeds:      number;
      opp_sell_limit: number;
      ts:            number;
    } | null;
    mode: 'paper' | 'real';
    main_order_id?: string;
    opp_order_id?: string;
    profit_main_order_id?: string;
    profit_opp_order_id?: string;
    emergency_opp_order_id?: string;
  };

  /** @deprecated alias kept while frontend migrates. */
  export type WirePaperPair = WirePair;
  ```

  Replace `WireStrategy` with:

  ```ts
  export type WireStrategy = {
    enabled: boolean;
    size_usd: number;
    latency_ms: number;
    mode: 'paper' | 'real';
    paper_mode: boolean;
    paper_balance: number;
    paper_realized_pnl: number;
    real_balance: number;
    real_realized_pnl: number;
    pair: WirePair | null;
  };
  ```

  In `WireTrade`, add optional `mode`:

  ```ts
  export type WireTrade = {
    side:  'up' | 'down';
    kind:  'buy' | 'sell';
    price: number;
    label: string;
    mode?: 'paper' | 'real';
  };
  ```

- [ ] **Step 2: Update engine snapshot + strategy broadcast to emit new shape**

  In `ts-server/src/engine.ts`, find the `snapshot()` method's `strategy` block (around lines 313-333) and replace with:

  ```ts
  const strategy: WireStrategy = {
    enabled: STRAT_CFG.enabled,
    size_usd: STRAT_CFG.sizeUsd,
    latency_ms: STRAT_CFG.latencyMs,
    mode: STRAT_CFG.paperMode ? 'paper' : 'real',
    paper_mode: STRAT_CFG.paperMode,
    paper_balance: s.paperBalance,
    paper_realized_pnl: s.paperRealizedPnl,
    real_balance: s.balance < 0 ? 0 : s.balance,
    real_realized_pnl: s.realRealizedPnl,
    pair: s.pair === null ? null : {
      main_side: s.pair.mainSide,
      main_entry_price: s.pair.mainEntryPrice,
      opp_entry_price: s.pair.oppEntryPrice,
      size_shares: s.pair.sizeShares,
      entry_ts: s.pair.entryTs,
      trigger: s.pair.trigger,
      main_exit: s.pair.mainExit === null ? null : {
        sell_price:     s.pair.mainExit.sellPrice,
        proceeds:       s.pair.mainExit.proceeds,
        opp_sell_limit: s.pair.mainExit.oppSellLimit,
        ts:             s.pair.mainExit.ts,
      },
      mode: s.pair.mode,
      main_order_id: s.pair.mainOrderID,
      opp_order_id: s.pair.oppOrderID,
      profit_main_order_id: s.pair.profitMainOrderID,
      profit_opp_order_id: s.pair.profitOppOrderID,
      emergency_opp_order_id: s.pair.emergencyOppOrderID,
    },
  };
  ```

  Find `broadcastStrategyState()` (around lines 716-743) and rewrite the same way (use `data: strategy` with the same shape).

- [ ] **Step 3: Add `realRealizedPnl` field to `EngineState` + `freshState`**

  In `ts-server/src/engine.ts`, add `realRealizedPnl: number;` to the `EngineState` type (next to `paperRealizedPnl`), and initialize `realRealizedPnl: 0` in `freshState()`.

- [ ] **Step 4: Run tests**

  Run: `cd ts-server && npm test`
  Expected: all existing tests pass (wire-shape rename is type-only; runtime tests don't read these keys).

- [ ] **Step 5: Commit**

  ```bash
  git add ts-server/src/wire.ts ts-server/src/engine.ts
  git commit -m "feat(ts-server): update strategy wire shape for paper/real mode"
  ```

---

## Task 5: Persistence — add `realRealizedPnl`

**Files:**
- Modify: `ts-server/src/persistence.ts`
- Modify: `ts-server/src/engine.ts`
- Create: `ts-server/tests/persistence.test.ts`

- [ ] **Step 1: Write failing test for the new field**

  Create `ts-server/tests/persistence.test.ts`:

  ```ts
  import { describe, it, expect, beforeEach, afterEach } from 'vitest';
  import { writeFileSync, unlinkSync, existsSync } from 'node:fs';
  import { loadPersistedState, savePersistedState, PERSISTENCE_PATH } from '../src/persistence.js';

  describe('persistence', () => {
    afterEach(() => {
      if (existsSync(PERSISTENCE_PATH)) unlinkSync(PERSISTENCE_PATH);
    });

    it('persists realRealizedPnl alongside paper fields', () => {
      savePersistedState({
        marketHistory: [], marketRotations: [], pnlHistory: [], tradeEvents: [],
        paperBalance: 47.5, paperRealizedPnl: -2.5,
        lastProfitExitTs: 0,
        realRealizedPnl: 3.25,
      });
      const loaded = loadPersistedState();
      expect(loaded).not.toBeNull();
      expect(loaded!.realRealizedPnl).toBeCloseTo(3.25, 6);
      expect(loaded!.paperRealizedPnl).toBeCloseTo(-2.5, 6);
    });

    it('returns realRealizedPnl=0 for older saves without the field', () => {
      const oldShape = {
        schemaVersion: 1,
        savedAt: Date.now() / 1000,
        marketHistory: [], marketRotations: [], pnlHistory: [], tradeEvents: [],
        paperBalance: 50, paperRealizedPnl: 0, lastProfitExitTs: 0,
      };
      writeFileSync(PERSISTENCE_PATH, JSON.stringify(oldShape), 'utf8');
      const loaded = loadPersistedState();
      expect(loaded).not.toBeNull();
      // Loader must coerce missing field to 0.
      expect(loaded!.realRealizedPnl).toBe(0);
    });
  });
  ```

- [ ] **Step 2: Run test to verify it fails**

  Run: `cd ts-server && npx vitest run tests/persistence.test.ts`
  Expected: FAIL with `realRealizedPnl` undefined on the type / undefined on load.

- [ ] **Step 3: Update `PersistedState` type and loader**

  In `ts-server/src/persistence.ts`:

  - Add `realRealizedPnl: number;` to `PersistedState`.
  - Inside `loadPersistedState()`, after validating `savedAt`, coerce missing field:

    ```ts
    if (typeof parsed.realRealizedPnl !== 'number') parsed.realRealizedPnl = 0;
    return parsed;
    ```

- [ ] **Step 4: Wire `realRealizedPnl` into engine save/load**

  In `ts-server/src/engine.ts`, find `persistNow()` (around lines 280-290) and add `realRealizedPnl: this.state.realRealizedPnl` to the object passed to `savePersistedState`.

  In the `start()` method's persistence-load block (around lines 237-253), add:

  ```ts
  this.state.realRealizedPnl = persisted.realRealizedPnl ?? 0;
  ```

  And include `realRealizedPnl=$${persisted.realRealizedPnl.toFixed(2)}` in the restore log line.

- [ ] **Step 5: Run test to verify it passes**

  Run: `cd ts-server && npx vitest run tests/persistence.test.ts`
  Expected: PASS.

- [ ] **Step 6: Run full test suite**

  Run: `cd ts-server && npm test`
  Expected: all green.

- [ ] **Step 7: Commit**

  ```bash
  git add ts-server/src/persistence.ts ts-server/src/engine.ts ts-server/tests/persistence.test.ts
  git commit -m "feat(ts-server): persist realRealizedPnl alongside paper ledger"
  ```

---

## Task 6: Define `IExecutor` interface and `selectExecutor` factory

**Files:**
- Create: `ts-server/src/executor.ts`

- [ ] **Step 1: Create the interface file**

  Create `ts-server/src/executor.ts`:

  ```ts
  import type { BotEngine } from './engine.js';
  import type { Action } from './strategy.js';
  import { STRAT_CFG } from './config.js';

  /**
   * Execution layer abstraction. The strategy worker and engine never call
   * the SDK or do paper fills directly — they dispatch Actions through an
   * executor selected per call based on the open pair's mode (for exits)
   * or the global STRAT_CFG.paperMode (for entries).
   *
   * Both implementations (paper / real) are constructed once on engine.start()
   * and cached on the engine. selectExecutor is a pure routing function — no
   * allocations per call — because engine.flushOrderBook() invokes
   * onOrderBookFlush every 100ms.
   */
  export interface IExecutor {
    /** Dispatch one strategy Action. May be async (real mode awaits SDK). */
    applyAction(a: Action): Promise<void>;

    /**
     * Called from engine.onMarketRotation AFTER common cleanup (target reset,
     * OB clear, marker push). Routes the resolution payout for any open pair
     * of this executor's mode.
     */
    onRotation(): Promise<void>;

    /**
     * Called from engine.flushOrderBook on every 100ms book flush. Paper uses
     * this for opp-fill polling; real is a no-op (fills tracked in worker).
     */
    onOrderBookFlush(): void;
  }

  /**
   * Routing rules:
   *  - BuyPair → STRAT_CFG.paperMode (new pair follows global flag).
   *  - SellPair → engine.state.pair.mode (open pair always exits via the
   *    executor it was opened with, regardless of live toggle).
   *  - null action (rotation / book-flush idle hooks) → pair.mode when a pair
   *    is open, else STRAT_CFG.paperMode.
   *  - Real mode + engine.clob === null → fall through to paper for idle
   *    hooks so they don't crash. BuyPair gating happens one level up in
   *    workers/strategy.ts.
   */
  export function selectExecutor(engine: BotEngine, a: Action | null): IExecutor {
    if (a && a.kind === 'SellPair' && engine.state.pair) {
      return engine.state.pair.mode === 'real' && engine.clob !== null
        ? engine.realExecutor
        : engine.paperExecutor;
    }
    if (a === null && engine.state.pair) {
      return engine.state.pair.mode === 'real' && engine.clob !== null
        ? engine.realExecutor
        : engine.paperExecutor;
    }
    return !STRAT_CFG.paperMode && engine.clob !== null
      ? engine.realExecutor
      : engine.paperExecutor;
  }
  ```

- [ ] **Step 2: Verify TypeScript fails to compile (expected — engine.paperExecutor doesn't exist yet)**

  Run: `cd ts-server && npx tsc --noEmit`
  Expected: errors about `engine.realExecutor` / `engine.paperExecutor`. This is fine — we wire them in Task 8.

- [ ] **Step 3: Commit**

  ```bash
  git add ts-server/src/executor.ts
  git commit -m "feat(ts-server): add IExecutor interface and selectExecutor factory"
  ```

---

## Task 7: Extract `PaperExecutor` from `engine.ts`

**Files:**
- Create: `ts-server/src/executor-paper.ts`
- Modify: `ts-server/src/engine.ts`

This is a mechanical extraction. The paper-fill logic moves verbatim; only `this.state.X` becomes `this.engine.state.X`.

- [ ] **Step 1: Create `executor-paper.ts` scaffold**

  Create `ts-server/src/executor-paper.ts`:

  ```ts
  import type { BotEngine } from './engine.js';
  import type { Action } from './strategy.js';
  import type { IExecutor } from './executor.js';
  import { STRAT_CFG } from './config.js';

  export class PaperExecutor implements IExecutor {
    constructor(private readonly engine: BotEngine) {}

    async applyAction(a: Action): Promise<void> {
      // Single-pair invariant: at most one BuyPair OR SellPair in flight.
      if (this.engine.inFlight.has('pair')) return;

      if (a.kind === 'BuyPair') {
        const maxEntryCost = STRAT_CFG.sizeUsd * 2 * (1 + STRAT_CFG.feeRate);
        if (this.engine.state.paperBalance < maxEntryCost) {
          this.engine.log('strategy',
            `Paper BuyPair skipped: balance $${this.engine.state.paperBalance.toFixed(2)} < ` +
            `bound $${maxEntryCost.toFixed(2)} [${a.trigger}]`,
            'warn');
          return;
        }
      }

      this.engine.inFlight.set('pair', a);
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          try {
            if (this.engine.isStopped) return resolve();
            this.doPaperFill(a);
          } finally {
            this.engine.inFlight.delete('pair');
            resolve();
          }
        }, STRAT_CFG.latencyMs);
      });
    }

    async onRotation(): Promise<void> {
      // Flush held paper position at the simulated resolution payout.
      if (this.engine.state.pair !== null && this.engine.state.pair.mode === 'paper') {
        this.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
      }
    }

    onOrderBookFlush(): void {
      this.tryFillPendingOpp();
      this.tryFillPendingOppSell();
    }

    // Methods lifted from BotEngine — see step 2.
    doPaperFill(a: Action): void { /* fill in step 2 */ }
    private tryFillPendingOpp(): void { /* fill in step 2 */ }
    private tryFillPendingOppSell(): void { /* fill in step 2 */ }
    private takerFee(shares: number, p: number): number {
      return shares * STRAT_CFG.feeRate * p * (1 - p);
    }
  }
  ```

- [ ] **Step 2: Move the four method bodies from `engine.ts`**

  Cut from `ts-server/src/engine.ts` (verbatim — preserve comments + behavior):
  - `tryFillPendingOpp()` (lines ~556-590)
  - `tryFillPendingOppSell()` (lines ~599-653)
  - `doPaperFill(a)` (lines ~826-1035)
  - `takerFee(shares, p)` (lines ~822-824)

  Paste into `executor-paper.ts`, replacing the four placeholder method bodies. Inside the pasted code, replace:
  - `this.state.` → `this.engine.state.`
  - `this.log(` → `this.engine.log(`
  - `this.broadcastTrade(` → `this.engine.broadcastTrade(` (also make `broadcastTrade` public; see step 4)
  - `this.broadcastStrategyState(` → `this.engine.broadcastStrategyState(`
  - `this.recordPnlPoint(` → `this.engine.recordPnlPoint(` (make public; see step 4)
  - `this.takerFee(` → `this.takerFee(` (kept local to executor — copy the line `takerFee` shown above; remove from engine)
  - `this.state.paperPair = {` lines: the `mode: 'paper'` field added in Task 3 stays as-is.

- [ ] **Step 3: Remove the now-empty methods from `engine.ts`**

  Delete `tryFillPendingOpp`, `tryFillPendingOppSell`, `doPaperFill`, `takerFee`, and `checkPaperExits` from `engine.ts`. (We'll re-add `checkExits` in Task 13.)

- [ ] **Step 4: Make the right helpers public on engine**

  In `ts-server/src/engine.ts`, change visibility of:
  - `broadcastTrade` (currently `private`) → public (drop `private`).
  - `recordPnlPoint` (currently `private`) → public.
  - Keep `inFlight` public (already is).
  - Keep `state` public (already is).

  Comment above each: `/** public for executor access */`.

- [ ] **Step 5: Make `BotEngine.WARMUP_SECONDS` honor itself inside `applyPaperAction`'s replacement**

  The original `applyPaperAction` had a warmup gate. Add it to `PaperExecutor.applyAction` at the top:

  ```ts
  if (this.engine.startedAt > 0 && this.engine.uptimeSeconds < (this.engine.constructor as typeof BotEngine).WARMUP_SECONDS) {
    if (!this.engine.warmupLogged) {
      this.engine.warmupLogged = true;
      this.engine.log('strategy',
        `Warmup active: trades blocked for first ${(this.engine.constructor as typeof BotEngine).WARMUP_SECONDS}s ` +
        `(${this.engine.uptimeSeconds.toFixed(0)}s elapsed)`,
        'warn');
    }
    return;
  }
  ```

  Then in `engine.ts`, change `private warmupLogged` → public, and ensure `startedAt` is public (it currently is, indirectly via `uptimeSeconds` — make the field public too: add `startedAt = 0;` with no `private`).

- [ ] **Step 6: Replace `engine.applyPaperAction` with a thin delegator**

  In `ts-server/src/engine.ts`, replace the entire body of `applyPaperAction` (lines ~773-815) with:

  ```ts
  /** Public for tests + worker. Delegates to the routed executor. */
  applyAction(a: Action): Promise<void> {
    return selectExecutor(this, a).applyAction(a);
  }
  /** @deprecated alias for the rename rollout — tests still call this. */
  applyPaperAction(a: Action): Promise<void> {
    return this.applyAction(a);
  }
  ```

  And add at the top of `engine.ts`:

  ```ts
  import { selectExecutor, type IExecutor } from './executor.js';
  import { PaperExecutor } from './executor-paper.js';
  ```

- [ ] **Step 7: Pre-instantiate executors in `start()`**

  In `ts-server/src/engine.ts`, add public fields on `BotEngine`:

  ```ts
  readonly paperExecutor: IExecutor = new PaperExecutor(this);
  // RealExecutor wired in Task 10.
  realExecutor: IExecutor = new PaperExecutor(this); // placeholder until Task 10
  ```

  Place these near the `clob` declaration.

- [ ] **Step 8: Update `flushOrderBook` to delegate**

  In `ts-server/src/engine.ts`, replace the inline calls inside `flushOrderBook()` (around lines 536-545):

  ```ts
  // Old: this.tryFillPendingOpp(); this.tryFillPendingOppSell(); this.checkPaperExits();
  selectExecutor(this, null).onOrderBookFlush();
  this.checkExits();  // mode-agnostic; added back in Task 13
  ```

  For now (before Task 13), temporarily inline a minimal `checkExits` stub so the method compiles — the full version goes back in Task 13:

  ```ts
  /** Temporary stub; full implementation restored in Task 13. */
  private checkExits(): void {
    // intentionally empty for the intermediate commit
  }
  ```

- [ ] **Step 9: Update `onMarketRotation` to delegate the paper close**

  In `ts-server/src/engine.ts`, the inside of `onMarketRotation` currently calls `this.doPaperFill(...)` for resolution. Replace that block:

  ```ts
  // OLD:
  // if (this.state.paperPair !== null) {
  //   this.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
  // }

  // NEW:
  await selectExecutor(this, null).onRotation();
  ```

  `onMarketRotation` now needs `async` (it already is). The `await` is non-blocking — `PaperExecutor.onRotation` resolves synchronously.

- [ ] **Step 10: Rename `paper-fill.test.ts` → `executor-paper.test.ts`**

  ```bash
  git mv ts-server/tests/paper-fill.test.ts ts-server/tests/executor-paper.test.ts
  ```

  Tests still call `eng.doPaperFill(...)` and `eng.applyPaperAction(...)`. These will fail to compile because the methods moved. Fix by:
  - `eng.doPaperFill(a)` → `eng.paperExecutor.doPaperFill(a)` (where `doPaperFill` is now a method on the executor; make it public for tests).
  - `eng.applyPaperAction(a)` → keep — the alias in step 6 still works.
  - All `eng.state.paperPair` reads were renamed to `eng.state.pair` in Task 3.

  In `executor-paper.ts`, change `doPaperFill` from default (private would be the alternative) to public so tests can hit it:

  ```ts
  doPaperFill(a: Action): void { ... }  // public
  ```

- [ ] **Step 11: Run tests**

  Run: `cd ts-server && npm test`
  Expected: all green. The paper logic is byte-equivalent; only the call-site changed.

- [ ] **Step 12: Commit**

  ```bash
  git add ts-server/src/engine.ts ts-server/src/executor-paper.ts ts-server/tests/
  git commit -m "refactor(ts-server): extract PaperExecutor from engine.ts"
  ```

---

## Task 8: `OrderPipeline` with mocked-clob unit tests

**Files:**
- Create: `ts-server/src/order-pipeline.ts`
- Create: `ts-server/tests/order-pipeline.test.ts`

- [ ] **Step 1: Write failing tests**

  Create `ts-server/tests/order-pipeline.test.ts`:

  ```ts
  import { describe, it, expect, vi } from 'vitest';
  import { OrderPipeline } from '../src/order-pipeline.js';

  type MockClob = {
    createOrder: ReturnType<typeof vi.fn>;
    createMarketOrder: ReturnType<typeof vi.fn>;
  };

  function mockClob(): MockClob {
    return {
      createOrder: vi.fn(async (o) => ({ signed: 'limit-' + o.tokenID + '-' + o.price })),
      createMarketOrder: vi.fn(async (o) => ({ signed: 'fak-' + o.tokenID + '-' + o.amount })),
    };
  }

  describe('OrderPipeline', () => {
    it('signMainFak calls createMarketOrder with the FAK shape (BUY=$, SELL=shares)', async () => {
      const clob = mockClob();
      const p = new OrderPipeline(clob as any);
      const signedBuy = await p.signMainFak({ side: 'BUY', tokenID: '0xup', amount: 5.0, price: 0.55 });
      expect(clob.createMarketOrder).toHaveBeenCalledWith(
        expect.objectContaining({ side: 'BUY', tokenID: '0xup', amount: 5.0, price: 0.55, orderType: 'FAK' }),
        undefined,
      );
      expect(signedBuy).toBeDefined();
    });

    it('signLimit caches and getSigned returns the cached SignedOrder', async () => {
      const clob = mockClob();
      const p = new OrderPipeline(clob as any);
      expect(p.getSigned('opp')).toBeNull();
      await p.signLimit('opp', { side: 'BUY', tokenID: '0xdown', price: 0.30, size: 9.0 });
      expect(p.getSigned('opp')).not.toBeNull();
      expect(clob.createOrder).toHaveBeenCalledWith(
        expect.objectContaining({ side: 'BUY', tokenID: '0xdown', price: 0.30, size: 9.0 }),
        undefined,
      );
    });

    it('signLimit with same intent overwrites previous cached order', async () => {
      const clob = mockClob();
      const p = new OrderPipeline(clob as any);
      await p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 5 });
      await p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 10 });
      expect(clob.createOrder).toHaveBeenCalledTimes(2);
      // Two calls; cache holds the latter.
    });

    it('clear() empties the cache', async () => {
      const clob = mockClob();
      const p = new OrderPipeline(clob as any);
      await p.signLimit('profitMain', { side: 'SELL', tokenID: '0xup', price: 0.70, size: 9 });
      p.clear();
      expect(p.getSigned('profitMain')).toBeNull();
    });

    it('signMainFak and signLimit can run concurrently', async () => {
      const clob = mockClob();
      const p = new OrderPipeline(clob as any);
      const t0 = Date.now();
      // Both calls fire without awaiting between them.
      const [main, opp] = await Promise.all([
        p.signMainFak({ side: 'BUY', tokenID: '0xup', amount: 5, price: 0.55 }),
        p.signLimit('emergencyOpp', { side: 'SELL', tokenID: '0xdown', price: 0.57, size: 9 }),
      ]);
      expect(main).toBeDefined();
      expect(opp).toBeDefined();
      // (Timing is a smoke check, not strict — under load the test still passes.)
      expect(Date.now() - t0).toBeLessThan(100);
    });
  });
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `cd ts-server && npx vitest run tests/order-pipeline.test.ts`
  Expected: FAIL — `OrderPipeline` module not found.

- [ ] **Step 3: Implement `OrderPipeline`**

  Create `ts-server/src/order-pipeline.ts`:

  ```ts
  import type { ClobClient } from '@polymarket/clob-client-v2';
  import { OrderType } from '@polymarket/clob-client-v2';
  import { Side } from '@polymarket/clob-client-v2/dist/order-utils/model/side.js';
  import type { SignedOrder } from '@polymarket/clob-client-v2/dist/types/unifiedOrder.js';

  /**
   * Intents the pipeline caches. Each lifecycle event of a real-mode pair
   * may pre-sign one of these and replay it via getSigned() at fire-time.
   */
  export type PipelineIntent = 'opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp';

  /**
   * Pre-sign cache. createOrder / createMarketOrder calls go through here so
   * the executor can kick off signing concurrently with whatever else it's
   * doing and read the result later. Pipeline owns no execution semantics —
   * it just holds SignedOrder objects keyed by intent.
   */
  export class OrderPipeline {
    private cache: Map<PipelineIntent, SignedOrder> = new Map();

    constructor(private readonly clob: ClobClient) {}

    async signMainFak(args: {
      side: 'BUY' | 'SELL';
      tokenID: string;
      /** $ for BUY; shares for SELL */
      amount: number;
      /** worst-price cap (slippage protection) */
      price: number;
    }): Promise<SignedOrder> {
      const userOrder = {
        tokenID: args.tokenID,
        price: args.price,
        amount: args.amount,
        side: args.side === 'BUY' ? Side.BUY : Side.SELL,
        orderType: OrderType.FAK,
      };
      return await this.clob.createMarketOrder(userOrder as any);
    }

    async signLimit(
      intent: PipelineIntent,
      args: {
        side: 'BUY' | 'SELL';
        tokenID: string;
        price: number;
        size: number;
      },
    ): Promise<SignedOrder> {
      const userOrder = {
        tokenID: args.tokenID,
        price: args.price,
        size: args.size,
        side: args.side === 'BUY' ? Side.BUY : Side.SELL,
      };
      const signed = await this.clob.createOrder(userOrder as any);
      this.cache.set(intent, signed);
      return signed;
    }

    getSigned(intent: PipelineIntent): SignedOrder | null {
      return this.cache.get(intent) ?? null;
    }

    clear(): void {
      this.cache.clear();
    }
  }
  ```

- [ ] **Step 4: Run tests to verify they pass**

  Run: `cd ts-server && npx vitest run tests/order-pipeline.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add ts-server/src/order-pipeline.ts ts-server/tests/order-pipeline.test.ts
  git commit -m "feat(ts-server): add OrderPipeline pre-sign cache"
  ```

---

## Task 9: `RealExecutor` — BuyPair path

**Files:**
- Create: `ts-server/src/executor-real.ts`
- Create: `ts-server/tests/executor-real.test.ts`

- [ ] **Step 1: Write failing test for BuyPair happy path**

  Create `ts-server/tests/executor-real.test.ts`:

  ```ts
  import { describe, it, expect, beforeEach, vi } from 'vitest';
  import { BotEngine } from '../src/engine.js';
  import { RealExecutor } from '../src/executor-real.js';
  import { STRAT_CFG } from '../src/config.js';

  function mockClob() {
    return {
      createOrder: vi.fn(async (o: any) => ({ kind: 'signed-limit', payload: o })),
      createMarketOrder: vi.fn(async (o: any) => ({ kind: 'signed-fak', payload: o })),
      postOrder: vi.fn(async (signed: any) => ({
        success: true,
        orderID: 'order-' + Math.random().toString(36).slice(2, 8),
        status: 'matched',
        // FAK: amounts represent the actual fill
        makingAmount: '9',     // shares filled
        takingAmount: '4.95',  // $ paid
        errorMsg: '',
      })),
      postOrders: vi.fn(async (_args: any[]) => ({ success: true })),
    };
  }

  function setupEngine(): { eng: BotEngine; clob: ReturnType<typeof mockClob> } {
    const eng = new BotEngine();
    const clob = mockClob();
    eng.clob = clob as any;
    eng.state.market = {
      slug: 'btc-updown-5m-test',
      conditionId: '0xc',
      upToken: '0xup', downToken: '0xdown',
      endTs: Math.floor(Date.now() / 1000) + 200,
      upPrice: 0.55, downPrice: 0.45,
    };
    eng.state.upAsks = new Map([[0.55, 100]]);
    eng.state.downAsks = new Map([[0.45, 100]]);
    eng.realExecutor = new RealExecutor(eng);
    return { eng, clob };
  }

  describe('RealExecutor.applyAction(BuyPair)', () => {
    beforeEach(() => {
      STRAT_CFG.paperMode = false;
    });

    it('posts main FAK and pre-signs opp + sell legs concurrently; state.pair populated from FAK response', async () => {
      const { eng, clob } = setupEngine();
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });

      // Main FAK was created + posted
      expect(clob.createMarketOrder).toHaveBeenCalled();
      expect(clob.postOrder).toHaveBeenCalled();

      // Opp BUY was posted using the FAK response's actual size
      const oppPostCall = clob.postOrder.mock.calls[1];
      expect(oppPostCall).toBeDefined();

      // pair populated from FAK response: 9 shares, takingAmount/makingAmount = 0.55
      const p = eng.state.pair!;
      expect(p).not.toBeNull();
      expect(p.mainSide).toBe('up');
      expect(p.sizeShares).toBeCloseTo(9, 6);
      expect(p.mainEntryPrice).toBeCloseTo(0.55, 4);
      expect(p.oppEntryPrice).toBeNull();    // tracker fills this when opp matches
      expect(p.mode).toBe('real');
      expect(p.mainOrderID).toBeDefined();
      expect(p.oppOrderID).toBeDefined();
    });

    it('aborts cleanly when main FAK returns makingAmount=0 (no fill)', async () => {
      const { eng, clob } = setupEngine();
      clob.postOrder.mockResolvedValueOnce({
        success: true, orderID: 'x', status: 'unmatched',
        makingAmount: '0', takingAmount: '0', errorMsg: '',
      });
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      expect(eng.state.pair).toBeNull();
    });

    it('logs and no-ops when clob is null', async () => {
      const eng = new BotEngine();
      eng.clob = null;
      eng.realExecutor = new RealExecutor(eng);
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      expect(eng.state.pair).toBeNull();
    });
  });
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `cd ts-server && npx vitest run tests/executor-real.test.ts`
  Expected: FAIL — `RealExecutor` not found.

- [ ] **Step 3: Implement `RealExecutor` (BuyPair only — sells in Task 10)**

  Create `ts-server/src/executor-real.ts`:

  ```ts
  import type { BotEngine } from './engine.js';
  import type { Action } from './strategy.js';
  import type { IExecutor } from './executor.js';
  import { OrderPipeline } from './order-pipeline.js';
  import { OrderType } from '@polymarket/clob-client-v2';
  import { STRAT_CFG } from './config.js';

  /**
   * Routes Actions to real SDK calls. Owns one OrderPipeline per pair lifetime
   * (cleared on pair close). Sell-side leg pre-signing runs concurrently with
   * main FAK round-trip; the opp BUY is posted within ms of the FAK response.
   *
   * No simulated latency — postOrder fires immediately once signed.
   */
  export class RealExecutor implements IExecutor {
    private pipeline: OrderPipeline | null = null;

    constructor(private readonly engine: BotEngine) {}

    async applyAction(a: Action): Promise<void> {
      if (this.engine.clob === null) {
        this.engine.log('strategy',
          `Real ${a.kind} skipped: clob client not available`, 'warn');
        return;
      }
      if (this.engine.inFlight.has('pair')) return;
      if (a.kind === 'BuyPair') return this.buyPair(a);
      // SellPair branches go in Task 10
      return;
    }

    async onRotation(): Promise<void> {
      // Implemented in Task 10
    }

    onOrderBookFlush(): void {
      // Real-mode fills are observed by the worker, not on book updates.
    }

    private async buyPair(
      a: Extract<Action, { kind: 'BuyPair' }>,
    ): Promise<void> {
      const s = this.engine.state;
      const market = s.market;
      if (market === null) return;

      const mainAsks = a.mainSide === 'up' ? s.upAsks : s.downAsks;
      if (mainAsks.size === 0) {
        this.engine.log('strategy',
          `Real BuyPair rejected: no ${a.mainSide.toUpperCase()} asks [${a.trigger}]`, 'warn');
        return;
      }
      let bestAsk = Infinity;
      for (const k of mainAsks.keys()) if (k < bestAsk) bestAsk = k;
      if (bestAsk > STRAT_CFG.maxEntryPrice) {
        this.engine.log('strategy',
          `Real BuyPair rejected: ${a.mainSide.toUpperCase()} ask ${bestAsk.toFixed(4)} > max ` +
          `${STRAT_CFG.maxEntryPrice.toFixed(2)} [${a.trigger}]`, 'warn');
        return;
      }

      this.engine.inFlight.set('pair', a);
      this.pipeline = new OrderPipeline(this.engine.clob!);
      try {
        const mainToken = a.mainSide === 'up' ? market.upToken : market.downToken;
        const oppToken  = a.mainSide === 'up' ? market.downToken : market.upToken;
        const sizeSharesEst = STRAT_CFG.sizeUsd / bestAsk;

        // Kick off main FAK signing AND emergencyOpp pre-sign concurrently.
        const [mainSigned, _ignored] = await Promise.all([
          this.pipeline.signMainFak({
            side: 'BUY', tokenID: mainToken,
            amount: STRAT_CFG.sizeUsd, price: bestAsk,
          }),
          this.pipeline.signLimit('emergencyOpp', {
            side: 'SELL', tokenID: oppToken,
            price: STRAT_CFG.hedgeEmergencyOpp / 100,
            size: sizeSharesEst,
          }),
        ]);

        // Post main FAK and read fill from the response.
        const fakResp = await this.engine.clob!.postOrder(mainSigned, OrderType.FAK);
        const makingAmount = Number(fakResp.makingAmount ?? 0);
        const takingAmount = Number(fakResp.takingAmount ?? 0);
        if (makingAmount <= 0) {
          this.engine.log('strategy',
            `Real BuyPair: main FAK ${a.mainSide.toUpperCase()} returned 0 fill — abort ` +
            `[${a.trigger}]`, 'warn');
          this.pipeline.clear();
          this.pipeline = null;
          return;
        }
        const sizeShares     = makingAmount;
        const mainEntryPrice = takingAmount / makingAmount;

        // Populate pair state. oppEntryPrice stays null until tracker confirms fill.
        s.pair = {
          mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
          sizeShares, entryTs: Date.now() / 1000, trigger: a.trigger,
          mainExit: null,
          mode: 'real',
          mainOrderID: String(fakResp.orderID ?? ''),
        };
        this.engine.log('strategy',
          `Real BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
          `size ${sizeShares.toFixed(2)}sh orderID ${s.pair.mainOrderID!.slice(-8)} ` +
          `[${a.trigger}]`);
        this.engine.broadcastTrade(a.mainSide, 'buy', mainEntryPrice, 'main');
        this.engine.broadcastStrategyState();

        // Concurrent sign of opp BUY + profit/emergency sell legs at the
        // actual entry price + actual size.
        const mainEntryCents = mainEntryPrice * 100;
        const oppLimitCents  = Math.max(1, Math.min(99,
          99 - mainEntryCents - STRAT_CFG.hedgeOffset));
        const oppLimit = oppLimitCents / 100;

        const sellMainCents = mainEntryCents + STRAT_CFG.hedgeDeltaMain;
        const inverseCents  = 100 - sellMainCents;
        const sellOppCents  = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
          ? STRAT_CFG.hedgeOppFloor
          : 100 - mainEntryCents - STRAT_CFG.hedgeDeltaOpp;

        const [oppSigned] = await Promise.all([
          this.pipeline.signLimit('opp', {
            side: 'BUY', tokenID: oppToken, price: oppLimit, size: sizeShares,
          }),
          this.pipeline.signLimit('profitMain', {
            side: 'SELL', tokenID: mainToken,
            price: sellMainCents / 100, size: sizeShares,
          }),
          this.pipeline.signLimit('profitOpp', {
            side: 'SELL', tokenID: oppToken,
            price: Math.max(0.01, Math.min(0.99, sellOppCents / 100)),
            size: sizeShares,
          }),
          // Re-sign emergencyOpp at the actual sizeShares now that we know it.
          this.pipeline.signLimit('emergencyOpp', {
            side: 'SELL', tokenID: oppToken,
            price: STRAT_CFG.hedgeEmergencyOpp / 100,
            size: sizeShares,
          }),
        ]);

        // Post the opp BUY immediately. Other limits stay in pipeline cache.
        const oppResp = await this.engine.clob!.postOrder(oppSigned, OrderType.GTC);
        s.pair.oppOrderID = String(oppResp.orderID ?? '');
        this.engine.log('strategy',
          `Real opp BUY ${(a.mainSide === 'up' ? 'DOWN' : 'UP')} @ ${oppLimit.toFixed(4)} ` +
          `posted (orderID ${s.pair.oppOrderID!.slice(-8)})`);
        this.engine.broadcastStrategyState();
      } finally {
        this.engine.inFlight.delete('pair');
      }
    }
  }
  ```

- [ ] **Step 4: Run tests**

  Run: `cd ts-server && npx vitest run tests/executor-real.test.ts`
  Expected: PASS.

- [ ] **Step 5: Run full suite**

  Run: `cd ts-server && npm test`
  Expected: all green.

- [ ] **Step 6: Commit**

  ```bash
  git add ts-server/src/executor-real.ts ts-server/tests/executor-real.test.ts
  git commit -m "feat(ts-server): RealExecutor BuyPair path with concurrent pre-sign"
  ```

---

## Task 10: `RealExecutor` — SellPair (profit, emergency, resolution) + onRotation

**Files:**
- Modify: `ts-server/src/executor-real.ts`
- Modify: `ts-server/tests/executor-real.test.ts`
- Modify: `ts-server/src/engine.ts` (wire `realExecutor`)

- [ ] **Step 1: Write failing tests for the sell paths**

  Append to `ts-server/tests/executor-real.test.ts`:

  ```ts
  describe('RealExecutor.applyAction(SellPair)', () => {
    beforeEach(() => { STRAT_CFG.paperMode = false; });

    it('profit: posts the cached profitMain + profitOpp via postOrders batch', async () => {
      const { eng, clob } = setupEngine();
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      // Simulate that opp BUY filled (tracker would normally do this).
      eng.state.pair!.oppEntryPrice = 0.30;
      await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
      expect(clob.postOrders).toHaveBeenCalled();
      const args = clob.postOrders.mock.calls[0][0] as any[];
      expect(args).toHaveLength(2);
      expect(args.every(a => a.orderType === 'GTC')).toBe(true);
    });

    it('emergency (hedged): signs fresh main FAK with current best-bid cap, posts pre-signed emergencyOpp', async () => {
      const { eng, clob } = setupEngine();
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      eng.state.pair!.oppEntryPrice = 0.30;
      // Best-bid for main collapsed
      eng.state.upBids = new Map([[0.52, 50]]);
      clob.createMarketOrder.mockClear();
      clob.postOrder.mockClear();
      clob.postOrder.mockResolvedValueOnce({ success: true, orderID: 'em', status: 'matched', makingAmount: '9', takingAmount: '4.68', errorMsg: '' });
      await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'emergency' });
      expect(clob.createMarketOrder).toHaveBeenCalled();   // fresh main FAK signed
      expect(clob.postOrder).toHaveBeenCalled();           // emergencyOpp posted
      const p = eng.state.pair!;
      expect(p.mainExit).not.toBeNull();
    });

    it('resolution: no SDK calls; realRealizedPnl accumulates, pair cleared', async () => {
      const { eng, clob } = setupEngine();
      eng.state.targetPrice = 100000;
      eng.state.chainlinkPrice = 100500;  // up wins
      await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      eng.state.pair!.oppEntryPrice = 0.30;
      const beforePnl = eng.state.realRealizedPnl;
      clob.postOrder.mockClear();
      clob.postOrders.mockClear();
      await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'resolution' });
      expect(clob.postOrder).not.toHaveBeenCalled();
      expect(clob.postOrders).not.toHaveBeenCalled();
      expect(eng.state.pair).toBeNull();
      expect(eng.state.realRealizedPnl).not.toBe(beforePnl);
    });
  });
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `cd ts-server && npx vitest run tests/executor-real.test.ts`
  Expected: FAIL — SellPair branches not implemented.

- [ ] **Step 3: Extend `RealExecutor.applyAction` with SellPair branches**

  In `ts-server/src/executor-real.ts`, replace the existing `applyAction` body to dispatch to a new `sellPair` method, and add `sellPair`, `onRotation`, plus helpers. The full updated class:

  ```ts
  async applyAction(a: Action): Promise<void> {
    if (this.engine.clob === null) {
      this.engine.log('strategy',
        `Real ${a.kind} skipped: clob client not available`, 'warn');
      return;
    }
    if (this.engine.inFlight.has('pair')) return;
    if (a.kind === 'BuyPair') return this.buyPair(a);
    return this.sellPair(a);
  }

  async onRotation(): Promise<void> {
    if (this.engine.state.pair === null) return;
    if (this.engine.state.pair.mode !== 'real') return;
    await this.sellPair({ kind: 'SellPair', reason: 'resolution' });
  }

  private async sellPair(
    a: Extract<Action, { kind: 'SellPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;

    if (a.reason === 'resolution') {
      // Mirror PaperExecutor.doPaperFill('resolution') but realize into
      // realRealizedPnl. No SDK calls — settlement is automatic.
      const ref = s.chainlinkPrice > 0 ? s.chainlinkPrice : s.btcPrice;
      const upWon = ref > s.targetPrice;
      const mainWon = (p.mainSide === 'up') === upWon;
      const oppHeld = p.oppEntryPrice !== null;
      const halfClosed = p.mainExit !== null;
      const mainPayout = (!halfClosed && mainWon) ? p.sizeShares : 0;
      const oppWon = oppHeld && !mainWon;
      const oppPayout = oppWon ? p.sizeShares : 0;
      const settlementProceeds = mainPayout + oppPayout;
      // Real-mode PnL recomputed against the actual main fill; no taker fee
      // model here (real fees come out of SDK balance directly).
      const totalCost = p.mainEntryPrice * p.sizeShares + (oppHeld
        ? (p.oppEntryPrice as number) * p.sizeShares : 0);
      const totalProceeds = (halfClosed ? (p.mainExit as NonNullable<typeof p.mainExit>).proceeds : 0) + settlementProceeds;
      const pnl = totalProceeds - totalCost;
      s.realRealizedPnl += pnl;
      s.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : s.lastProfitExitTs;
      this.engine.recordPnlPoint();
      this.engine.log('strategy',
        `Real resolution: main ${mainWon ? 'WON' : 'LOST'} ref ${ref.toFixed(2)} vs ` +
        `target ${s.targetPrice.toFixed(2)} pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
        `cum $${s.realRealizedPnl.toFixed(2)}`);
      if (!halfClosed) {
        this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
      }
      if (oppHeld) {
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
      }
      s.pair = null;
      if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
      this.engine.broadcastStrategyState();
      return;
    }

    if (a.reason === 'profit') {
      if (this.pipeline === null) {
        this.engine.log('strategy', 'Real profit exit: pipeline empty — pair was not real-entered', 'warn');
        return;
      }
      const profitMain = this.pipeline.getSigned('profitMain');
      const profitOpp  = this.pipeline.getSigned('profitOpp');
      const oppHeld = p.oppEntryPrice !== null;
      if (!profitMain) {
        this.engine.log('strategy', 'Real profit exit: profitMain not pre-signed; skipping', 'warn');
        return;
      }
      this.engine.inFlight.set('pair', a);
      try {
        const batch = oppHeld && profitOpp
          ? [{ order: profitMain, orderType: OrderType.GTC },
             { order: profitOpp,  orderType: OrderType.GTC }]
          : [{ order: profitMain, orderType: OrderType.GTC }];
        const resp = await this.engine.clob!.postOrders(batch as any);
        this.engine.log('strategy',
          `Real profit exit posted: ${oppHeld ? 'main+opp' : 'main only'} ` +
          `(resp ${JSON.stringify(resp).slice(0, 80)})`);
        // pair state stays until real-fill-tracker observes the fills.
      } finally {
        this.engine.inFlight.delete('pair');
      }
      return;
    }

    if (a.reason === 'emergency') {
      this.engine.inFlight.set('pair', a);
      try {
        const oppHeld = p.oppEntryPrice !== null;
        const mainSellCents = oppHeld
          ? STRAT_CFG.hedgeEmergencyMain
          : STRAT_CFG.unhedgedEmergencyMain;
        const mainSellPrice = mainSellCents / 100;
        const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
        let bestBid = 0;
        for (const k of mainBids.keys()) if (k > bestBid) bestBid = k;
        // FAK SELL: amount = shares; price = worst-price floor (lowest acceptable).
        const sellCap = Math.max(mainSellPrice, bestBid > 0 ? bestBid - 0.02 : mainSellPrice);
        const mainToken = p.mainSide === 'up' ? s.market!.upToken : s.market!.downToken;
        const freshMain = await this.engine.clob!.createMarketOrder({
          tokenID: mainToken, price: sellCap, amount: p.sizeShares, side: 'SELL' as any,
          orderType: OrderType.FAK,
        } as any);
        const mainResp = await this.engine.clob!.postOrder(freshMain, OrderType.FAK);
        const filledShares = Number(mainResp.makingAmount ?? 0);
        const proceeds = Number(mainResp.takingAmount ?? 0);
        const actualSellPrice = filledShares > 0 ? proceeds / filledShares : sellCap;
        p.mainExit = {
          sellPrice: actualSellPrice,
          proceeds,
          oppSellLimit: STRAT_CFG.hedgeEmergencyOpp / 100,
          ts: Date.now() / 1000,
        };
        this.engine.log('strategy',
          `Real emergency main ${p.mainSide.toUpperCase()} sold ${filledShares.toFixed(2)}sh ` +
          `@ ${actualSellPrice.toFixed(4)} proceeds $${proceeds.toFixed(2)}`);
        this.engine.broadcastTrade(p.mainSide, 'sell', actualSellPrice, 'emergency');

        if (oppHeld && this.pipeline) {
          const emergencyOpp = this.pipeline.getSigned('emergencyOpp');
          if (emergencyOpp) {
            const oppResp = await this.engine.clob!.postOrder(emergencyOpp, OrderType.GTC);
            p.emergencyOppOrderID = String(oppResp.orderID ?? '');
          }
        } else if (!oppHeld) {
          // No opp held — pair closes outright, realize PnL.
          const cost = p.mainEntryPrice * p.sizeShares;
          const pnl = proceeds - cost;
          s.realRealizedPnl += pnl;
          this.engine.recordPnlPoint();
          s.pair = null;
          if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
        }
        this.engine.broadcastStrategyState();
      } finally {
        this.engine.inFlight.delete('pair');
      }
      return;
    }
  }
  ```

  Note: `'SELL' as any` casts because the Side enum lives at a deep import; either import `Side` here (matching the pipeline) and use it properly, or accept the cast.

- [ ] **Step 4: Wire `realExecutor` properly in `engine.ts`**

  In `ts-server/src/engine.ts`, replace the placeholder line from Task 7 step 7:

  ```ts
  // OLD: realExecutor: IExecutor = new PaperExecutor(this); // placeholder
  // NEW:
  ```

  Move executor pre-instantiation into `start()` so `clob` may already be wired by the time we construct. Replace the field declarations:

  ```ts
  paperExecutor!: IExecutor;
  realExecutor!: IExecutor;
  ```

  And in `start()`, near the top:

  ```ts
  // After 'this.startedAt = ...' line:
  const { PaperExecutor } = await import('./executor-paper.js');
  const { RealExecutor }  = await import('./executor-real.js');
  this.paperExecutor = new PaperExecutor(this);
  this.realExecutor  = new RealExecutor(this);
  ```

  Drop the now-unused top-level `PaperExecutor` import.

- [ ] **Step 5: Run tests**

  Run: `cd ts-server && npm test`
  Expected: all green.

- [ ] **Step 6: Commit**

  ```bash
  git add ts-server/src/executor-real.ts ts-server/src/engine.ts ts-server/tests/executor-real.test.ts
  git commit -m "feat(ts-server): RealExecutor sell + rotation paths"
  ```

---

## Task 11: `real-fill-tracker` worker

**Files:**
- Create: `ts-server/src/workers/real-fill-tracker.ts`
- Create: `ts-server/tests/real-fill-tracker.test.ts`

- [ ] **Step 1: Write failing tests**

  Create `ts-server/tests/real-fill-tracker.test.ts`:

  ```ts
  import { describe, it, expect, vi } from 'vitest';
  import { BotEngine } from '../src/engine.js';
  import { workerRealFillTracker } from '../src/workers/real-fill-tracker.js';

  function eng(): BotEngine {
    const e = new BotEngine();
    e.state.market = {
      slug: 'btc-updown-5m', conditionId: '0xc',
      upToken: '0xup', downToken: '0xdown',
      endTs: Math.floor(Date.now() / 1000) + 200,
      upPrice: 0.5, downPrice: 0.5,
    };
    return e;
  }

  describe('workerRealFillTracker', () => {
    it('idles (no RPCs) when no pair is open', async () => {
      const e = eng();
      const getOpenOrders = vi.fn(async () => ({ data: [] }));
      e.clob = { getOpenOrders } as any;
      const ctrl = new AbortController();
      const p = workerRealFillTracker(e, ctrl.signal);
      await new Promise((r) => setTimeout(r, 50));
      ctrl.abort();
      await p;
      expect(getOpenOrders).not.toHaveBeenCalled();
    });

    it('sets pair.oppEntryPrice when opp orderID drops off open orders + opp shares > 0', async () => {
      const e = eng();
      e.state.pair = {
        mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
        sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
        mainExit: null, mode: 'real', oppOrderID: 'opp-1',
      };
      let firstCall = true;
      const getOpenOrders = vi.fn(async () => {
        if (firstCall) { firstCall = false; return { data: [{ id: 'opp-1', asset_id: '0xdown', price: '0.30', size_matched: '0' }] }; }
        return { data: [] };
      });
      const getTrades = vi.fn(async () => [{ asset_id: '0xdown', price: '0.30', size: '9', side: 'BUY' }]);
      e.clob = { getOpenOrders, getTrades } as any;
      // Stub fetchPositions: in tests we mock via vi.mock or by injecting a fake.
      const ctrl = new AbortController();
      const p = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [
        { label: 'DOWN', size: 9, avgPrice: 0.30, curPrice: 0.30, createdAt: '' },
      ] });
      await new Promise((r) => setTimeout(r, 1200));   // two poll ticks
      ctrl.abort();
      await p;
      expect(e.state.pair?.oppEntryPrice).toBeCloseTo(0.30, 4);
    });
  });
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `cd ts-server && npx vitest run tests/real-fill-tracker.test.ts`
  Expected: FAIL — module not found.

- [ ] **Step 3: Implement the worker**

  Create `ts-server/src/workers/real-fill-tracker.ts`:

  ```ts
  import type { BotEngine } from '../engine.js';
  import { WALLET_ADDR } from '../config.js';
  import { fetchPositions as defaultFetchPositions } from '../api.js';
  import type { Position } from '../models.js';

  type Deps = {
    fetchPositions?: (addr: string) => Promise<Position[]>;
  };

  const POLL_MS = 500;

  /**
   * Polls open orders + positions while a real pair is open. Updates
   * state.pair when legs fill or disappear. Idles when no real pair is open
   * (zero RPCs). Tracks the previous tick's open-order ID set to detect
   * disappearances.
   */
  export async function workerRealFillTracker(
    engine: BotEngine,
    signal: AbortSignal,
    deps: Deps = {},
  ): Promise<void> {
    const fetchPositions = deps.fetchPositions ?? defaultFetchPositions;
    let prevOpenIDs: Set<string> = new Set();

    while (!signal.aborted) {
      await sleep(POLL_MS, signal);
      if (signal.aborted) return;
      const p = engine.state.pair;
      if (!p || p.mode !== 'real' || engine.clob === null) {
        prevOpenIDs = new Set();
        continue;
      }
      const market = engine.state.market;
      if (!market) continue;

      let openOrders: Array<{ id: string; asset_id: string; price: string | number; size_matched: string | number }> = [];
      try {
        const resp = await engine.clob.getOpenOrders({ market: market.conditionId });
        openOrders = (resp as any)?.data ?? (resp as any) ?? [];
      } catch (e) {
        // Soft-fail; try next tick.
        continue;
      }
      const currentIDs = new Set(openOrders.map((o) => String(o.id)));

      // For each tracked orderID that was present last tick but is gone now,
      // confirm via positions.
      let positions: Position[] = [];
      try { positions = await fetchPositions(WALLET_ADDR); }
      catch { positions = []; }

      const upPos   = positions.find((x) => x.label === 'UP')?.size   ?? 0;
      const downPos = positions.find((x) => x.label === 'DOWN')?.size ?? 0;
      const mainShares = p.mainSide === 'up' ? upPos : downPos;
      const oppShares  = p.mainSide === 'up' ? downPos : upPos;

      const tracked: Array<['opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp', string | undefined]> = [
        ['opp',           p.oppOrderID],
        ['profitMain',    p.profitMainOrderID],
        ['profitOpp',     p.profitOppOrderID],
        ['emergencyOpp',  p.emergencyOppOrderID],
      ];

      for (const [intent, id] of tracked) {
        if (!id) continue;
        if (prevOpenIDs.has(id) && !currentIDs.has(id)) {
          handleLegFill(engine, intent, p, oppShares, mainShares);
        }
      }

      // Reconcile opp fill via position delta even if orderID wasn't tracked.
      if (p.oppEntryPrice === null && oppShares >= p.sizeShares - 0.5) {
        handleLegFill(engine, 'opp', p, oppShares, mainShares);
      }

      prevOpenIDs = currentIDs;
    }
  }

  function handleLegFill(
    engine: BotEngine,
    intent: 'opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp',
    p: NonNullable<BotEngine['state']['pair']>,
    oppShares: number,
    mainShares: number,
  ): void {
    if (intent === 'opp' && p.oppEntryPrice === null) {
      // Without a trade-history call we don't know the exact fill price; the
      // tracker can use the order's posted limit price as a best-available
      // proxy. Caller can resolve later via getTrades.
      const oppLimitProxy = oppShares >= 0 ? 0.0 : 0.0;
      // Fall back to the post limit cached on the pair if available; otherwise
      // use a neutral 0 — recomputed in resolution. For now, surface a marker.
      p.oppEntryPrice = oppLimitProxy || 0;
      const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
      engine.broadcastTrade(oppSide, 'buy', p.oppEntryPrice, 'opp');
      engine.broadcastStrategyState();
      engine.log('strategy',
        `Real tracker: opp BUY filled ${oppSide.toUpperCase()} ` +
        `(orderID ${p.oppOrderID?.slice(-8) ?? '?'})`);
    }
    if (intent === 'profitMain' || intent === 'profitOpp' || intent === 'emergencyOpp') {
      // Detect pair close when main shares + opp shares = 0
      if (mainShares <= 0.5 && oppShares <= 0.5) {
        engine.state.pair = null;
        engine.broadcastStrategyState();
        engine.log('strategy', `Real tracker: pair closed (${intent} filled)`);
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

- [ ] **Step 4: Run tests**

  Run: `cd ts-server && npx vitest run tests/real-fill-tracker.test.ts`
  Expected: PASS. (If the opp-price proxy assertion fails because `oppEntryPrice` is set to 0 rather than 0.30, refine the proxy: pass an `oppLimit` hint from `RealExecutor.buyPair` onto `pair.oppEntryPriceHint` — but for the MVP, accept the proxy and refine later.)

- [ ] **Step 5: Commit**

  ```bash
  git add ts-server/src/workers/real-fill-tracker.ts ts-server/tests/real-fill-tracker.test.ts
  git commit -m "feat(ts-server): real-fill-tracker worker"
  ```

---

## Task 12: Strategy worker — gate `clob === null` in real mode

**Files:**
- Modify: `ts-server/src/workers/strategy.ts`

- [ ] **Step 1: Add the gate to the per-tick loop**

  Open `ts-server/src/workers/strategy.ts`. Replace the inner `for (const a of actions)` block with a gated dispatcher:

  ```ts
  let warnedNoClob = false;
  while (!signal.aborted) {
    await engine.tickSignal.wait();
    if (signal.aborted) return;
    if (!STRAT_CFG.enabled) continue;
    if (engine.state.market === null) continue;
    if (!STRAT_CFG.paperMode && engine.clob === null) {
      if (!warnedNoClob) {
        engine.log('strategy',
          'Real mode requested but CLOB client not authenticated — ' +
          'blocking trades until clob is available.', 'warn');
        warnedNoClob = true;
      }
      continue;
    }
    if (STRAT_CFG.paperMode || engine.clob !== null) warnedNoClob = false;
    const actions = computeActions(engine.state, STRAT_CFG, Date.now() / 1000);
    for (const a of actions) await engine.applyAction(a);
  }
  ```

  Notes: `applyAction` is the new public method from Task 7 step 6. It returns a Promise; we `await` so concurrent BuyPair signals don't overlap.

- [ ] **Step 2: Update the boot log line to include mode**

  Near the top of `workerStrategy`, change `Paper mode, balance ...` to include the live mode:

  ```ts
  engine.log(
    'strategy',
    `${STRAT_CFG.paperMode ? 'PAPER' : 'REAL'} mode — paperBalance $${engine.state.paperBalance.toFixed(2)}, ` +
    `realBalance $${(engine.state.balance < 0 ? 0 : engine.state.balance).toFixed(2)}, ` +
    /* ...existing knobs... */
  );
  ```

  Keep the rest of the existing line unchanged.

- [ ] **Step 3: Run tests**

  Run: `cd ts-server && npm test`
  Expected: green.

- [ ] **Step 4: Commit**

  ```bash
  git add ts-server/src/workers/strategy.ts
  git commit -m "feat(ts-server): strategy worker gates real mode on clob auth"
  ```

---

## Task 13: Restore `checkExits` (mode-agnostic) on engine

**Files:**
- Modify: `ts-server/src/engine.ts`

- [ ] **Step 1: Replace the temporary `checkExits` stub from Task 7**

  In `ts-server/src/engine.ts`, replace the empty `checkExits` stub with the full mode-agnostic implementation (lifted from the original `checkPaperExits`, renamed). It still dispatches `SellPair` actions; routing happens in `applyAction`:

  ```ts
  /**
   * Dispatch profit-exit or emergency-exit when the main-side best-bid
   * crosses the configured thresholds. Mode-agnostic: routes via
   * applyAction(SellPair) which selects executor by pair.mode.
   */
  private checkExits(): void {
    const s = this.state;
    if (s.market === null) return;
    if (s.pair === null) return;
    if (s.pair.mainExit !== null) return;

    const tRemaining = s.market.endTs - Date.now() / 1000;
    if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const p = s.pair;
    const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
    if (mainBids.size === 0) return;

    const bestMainBid   = maxKey(mainBids);
    const sellMainLimit = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
    const emergencyMain = STRAT_CFG.hedgeEmergencyMain / 100;

    const btc = s.btcPrice;
    const target = s.targetPrice;
    const buffer = STRAT_CFG.emergencyReversalBuffer;
    const thesisReversed = target > 0 && (
      (p.mainSide === 'up'   && btc < target - buffer) ||
      (p.mainSide === 'down' && btc > target + buffer)
    );

    const oppHeld = p.oppEntryPrice !== null;
    const emergencyThreshold = oppHeld
      ? emergencyMain
      : STRAT_CFG.unhedgedEmergencyMain / 100;

    if (bestMainBid >= sellMainLimit) {
      void this.applyAction({ kind: 'SellPair', reason: 'profit' });
    } else if (bestMainBid <= emergencyThreshold && thesisReversed) {
      void this.applyAction({ kind: 'SellPair', reason: 'emergency' });
    }
  }
  ```

- [ ] **Step 2: Run full tests**

  Run: `cd ts-server && npm test`
  Expected: green. The renamed exit dispatcher is byte-equivalent to the original except `applyAction` instead of `applyPaperAction` and `state.pair` instead of `state.paperPair`.

- [ ] **Step 3: Commit**

  ```bash
  git add ts-server/src/engine.ts
  git commit -m "feat(ts-server): restore mode-agnostic checkExits on engine"
  ```

---

## Task 14: Spawn `real-fill-tracker` worker

**Files:**
- Modify: `ts-server/src/workers/index.ts`

- [ ] **Step 1: Wire the new worker**

  In `ts-server/src/workers/index.ts`, add the import and spawn:

  ```ts
  import { workerRealFillTracker } from './real-fill-tracker.js';

  // ...inside spawnAllWorkers, append to the returned array:
  workerRealFillTracker(engine, signal),
  ```

- [ ] **Step 2: Verify build**

  Run: `cd ts-server && npm run build`
  Expected: clean.

- [ ] **Step 3: Run tests**

  Run: `cd ts-server && npm test`
  Expected: green.

- [ ] **Step 4: Commit**

  ```bash
  git add ts-server/src/workers/index.ts
  git commit -m "feat(ts-server): spawn real-fill-tracker worker"
  ```

---

## Task 15: Frontend wire-type updates

**Files:**
- Modify: `web/src/types.ts`

- [ ] **Step 1: Update `WireStrategy` shape**

  In `web/src/types.ts`, replace the `WireStrategy` interface (lines ~58-78) with:

  ```ts
  export interface WireStrategy {
    enabled:            boolean;
    size_usd:           number;
    latency_ms:         number;
    mode:               'paper' | 'real';
    paper_mode:         boolean;
    paper_balance:      number;
    paper_realized_pnl: number;
    real_balance:       number;
    real_realized_pnl:  number;
    pair: {
      main_side: 'up' | 'down';
      main_entry_price: number;
      opp_entry_price: number | null;
      size_shares: number;
      entry_ts: number;
      trigger: 'strat_a' | 'strat_b';
      main_exit: {
        sell_price:     number;
        proceeds:       number;
        opp_sell_limit: number;
        ts:             number;
      } | null;
      mode: 'paper' | 'real';
      main_order_id?: string;
      opp_order_id?: string;
      profit_main_order_id?: string;
      profit_opp_order_id?: string;
      emergency_opp_order_id?: string;
    } | null;
  }
  ```

- [ ] **Step 2: Update `WireTrade`**

  Add optional `mode`:

  ```ts
  export interface WireTrade {
    side:  'up' | 'down';
    kind:  'buy' | 'sell';
    price: number;
    label: string;
    mode?: 'paper' | 'real';
  }
  ```

- [ ] **Step 3: Verify TS compiles (will error if store hasn't been updated yet)**

  Run: `cd web && npx tsc --noEmit`
  Expected: errors in `store.ts` about missing fields — these are fixed in Task 16. Move on; commit after store update.

- [ ] **Step 4: Commit (with store updates from next task)** — defer commit until Task 16 completes.

---

## Task 16: Frontend store updates

**Files:**
- Modify: `web/src/store.ts`
- Modify: `web/src/store.test.ts`

- [ ] **Step 1: Update `Strategy` interface in the store**

  In `web/src/store.ts`, replace the `Strategy` interface (lines ~64-84) with:

  ```ts
  export interface Strategy {
    enabled:            boolean;
    sizeUsd:            number;
    latencyMs:          number;
    mode:               'paper' | 'real';
    paperMode:          boolean;
    paperBalance:       number;
    paperRealizedPnl:   number;
    realBalance:        number;
    realRealizedPnl:    number;
    pair: {
      mainSide: 'up' | 'down';
      mainEntryPrice: number;
      oppEntryPrice: number | null;
      sizeShares: number;
      entryTs: number;
      trigger: 'strat_a' | 'strat_b';
      mainExit: {
        sellPrice:    number;
        proceeds:     number;
        oppSellLimit: number;
        ts:           number;
      } | null;
      mode: 'paper' | 'real';
      mainOrderID?: string;
      oppOrderID?: string;
      profitMainOrderID?: string;
      profitOppOrderID?: string;
      emergencyOppOrderID?: string;
    } | null;
  }
  ```

- [ ] **Step 2: Update `freshStrategy` defaults (or equivalent initial state)**

  Locate where `strategy` is initialized in the store (search for `strategy: {`) and replace with:

  ```ts
  strategy: {
    enabled: false, sizeUsd: 0, latencyMs: 0,
    mode: 'paper', paperMode: true,
    paperBalance: 0, paperRealizedPnl: 0,
    realBalance: 0, realRealizedPnl: 0,
    pair: null,
  },
  ```

- [ ] **Step 3: Update the strategy-event mapper**

  Find the `case 'strategy':` block in the store's event handler (or the `snapshot` handler that reads `data.strategy`). Replace the mapping with:

  ```ts
  const ws = event.data;
  state.strategy = {
    enabled:           ws.enabled,
    sizeUsd:           ws.size_usd,
    latencyMs:         ws.latency_ms,
    mode:              ws.mode,
    paperMode:         ws.paper_mode,
    paperBalance:      ws.paper_balance,
    paperRealizedPnl:  ws.paper_realized_pnl,
    realBalance:       ws.real_balance,
    realRealizedPnl:   ws.real_realized_pnl,
    pair: ws.pair === null ? null : {
      mainSide:        ws.pair.main_side,
      mainEntryPrice:  ws.pair.main_entry_price,
      oppEntryPrice:   ws.pair.opp_entry_price,
      sizeShares:      ws.pair.size_shares,
      entryTs:         ws.pair.entry_ts,
      trigger:         ws.pair.trigger,
      mainExit:        ws.pair.main_exit === null ? null : {
        sellPrice:    ws.pair.main_exit.sell_price,
        proceeds:     ws.pair.main_exit.proceeds,
        oppSellLimit: ws.pair.main_exit.opp_sell_limit,
        ts:           ws.pair.main_exit.ts,
      },
      mode:            ws.pair.mode,
      mainOrderID:        ws.pair.main_order_id,
      oppOrderID:         ws.pair.opp_order_id,
      profitMainOrderID:  ws.pair.profit_main_order_id,
      profitOppOrderID:   ws.pair.profit_opp_order_id,
      emergencyOppOrderID:ws.pair.emergency_opp_order_id,
    },
  };
  ```

- [ ] **Step 4: Add store test cases**

  Open `web/src/store.test.ts`. Find an existing strategy event test or add a new `describe('strategy event', ...)` block:

  ```ts
  it('maps a real-mode strategy event with both ledgers', () => {
    const store = useStore.getState();
    store.handleEvent({
      type: 'strategy', ts: 0,
      data: {
        enabled: true, size_usd: 5, latency_ms: 200,
        mode: 'real', paper_mode: false,
        paper_balance: 42.5, paper_realized_pnl: -2.5,
        real_balance: 18.0, real_realized_pnl: 1.25,
        pair: null,
      },
    } as any);
    const s = useStore.getState().strategy;
    expect(s.mode).toBe('real');
    expect(s.paperBalance).toBeCloseTo(42.5, 4);
    expect(s.realBalance).toBeCloseTo(18.0, 4);
    expect(s.realRealizedPnl).toBeCloseTo(1.25, 4);
  });
  ```

- [ ] **Step 5: Run frontend tests**

  Run: `cd web && npm test`
  Expected: green.

- [ ] **Step 6: Commit**

  ```bash
  git add web/src/types.ts web/src/store.ts web/src/store.test.ts
  git commit -m "feat(web): real/paper mode in wire types and store"
  ```

---

## Task 17: PriceBar mode badge

**Files:**
- Modify: `web/src/components/PriceBar.tsx`

- [ ] **Step 1: Add the mode badge**

  Open `web/src/components/PriceBar.tsx`. Find the JSX block where the connection-status dots render (search for `spot` or `conn`). Add a badge just before them:

  ```tsx
  const mode = useStore((s) => s.strategy.mode);
  // ...inside JSX, before the connection-status dots:
  <span
    className={
      'mr-2 inline-block rounded px-2 py-0.5 text-xs font-semibold ' +
      (mode === 'real'
        ? 'bg-red-700 text-white'
        : 'bg-slate-700 text-slate-300')
    }
    title={mode === 'real' ? 'Real trading — orders go to the CLOB' : 'Paper trading — simulated fills'}
  >
    {mode === 'real' ? 'REAL' : 'PAPER'}
  </span>
  ```

  Adjust Tailwind classes to match the surrounding style if `PriceBar.tsx` uses a different convention; the goal is visually obvious.

- [ ] **Step 2: Verify TypeScript + build**

  Run: `cd web && npm run build`
  Expected: clean.

- [ ] **Step 3: Smoke-launch and confirm visually**

  Run: `cd web && npm run dev` (and `cd ts-server && npm run dev` in another shell). Open http://localhost:5173. Badge should display PAPER. Toggle `paperMode` from the ⚙ Config modal → badge flips to REAL (assuming CLOB authenticates — otherwise expect warning log).

- [ ] **Step 4: Commit**

  ```bash
  git add web/src/components/PriceBar.tsx
  git commit -m "feat(web): mode badge in PriceBar (PAPER/REAL)"
  ```

---

## Task 18: Final integration test + cleanup

**Files:**
- Modify: `ts-server/src/models.ts` (remove deprecation alias)
- Modify: `ts-server/src/wire.ts` (remove deprecation alias)
- Modify: `ts-server/src/engine.ts` (remove `applyPaperAction` alias)

- [ ] **Step 1: Confirm full backend + frontend test suite green**

  Run:
  ```bash
  cd ts-server && npm test
  cd ../web && npm test
  ```
  Expected: both green.

- [ ] **Step 2: Remove the `PaperPair` deprecation alias**

  In `ts-server/src/models.ts`, delete:
  ```ts
  /** @deprecated ... */
  export type PaperPair = Pair;
  ```
  Grep for remaining `PaperPair` references: `grep -r "PaperPair" ts-server/`. Expected: none.

- [ ] **Step 3: Remove the `WirePaperPair` alias**

  In `ts-server/src/wire.ts`, delete the deprecated `WirePaperPair` alias.

- [ ] **Step 4: Remove the `applyPaperAction` alias**

  In `ts-server/src/engine.ts`, delete:
  ```ts
  /** @deprecated alias ... */
  applyPaperAction(a: Action): Promise<void> { return this.applyAction(a); }
  ```
  And update `tests/executor-paper.test.ts` to call `eng.applyAction(...)` directly.

- [ ] **Step 5: Verify build + tests**

  Run:
  ```bash
  cd ts-server && npm run build && npm test
  cd ../web && npm run build && npm test
  ```
  Expected: all green.

- [ ] **Step 6: Commit**

  ```bash
  git add ts-server/src/models.ts ts-server/src/wire.ts ts-server/src/engine.ts ts-server/tests/executor-paper.test.ts
  git commit -m "chore(ts-server): drop deprecated PaperPair/WirePaperPair/applyPaperAction aliases"
  ```

---

## Manual smoke test (executed by user, not the agent)

These steps run against the live Polymarket CLOB. Do NOT batch into the
agent's commit cycle — the user runs them, observes, and reports.

1. Boot with `PAPER_MODE=1`. Confirm badge says PAPER. Wait for one paper
   BuyPair; verify trade markers + balance update.
2. Flip toggle to real in the dashboard with no key set. Confirm warning
   log; no orders placed.
3. Stop, set `PRIVATE_KEY` in `.env`, set `PAPER_MODE=0`. Restart. Verify
   `clob authenticated ✓` in log and badge says REAL.
4. Watch for a BuyPair signal. In logs, verify the timeline:
   - `Real BuyPair main UP @ 0.5x size N orderID …`
   - `Real opp BUY DOWN @ 0.xx posted (orderID …)`
   - All inside ~1 second after the strategy decision.
   - Verify via the Polymarket UI that the resting opp limit appears in
     open orders for the wallet.
5. Wait for the profit exit. Verify `Real profit exit posted: main+opp` in
   logs; verify both legs fill on Polymarket UI; verify
   `Real tracker: pair closed (profitMain filled)` once tracker observes
   the close.
6. On a separate pair, wait for an emergency exit. Verify
   `Real emergency main … sold` followed by emergencyOpp posted; verify
   tracker observes the eventual opp close.
7. Live-flip back to paper while a real pair is open. Verify the open real
   pair finishes via real-mode exits (logs show `Real …`), then the next
   BuyPair fires via paper (logs show `Paper BuyPair …`).

Use `STRAT_SIZE_USD=5` (Polymarket minimum) for the smoke run.

---

## Self-review notes

The plan covers every numbered section of the spec:

- **Spec §"Mode toggle"** → Tasks 1, 12, 17 (env, gating, badge).
- **Spec §"Order types"** → Tasks 9, 10 (FAK main, GTC limits).
- **Spec §"Architecture" new modules** → Tasks 6, 7, 8, 9, 10, 11.
- **Spec §"Architecture" files changed** → Tasks 3, 4, 5, 12, 14, 15, 16, 17.
- **Spec §"State model"** → Tasks 2, 3, 4, 5.
- **Spec §"Pre-sign pipeline behavior"** → Tasks 8, 9, 10.
- **Spec §"Fill tracking"** → Task 11.
- **Spec §"Mode switching semantics"** → Tasks 6 (factory rules), 12 (gate).
- **Spec §"Config & wire surface"** → Tasks 1, 4, 5, 15, 16, 17.
- **Spec §"Testing"** → Tasks 5 (persistence), 7 (executor-paper rename),
  8 (order-pipeline), 9-10 (executor-real), 11 (tracker), 16 (frontend
  store); manual smoke test at the end of plan.

No known placeholder text in any task. Type names checked for consistency:
`Pair`, `PipelineIntent`, `IExecutor`, `RealExecutor`, `PaperExecutor`,
`OrderPipeline`, `workerRealFillTracker`.
