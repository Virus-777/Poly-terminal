# Resting-Limit Hedge Management Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convert real-mode exits from reactive FAK-on-signal to resting GTC limit orders, with a pessimistic→upgrade hedge model and async PnL attribution.

**Architecture:** At entry the bot rests an emergency-main SELL at `unhedgedEmergencyMain`. When the opp BUY fills, `real-fill-tracker` calls `RealExecutor.onOppFilled`, which cancels the unhedged main and reposts the hedged trio (emergency main @ `hedgeEmergencyMain`, emergency opp @ `hedgeEmergencyOpp`, profit opp). Resting sells fill passively; the tracker attributes proceeds at known limit prices and finalizes realized PnL on full close. `checkExits` no longer dispatches reactive sells for real pairs (paper mode untouched) and instead cancels resting sells in the final `holdFinalSeconds`.

**Tech Stack:** TypeScript (ESM, `.js` import specifiers), `@polymarket/clob-client-v2`, vitest. Tests in `ts-server/tests/`. Run with `npm test` from `ts-server/`.

---

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `ts-server/src/models.ts` | `Pair` type | Add resting-limit price fields, `oppSold`, `restingProceeds`, idempotency flags |
| `ts-server/src/real-pnl.ts` | **new** — pure PnL helper | `computeRealClosePnl(p, settlement)` shared by tracker + resolution |
| `ts-server/src/executor.ts` | `IExecutor` interface | Add optional `onOppFilled?` / `cancelRestingSells?` |
| `ts-server/src/executor-real.ts` | real CLOB order lifecycle | Rewrite `buyPair` entry posts, add `onOppFilled` + `cancelRestingSells`, slim `sellPair` to `resolution` only (credit `restingProceeds`, cleanup-cancel) |
| `ts-server/src/workers/real-fill-tracker.ts` | observe fills | Call `onOppFilled` on opp fill; attribute proceeds + finalize PnL on resting-sell fills |
| `ts-server/src/engine.ts` | `checkExits` | Branch on `pair.mode`: real → hold-final cancel only; paper → unchanged reactive dispatch |

**Notes for the implementer (read once):**
- This repo uses ESM: import sibling modules with a `.js` suffix even though the source is `.ts` (e.g. `import { computeRealClosePnl } from './real-pnl.js'`).
- `STRAT_CFG.unhedgedEmergencyMain`, `hedgeEmergencyMain`, `hedgeEmergencyOpp` are **cents** (numbers like 30, 51, 57). Divide by 100 for a price.
- The SDK mock pattern lives in `ts-server/tests/executor-real.test.ts` — reuse `mockClob()` / `setupEngine()`.
- `clob.cancelOrders(hashes: string[])` returns a promise; treat failures as soft (try/catch, log, continue).
- "Full close" everywhere means `mainShares <= 0.5 && oppShares <= 0.5` (the existing tracker threshold).

---

## Task 1: Extend the `Pair` type

**Files:**
- Modify: `ts-server/src/models.ts:35-70`
- Test: `ts-server/tests/models.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `ts-server/tests/models.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import type { Pair } from '../src/models.js';

describe('Pair resting-limit fields', () => {
  it('accepts the new optional resting-limit fields', () => {
    const p: Pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
      sizeShares: 9, entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
      mainEmergencyLimit: 0.30,
      emergencyOppLimit: 0.57,
      profitOppLimit: 0.05,
      oppSold: false,
      restingProceeds: 0,
      hedgedUpgraded: false,
      holdFinalCancelled: false,
    };
    expect(p.mainEmergencyLimit).toBe(0.30);
    expect(p.restingProceeds).toBe(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- models` (from `ts-server/`)
Expected: FAIL — TS compile error, properties do not exist on type `Pair`.

- [ ] **Step 3: Add the fields**

In `ts-server/src/models.ts`, inside the `Pair` type, after the existing `oppPostedLimit?` / `profitExitLoggedSkip?` fields (around line 69), add:

```ts
  // ── Resting-limit hedge model (real mode) ──────────────────────────────────
  // Known limit prices for the resting SELL orders, so the fill-tracker can
  // attribute proceeds at the price we posted when it observes a fill.
  mainEmergencyLimit?: number;   // price of the resting emergency-main SELL
  emergencyOppLimit?: number;    // price of the resting emergency-opp SELL
  profitOppLimit?: number;       // price of the resting profit-opp SELL
  // True once an opp-sell leg (emergency opp or profit opp) has filled, so the
  // resolution path stops crediting a settlement payout for an opp leg we no
  // longer hold.
  oppSold?: boolean;
  // Running sum of proceeds from resting SELLs that have filled this pair's
  // lifetime. Used to finalize realized PnL on full close. Always real mode.
  restingProceeds?: number;
  // Idempotency: set once onOppFilled has upgraded the pair to hedged.
  hedgedUpgraded?: boolean;
  // Idempotency: set once the hold-final resting-sell cancellation has run.
  holdFinalCancelled?: boolean;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- models`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/models.ts ts-server/tests/models.test.ts
git commit -m "feat(ts-server): add resting-limit fields to Pair type"
```

---

## Task 2: PnL helper `computeRealClosePnl`

**Files:**
- Create: `ts-server/src/real-pnl.ts`
- Test: `ts-server/tests/real-pnl.test.ts`

The pair's cost basis is `mainEntryPrice·shares + (oppHeld ? oppEntryPrice·shares : 0)`. Realized PnL at close = `restingProceeds + mainSettlement + oppSettlement − cost`. The caller passes the settlement payouts (dollars) for any legs still held at close; for a full close via resting sells both are 0.

- [ ] **Step 1: Write the failing test**

Create `ts-server/tests/real-pnl.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { computeRealClosePnl } from '../src/real-pnl.js';
import type { Pair } from '../src/models.js';

function basePair(over: Partial<Pair> = {}): Pair {
  return {
    mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
    sizeShares: 10, entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
    restingProceeds: 0, ...over,
  };
}

describe('computeRealClosePnl', () => {
  it('unhedged emergency-main fill: proceeds = limit*shares, cost = entry*shares', () => {
    // main bought @0.55, emergency sold @0.30, no opp. 10 shares.
    const p = basePair({ restingProceeds: 0.30 * 10 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    expect(pnl).toBeCloseTo(0.30 * 10 - 0.55 * 10, 6);   // -2.5
  });

  it('hedged, both legs sold via resting limits: includes opp cost basis', () => {
    // main @0.55, opp @0.30, emergency main sold @0.51, emergency opp sold @0.57.
    const p = basePair({ oppEntryPrice: 0.30, restingProceeds: 0.51 * 10 + 0.57 * 10 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    const cost = 0.55 * 10 + 0.30 * 10;
    expect(pnl).toBeCloseTo(0.51 * 10 + 0.57 * 10 - cost, 6);
  });

  it('rotation resolution, main still held and won: settlement counts', () => {
    // main @0.55 held to resolution, won → $1*10 settlement. no opp, no resting sells.
    const p = basePair({ restingProceeds: 0 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 10, oppSettlement: 0 });
    expect(pnl).toBeCloseTo(10 - 0.55 * 10, 6);   // +4.5
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- real-pnl`
Expected: FAIL — cannot find module `../src/real-pnl.js`.

- [ ] **Step 3: Implement the helper**

Create `ts-server/src/real-pnl.ts`:

```ts
import type { Pair } from './models.js';

/**
 * Realized PnL for a real-mode pair at close.
 *
 *   cost     = mainEntry·shares + (oppHeld ? oppEntry·shares : 0)
 *   proceeds = restingProceeds (sum of filled resting-SELL proceeds)
 *            + mainSettlement + oppSettlement (resolution payouts for legs
 *              still held at close, in dollars)
 *   pnl      = proceeds − cost
 *
 * No taker-fee model — real fees come out of the SDK balance directly.
 */
export function computeRealClosePnl(
  p: Pair,
  settlement: { mainSettlement: number; oppSettlement: number },
): number {
  const oppHeld = p.oppEntryPrice !== null;
  const cost =
    p.mainEntryPrice * p.sizeShares +
    (oppHeld ? (p.oppEntryPrice as number) * p.sizeShares : 0);
  const proceeds =
    (p.restingProceeds ?? 0) + settlement.mainSettlement + settlement.oppSettlement;
  return proceeds - cost;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- real-pnl`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/real-pnl.ts ts-server/tests/real-pnl.test.ts
git commit -m "feat(ts-server): add computeRealClosePnl helper"
```

---

## Task 3: Extend `IExecutor` with optional real-only hooks

**Files:**
- Modify: `ts-server/src/executor.ts:16-32`

No new test — this is a type-only change exercised by Tasks 4–6. It must compile.

- [ ] **Step 1: Add the optional methods to the interface**

In `ts-server/src/executor.ts`, add to the `IExecutor` interface (after `onOrderBookFlush`):

```ts
  /**
   * Real mode only. Called by real-fill-tracker when the opp BUY leg fills.
   * Cancels the unhedged emergency-main order and posts the hedged trio
   * (emergency main, emergency opp, profit opp). No-op / absent in paper mode.
   */
  onOppFilled?(p: import('./models.js').Pair): Promise<void>;

  /**
   * Real mode only. Cancels any resting profit/emergency SELL limits for the
   * given pair and clears their order-ID fields. Used by the hold-final gate
   * and resolution cleanup. No-op / absent in paper mode.
   */
  cancelRestingSells?(p: import('./models.js').Pair): Promise<void>;
```

- [ ] **Step 2: Verify it compiles**

Run: `npm run build` (from `ts-server/`)
Expected: PASS — no type errors. (`PaperExecutor` does not implement these optional methods; that is allowed.)

- [ ] **Step 3: Commit**

```bash
git add ts-server/src/executor.ts
git commit -m "feat(ts-server): add optional onOppFilled/cancelRestingSells to IExecutor"
```

---

## Task 4: `buyPair` posts the unhedged emergency-main resting order

Rewrite the post-FAK signing block in `buyPair` so that at entry the bot posts **only** the opp BUY and the emergency-main SELL (priced at `unhedgedEmergencyMain`). Remove the entry-time signing of `profitMain`, `profitOpp`, and `emergencyOpp` — those move to `onOppFilled` (Task 5). Store `mainEmergencyLimit` and capture `mainEmergencyOrderID`.

**Files:**
- Modify: `ts-server/src/executor-real.ts:296-422` (`buyPair`)
- Test: `ts-server/tests/executor-real.test.ts`

- [ ] **Step 1: Update the existing buyPair test + add the emergency-main assertion**

Replace the test `'posts main FAK and pre-signs opp + sell legs concurrently; ...'` (lines 45-67) in `ts-server/tests/executor-real.test.ts` with:

```ts
  it('posts main FAK, opp BUY, and an unhedged emergency-main SELL at entry', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });

    expect(clob.createMarketOrder).toHaveBeenCalled();   // main FAK signed
    const p = eng.state.pair!;
    expect(p).not.toBeNull();
    expect(p.mainSide).toBe('up');
    expect(p.sizeShares).toBeCloseTo(9, 6);
    expect(p.mainEntryPrice).toBeCloseTo(0.55, 4);
    expect(p.oppEntryPrice).toBeNull();
    expect(p.mode).toBe('real');
    expect(p.mainOrderID).toBeDefined();
    expect(p.oppOrderID).toBeDefined();

    // Emergency main rests at the UNHEDGED price from entry.
    expect(p.mainEmergencyOrderID).toBeDefined();
    expect(p.mainEmergencyLimit).toBeCloseTo(STRAT_CFG.unhedgedEmergencyMain / 100, 6);
    expect(p.hedgedUpgraded).toBeFalsy();

    // Three posts at entry: main FAK, opp BUY, emergency main. No more.
    expect(clob.postOrder).toHaveBeenCalledTimes(3);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- executor-real`
Expected: FAIL — `postOrder` called 2 times (not 3), `mainEmergencyLimit` undefined.

- [ ] **Step 3: Rewrite the post-FAK block**

In `ts-server/src/executor-real.ts`, replace the entire concurrent-sign block (the `try { const mainEntryCents ... } catch` starting at line 354 and ending at line 418) with:

```ts
      // Concurrent sign of opp BUY + the unhedged emergency-main SELL at the
      // actual entry price + actual size. Both are postable now: the opp BUY
      // needs USDC (held), the emergency main is a SELL on main shares (held
      // from the FAK fill). profit-opp / emergency-opp are SELLs on opp shares
      // we do not own yet — they post in onOppFilled once the opp BUY fills.
      try {
        const mainEntryCents = mainEntryPrice * 100;
        const oppLimitCents = Math.max(1, Math.min(99, 99 - mainEntryCents - STRAT_CFG.hedgeOffset));
        const oppLimit = oppLimitCents / 100;
        s.pair.oppPostedLimit = oppLimit;

        const emergencyMainPrice = STRAT_CFG.unhedgedEmergencyMain / 100;
        s.pair.mainEmergencyLimit = emergencyMainPrice;
        s.pair.restingProceeds = 0;

        const [oppSigned, emergencyMainSigned] = await Promise.all([
          this.pipeline!.signLimit('opp', {
            side: 'BUY', tokenID: oppToken, price: oppLimit, size: sizeShares,
          }),
          this.pipeline!.signLimit('emergencyMain', {
            side: 'SELL', tokenID: mainToken, price: emergencyMainPrice, size: sizeShares,
          }),
        ]);

        // Post the opp BUY. Wrapped so a post failure after the FAK fill leaves
        // the (real) main position intact for the tracker to reconcile.
        try {
          const oppResp = await this.engine.clob!.postOrder(oppSigned, OrderType.GTC);
          s.pair.oppOrderID = String(oppResp.orderID ?? '');
          this.engine.log('strategy',
            `Real opp BUY ${(a.mainSide === 'up' ? 'DOWN' : 'UP')} @ ${oppLimit.toFixed(4)} ` +
            `posted (orderID ${s.pair.oppOrderID!.slice(-8)})`);
        } catch (e) {
          this.engine.log('strategy',
            `Real opp BUY post FAILED: ${e instanceof Error ? e.message : String(e)} — ` +
            `pair remains unhedged; manual intervention may be required`, 'error');
        }

        // Post the unhedged emergency-main resting SELL.
        try {
          const emResp = await this.engine.clob!.postOrder(emergencyMainSigned, OrderType.GTC);
          s.pair.mainEmergencyOrderID = String(emResp.orderID ?? '');
          this.engine.log('strategy',
            `Real emergency main ${a.mainSide.toUpperCase()} resting SELL @ ` +
            `${emergencyMainPrice.toFixed(4)} (unhedged) posted ` +
            `(orderID ${s.pair.mainEmergencyOrderID!.slice(-8)})`);
        } catch (e) {
          this.engine.log('strategy',
            `Real emergency main resting SELL post FAILED: ` +
            `${e instanceof Error ? e.message : String(e)}`, 'error');
        }

        this.engine.broadcastStrategyState();
      } catch (e) {
        this.engine.log('strategy',
          `Real BuyPair: post-FAK signing/posting FAILED: ${e instanceof Error ? e.message : String(e)}. ` +
          `Main shares (${sizeShares.toFixed(2)}) are HELD on the CLOB; pair state is partial. ` +
          `Real-fill-tracker may reconcile via positions; otherwise manual cleanup required.`, 'error');
        this.pipeline?.clear();
        this.pipeline = null;
      }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- executor-real`
Expected: the rewritten buyPair test PASSES. (Other tests in the file may still fail — Tasks 7–8 fix the reactive-exit tests. That is expected at this point.)

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/executor-real.ts ts-server/tests/executor-real.test.ts
git commit -m "feat(ts-server): rest unhedged emergency-main SELL at entry"
```

---

## Task 5: `onOppFilled` upgrades the pair to hedged

When the opp BUY fills: cancel the unhedged emergency-main order, repost emergency main at `hedgeEmergencyMain`, post emergency opp at `hedgeEmergencyOpp`, post profit opp at the profit price (`sellOppCents = 5` → 0.05, preserving current behavior). Idempotent via `hedgedUpgraded`.

**Files:**
- Modify: `ts-server/src/executor-real.ts` (add method, import nothing new)
- Test: `ts-server/tests/executor-real.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `ts-server/tests/executor-real.test.ts` (new `describe` block). Note the `mockClob()` in this file lacks `cancelOrders` — extend the local mock inline:

```ts
describe('RealExecutor.onOppFilled (hedge upgrade)', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('cancels unhedged emergency main and posts hedged trio', async () => {
    const { eng, clob } = setupEngine();
    (clob as any).cancelOrders = vi.fn(async (_ids: string[]) => ({ success: true }));
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    const unhedgedID = p.mainEmergencyOrderID!;
    p.oppEntryPrice = 0.30;   // tracker would set this just before calling onOppFilled

    clob.postOrder.mockClear();
    await eng.realExecutor.onOppFilled!(p);

    // Cancelled the unhedged emergency-main order by its id.
    expect((clob as any).cancelOrders).toHaveBeenCalledWith([unhedgedID]);
    // Posted three hedged legs.
    expect(clob.postOrder).toHaveBeenCalledTimes(3);
    expect(p.hedgedUpgraded).toBe(true);
    expect(p.mainEmergencyLimit).toBeCloseTo(STRAT_CFG.hedgeEmergencyMain / 100, 6);
    expect(p.emergencyOppLimit).toBeCloseTo(STRAT_CFG.hedgeEmergencyOpp / 100, 6);
    expect(p.profitOppLimit).toBeCloseTo(0.05, 6);
    expect(p.emergencyOppOrderID).toBeDefined();
    expect(p.profitOppOrderID).toBeDefined();
    expect(p.mainEmergencyOrderID).not.toBe(unhedgedID);   // reposted, new id
  });

  it('is idempotent — second call posts nothing', async () => {
    const { eng, clob } = setupEngine();
    (clob as any).cancelOrders = vi.fn(async () => ({ success: true }));
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    p.oppEntryPrice = 0.30;
    await eng.realExecutor.onOppFilled!(p);
    clob.postOrder.mockClear();
    (clob as any).cancelOrders.mockClear();
    await eng.realExecutor.onOppFilled!(p);
    expect(clob.postOrder).not.toHaveBeenCalled();
    expect((clob as any).cancelOrders).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- executor-real`
Expected: FAIL — `onOppFilled` is undefined.

- [ ] **Step 3: Implement `onOppFilled`**

In `ts-server/src/executor-real.ts`, add this method to the `RealExecutor` class (place it after `onRotation`, before `sellPair`):

```ts
  /**
   * Opp BUY filled → upgrade from unhedged to hedged. Cancels the unhedged
   * emergency-main resting order and posts the hedged trio. Idempotent.
   */
  async onOppFilled(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (p.mode !== 'real') return;
    if (this.engine.clob === null || this.pipeline === null) return;
    if (p.hedgedUpgraded) return;
    p.hedgedUpgraded = true;   // set first so a re-entrant call no-ops

    const s = this.engine.state;
    if (s.market === null) return;
    const mainToken = p.mainSide === 'up' ? s.market.upToken : s.market.downToken;
    const oppToken = p.mainSide === 'up' ? s.market.downToken : s.market.upToken;

    // 1) Cancel the unhedged emergency-main resting order.
    if (p.mainEmergencyOrderID && p.mainEmergencyOrderID.length > 0) {
      try {
        await this.engine.clob.cancelOrders([p.mainEmergencyOrderID]);
        this.engine.log('strategy',
          `Real hedge upgrade: cancelled unhedged emergency main ` +
          `(orderID ${p.mainEmergencyOrderID.slice(-8)})`);
      } catch (e) {
        this.engine.log('strategy',
          `Real hedge upgrade: cancel unhedged emergency main FAILED: ` +
          `${e instanceof Error ? e.message : String(e)}`, 'warn');
      }
      p.mainEmergencyOrderID = undefined;
    }

    // 2) Repost emergency main at the hedged price.
    const hedgedMainPrice = STRAT_CFG.hedgeEmergencyMain / 100;
    const emergencyOppPrice = STRAT_CFG.hedgeEmergencyOpp / 100;
    const sellOppCents = 5;   // profit-opp price (preserved from prior buyPair logic)
    const profitOppPrice = Math.max(0.01, Math.min(0.99, sellOppCents / 100));

    try {
      const mainSigned = await this.pipeline.signLimit('emergencyMain', {
        side: 'SELL', tokenID: mainToken, price: hedgedMainPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(mainSigned, OrderType.GTC);
      p.mainEmergencyOrderID = String(resp.orderID ?? '');
      p.mainEmergencyLimit = hedgedMainPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: repost emergency main FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    // 3) Post emergency opp.
    try {
      const oppSigned = await this.pipeline.signLimit('emergencyOpp', {
        side: 'SELL', tokenID: oppToken, price: emergencyOppPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(oppSigned, OrderType.GTC);
      p.emergencyOppOrderID = String(resp.orderID ?? '');
      p.emergencyOppLimit = emergencyOppPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: post emergency opp FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    // 4) Post profit opp.
    try {
      const profitSigned = await this.pipeline.signLimit('profitOpp', {
        side: 'SELL', tokenID: oppToken, price: profitOppPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(profitSigned, OrderType.GTC);
      p.profitOppOrderID = String(resp.orderID ?? '');
      p.profitOppLimit = profitOppPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: post profit opp FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    this.engine.log('strategy',
      `Real hedge upgrade complete: emergency main @ ${hedgedMainPrice.toFixed(4)}, ` +
      `emergency opp @ ${emergencyOppPrice.toFixed(4)}, profit opp @ ${profitOppPrice.toFixed(4)}`);
    this.engine.broadcastStrategyState();
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- executor-real`
Expected: the two `onOppFilled` tests PASS.

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/executor-real.ts ts-server/tests/executor-real.test.ts
git commit -m "feat(ts-server): RealExecutor.onOppFilled hedge upgrade"
```

---

## Task 6: `cancelRestingSells` + slim `sellPair` to resolution-only

Add `cancelRestingSells` (cancels the three resting SELLs and clears their IDs). Rewrite `sellPair`: keep only the `resolution` branch, rebuilt to use `restingProceeds` + `computeRealClosePnl`, and best-effort cancel resting orders before clearing. Delete the `profit` and `emergency` branches (real pairs no longer receive those reasons — Task 7).

**Files:**
- Modify: `ts-server/src/executor-real.ts` — add `cancelRestingSells`; replace `sellPair` body (lines 46-226); remove `captureProfitOrderIDs` (lines 232-272, now unused)
- Test: `ts-server/tests/executor-real.test.ts`

- [ ] **Step 1: Write the failing tests**

In `ts-server/tests/executor-real.test.ts`, **delete** these now-obsolete tests (they assert the removed reactive branches):
- `'profit: posts the cached profitMain + profitOpp via postOrders batch'`
- `'emergency (hedged): signs fresh main FAK ...'`
- the entire `describe('Bug-fix: profit-exit error handling and orderID capture', ...)` block
- the entire `describe('Bug-fix: profit-exit idempotency and per-order errorMsg parsing', ...)` block
- the entire `describe('C4 regression: emergency sellCap uses Math.min ...', ...)` block
- the entire `describe('C3 regression: emergency FAK 0-fill leaves pair untouched', ...)` block

Then **replace** the `'resolution: ...'` test with:

```ts
  it('resolution: no SDK posts; realRealizedPnl accumulates from settlement, pair cleared', async () => {
    const { eng, clob } = setupEngine();
    (clob as any).cancelOrders = vi.fn(async () => ({ success: true }));
    eng.state.targetPrice = 100000;
    eng.state.chainlinkPrice = 100500;  // up wins
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    const beforePnl = eng.state.realRealizedPnl;
    clob.postOrder.mockClear();
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'resolution' });
    expect(clob.postOrder).not.toHaveBeenCalled();
    expect(eng.state.pair).toBeNull();
    // main (up) won @ entry 0.55, opp held @0.30: pnl = 1*9 - (0.55*9 + 0.30*9)
    expect(eng.state.realRealizedPnl).toBeCloseTo(beforePnl + (9 - (0.55 * 9 + 0.30 * 9)), 4);
  });
```

Add a new test for `cancelRestingSells`:

```ts
describe('RealExecutor.cancelRestingSells', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('cancels the three resting SELL ids and clears them, leaves opp BUY', async () => {
    const { eng, clob } = setupEngine();
    const cancelOrders = vi.fn(async (_ids: string[]) => ({ success: true }));
    (clob as any).cancelOrders = cancelOrders;
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    p.mainEmergencyOrderID = 'em-1';
    p.emergencyOppOrderID = 'eo-1';
    p.profitOppOrderID = 'po-1';
    const oppBuyID = p.oppOrderID;

    await eng.realExecutor.cancelRestingSells!(p);

    const cancelledIDs = cancelOrders.mock.calls.flatMap((c: any[]) => c[0]);
    expect(cancelledIDs).toEqual(expect.arrayContaining(['em-1', 'eo-1', 'po-1']));
    expect(cancelledIDs).not.toContain(oppBuyID);   // opp BUY left resting
    expect(p.mainEmergencyOrderID).toBeUndefined();
    expect(p.emergencyOppOrderID).toBeUndefined();
    expect(p.profitOppOrderID).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm test -- executor-real`
Expected: FAIL — `cancelRestingSells` undefined; resolution test PnL mismatch (current resolution branch uses a different cost model).

- [ ] **Step 3: Add `cancelRestingSells` and rewrite `sellPair`**

In `ts-server/src/executor-real.ts`:

(a) Add the import at the top (after the existing `STRAT_CFG` import):

```ts
import { computeRealClosePnl } from './real-pnl.js';
```

(b) Add the method (place after `onOppFilled`):

```ts
  /**
   * Cancel the resting profit/emergency SELL limits and clear their ids so the
   * fill-tracker does not later mistake the cancellation for a fill. Leaves the
   * opp BUY resting. Best-effort; failures are logged, not thrown.
   */
  async cancelRestingSells(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (this.engine.clob === null) return;
    const ids = [p.mainEmergencyOrderID, p.emergencyOppOrderID, p.profitOppOrderID]
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (ids.length === 0) return;
    try {
      await this.engine.clob.cancelOrders(ids);
      this.engine.log('strategy',
        `Real: cancelled ${ids.length} resting sell order(s) [${ids.map(i => i.slice(-8)).join(',')}]`);
    } catch (e) {
      this.engine.log('strategy',
        `Real: cancelRestingSells FAILED: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
    p.mainEmergencyOrderID = undefined;
    p.emergencyOppOrderID = undefined;
    p.profitOppOrderID = undefined;
  }
```

(c) Replace the entire `sellPair` method (lines 46-226) with:

```ts
  private async sellPair(
    a: Extract<Action, { kind: 'SellPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;
    // Real pairs only ever receive 'resolution' now (rotation-driven). Reactive
    // profit/emergency exits are resting limit orders observed by the tracker.
    if (a.reason !== 'resolution') return;

    // Best-effort: clear any resting sells before the market resolves so they
    // do not orphan onto the resolved market.
    await this.cancelRestingSells(p);

    const ref = s.chainlinkPrice > 0 ? s.chainlinkPrice : s.btcPrice;
    const upWon = ref > s.targetPrice;
    const mainWon = (p.mainSide === 'up') === upWon;
    const oppHeld = p.oppEntryPrice !== null;
    const oppWon = oppHeld && !mainWon;

    // A leg settles only if it is STILL held at resolution. Main is sold iff a
    // resting emergency-main fill set mainExit; opp is sold iff oppSold is set.
    const mainStillHeld = p.mainExit === null;
    const oppStillHeld = oppHeld && !p.oppSold;
    const mainSettlement = (mainStillHeld && mainWon) ? p.sizeShares : 0;
    const oppSettlement = (oppStillHeld && oppWon) ? p.sizeShares : 0;

    const pnl = computeRealClosePnl(p, { mainSettlement, oppSettlement });
    s.realRealizedPnl += pnl;
    s.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : s.lastProfitExitTs;
    this.engine.recordPnlPoint();
    this.engine.log('strategy',
      `Real resolution: main ${mainWon ? 'WON' : 'LOST'} ref ${ref.toFixed(2)} vs ` +
      `target ${s.targetPrice.toFixed(2)} pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
      `cum $${s.realRealizedPnl.toFixed(2)}`);
    if (mainStillHeld) {
      this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
    }
    if (oppStillHeld) {
      const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
      this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
    }
    s.pair = null;
    if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
    this.engine.broadcastStrategyState();
  }
```

(d) Delete the now-unused `captureProfitOrderIDs` method (originally lines 232-272).

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm test -- executor-real`
Expected: PASS for the resolution + `cancelRestingSells` tests and the remaining BUY-FAK / warmup / clob-null tests. No references to deleted tests remain.

- [ ] **Step 5: Verify build (catches dangling references to `captureProfitOrderIDs`/`OrderType` usage)**

Run: `npm run build`
Expected: PASS. If `OrderType` is now unused, remove it from the import line.

- [ ] **Step 6: Commit**

```bash
git add ts-server/src/executor-real.ts ts-server/tests/executor-real.test.ts
git commit -m "feat(ts-server): resolution-only sellPair + cancelRestingSells"
```

---

## Task 7: `checkExits` — real pairs hold-final cancel, paper unchanged

Real pairs: no reactive bid-based dispatch; in the final `holdFinalSeconds`, cancel resting sells once. Paper pairs: keep the existing reactive profit/emergency dispatch verbatim.

**Files:**
- Modify: `ts-server/src/engine.ts:477-541` (`checkExits`)
- Test: `ts-server/tests/engine-checkexits.test.ts` (new)

- [ ] **Step 1: Write the failing test**

Create `ts-server/tests/engine-checkexits.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BotEngine } from '../src/engine.js';
import { STRAT_CFG } from '../src/config.js';

function engineWithMarket(endInSeconds: number): BotEngine {
  const e = new BotEngine();
  e.state.market = {
    slug: 'btc-updown-5m', conditionId: '0xc', upToken: '0xup', downToken: '0xdown',
    endTs: Math.floor(Date.now() / 1000) + endInSeconds, upPrice: 0.5, downPrice: 0.5,
  };
  e.state.upBids = new Map([[0.30, 50]]);   // bid at the emergency level
  return e;
}

describe('checkExits — real mode', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('does NOT dispatch reactive SellPair for a real pair even when bid is at emergency', () => {
    const e = engineWithMarket(120);   // well before hold-final
    e.clob = {} as any;
    const apply = vi.spyOn(e, 'applyAction');
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null, sizeShares: 9,
      entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
      mainEmergencyOrderID: 'em-1',
    };
    (e as any).checkExits();
    expect(apply).not.toHaveBeenCalled();
  });

  it('cancels resting sells once inside hold-final window', async () => {
    const e = engineWithMarket(STRAT_CFG.holdFinalSeconds - 5);   // inside hold-final
    e.clob = {} as any;
    const cancel = vi.fn(async () => {});
    e.realExecutor = { cancelRestingSells: cancel } as any;
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: 0.30, sizeShares: 9,
      entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
      mainEmergencyOrderID: 'em-1', emergencyOppOrderID: 'eo-1',
    };
    (e as any).checkExits();
    (e as any).checkExits();   // second call must NOT cancel again
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(e.state.pair!.holdFinalCancelled).toBe(true);
  });
});

describe('checkExits — paper mode unchanged', () => {
  beforeEach(() => { STRAT_CFG.paperMode = true; });

  it('still dispatches reactive emergency for a paper pair', () => {
    const e = engineWithMarket(120);
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.targetPrice = 100000;
    e.state.btcPrice = 99000;   // up main, btc below target → thesis reversed
    e.state.upBids = new Map([[0.20, 50]]);   // bid below unhedged emergency (0.30)
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null, sizeShares: 9,
      entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'paper',
    };
    (e as any).checkExits();
    expect(apply).toHaveBeenCalledWith({ kind: 'SellPair', reason: 'emergency' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- engine-checkexits`
Expected: FAIL — real pair currently dispatches reactive emergency (no mode branch yet); `holdFinalCancelled` never set.

- [ ] **Step 3: Rewrite `checkExits`**

In `ts-server/src/engine.ts`, replace the body of `checkExits` from the hold-final gate onward. Specifically, replace lines 496-540 (from the `// Hold-to-resolution gate:` comment through the closing `}` of the final `if/else if`) with:

```ts
    const tRemaining = s.market.endTs - Date.now() / 1000;
    const p = s.pair;

    // ── Real pairs: resting-limit model ──────────────────────────────────────
    // No reactive bid-based dispatch — the resting GTC SELLs fill passively.
    // In the final holdFinalSeconds, cancel them once so the position rides to
    // resolution.
    if (p.mode === 'real') {
      if (tRemaining <= STRAT_CFG.holdFinalSeconds && !p.holdFinalCancelled) {
        p.holdFinalCancelled = true;
        void this.realExecutor.cancelRestingSells?.(p);
      }
      return;
    }

    // ── Paper pairs: reactive dispatch (unchanged) ───────────────────────────
    // Hold-to-resolution gate: inside the last N seconds, don't sell anything.
    if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
    if (mainBids.size === 0) return;

    const bestMainBid = maxKey(mainBids);
    const sellMainLimit = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
    const emergencyMain = STRAT_CFG.hedgeEmergencyMain / 100;

    const btc = s.btcPrice;
    const target = s.targetPrice;
    const buffer = STRAT_CFG.emergencyReversalBuffer;
    const thesisReversed = target > 0 && (
      (p.mainSide === 'up' && btc < target - buffer) ||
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
```

> Keep the lines ABOVE the hold-final gate as-is: the `s.market === null` / `s.pair === null` / `mainExit !== null` early returns (477-481) and the real-pair clob-null guard (483-494). The `const p = s.pair` line above replaces the later `const p = s.pair` that was at line 506 — make sure there is exactly one `const p` declaration.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- engine-checkexits`
Expected: PASS (3 tests).

- [ ] **Step 5: Run the full suite to catch paper-mode regressions**

Run: `npm test`
Expected: paper executor + strategy tests still PASS. (Tracker tests addressed in Task 8.)

- [ ] **Step 6: Commit**

```bash
git add ts-server/src/engine.ts ts-server/tests/engine-checkexits.test.ts
git commit -m "feat(ts-server): checkExits resting-limit model for real, paper unchanged"
```

---

## Task 8: Tracker — invoke `onOppFilled`, attribute proceeds, finalize PnL

On opp fill → call `executor.onOppFilled`. On a tracked resting-SELL disappearing while its position shrank → credit `restingProceeds` at the known limit price, set `mainExit`/`oppSold` markers. On full close → finalize PnL via `computeRealClosePnl` and clear the pair.

**Files:**
- Modify: `ts-server/src/workers/real-fill-tracker.ts`
- Test: `ts-server/tests/real-fill-tracker.test.ts`

- [ ] **Step 1: Write the failing tests**

Add to `ts-server/tests/real-fill-tracker.test.ts`:

```ts
  it('invokes realExecutor.onOppFilled when the opp BUY fills', async () => {
    const e = eng();
    const onOppFilled = vi.fn(async () => {});
    e.realExecutor = { onOppFilled } as any;
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
      sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
      mainExit: null, mode: 'real', oppOrderID: 'opp-1', restingProceeds: 0,
    };
    let first = true;
    const getOpenOrders = vi.fn(async () => {
      if (first) { first = false; return { data: [{ id: 'opp-1', asset_id: '0xdown', price: '0.30', size_matched: '0' }] }; }
      return { data: [] };
    });
    e.clob = { getOpenOrders } as any;
    const ctrl = new AbortController();
    const pr = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [
      { asset: '0xdown', label: 'DOWN', size: 9, avgPrice: 0.30, curPrice: 0.30, createdAt: '' },
    ] });
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort();
    await pr;
    expect(onOppFilled).toHaveBeenCalled();
  });

  it('credits restingProceeds and finalizes PnL on full close via a resting sell', async () => {
    const e = eng();
    e.realExecutor = { onOppFilled: async () => {} } as any;
    // Unhedged pair: only main held (9 sh @0.55), emergency-main resting @0.30.
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
      sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
      mainExit: null, mode: 'real', mainEmergencyOrderID: 'em-1',
      mainEmergencyLimit: 0.30, restingProceeds: 0,
    };
    let first = true;
    const getOpenOrders = vi.fn(async () => {
      if (first) { first = false; return { data: [{ id: 'em-1', asset_id: '0xup', price: '0.30', size_matched: '0' }] }; }
      return { data: [] };   // em-1 gone → emergency main filled
    });
    e.clob = { getOpenOrders } as any;
    const before = e.state.realRealizedPnl;
    const ctrl = new AbortController();
    const pr = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [] });  // no shares left
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort();
    await pr;
    expect(e.state.pair).toBeNull();
    // proceeds 0.30*9, cost 0.55*9 → pnl ≈ -2.25
    expect(e.state.realRealizedPnl).toBeCloseTo(before + (0.30 * 9 - 0.55 * 9), 4);
  });
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test -- real-fill-tracker`
Expected: FAIL — `onOppFilled` not invoked; PnL not finalized (current `handleLegFill` records no PnL).

- [ ] **Step 3: Rewrite the tracker fill handling**

In `ts-server/src/workers/real-fill-tracker.ts`:

(a) Add the import at the top (after the `Position` import):

```ts
import { computeRealClosePnl } from '../real-pnl.js';
```

(b) Replace the `tracked` loop + opp-delta reconciliation block (lines 61-84) with a version that passes the engine and uses the new handler:

```ts
    const tracked: Array<['opp' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency', string | undefined]> = [
      ['opp',           p.oppOrderID],
      ['profitOpp',     p.profitOppOrderID],
      ['emergencyOpp',  p.emergencyOppOrderID],
      ['mainEmergency', p.mainEmergencyOrderID],
    ];

    for (const [intent, id] of tracked) {
      if (!id) continue;
      if (prevOpenIDs.has(id) && !currentIDs.has(id)) {
        // I2: a late opp fill after the pair is half-closed would create a
        // phantom hedge; skip opp reconciliation in that case.
        if (intent === 'opp' && p.mainExit !== null) continue;
        await handleLegFill(engine, intent, p, oppShares, mainShares);
      }
    }

    // Reconcile opp fill via position delta even if the orderID wasn't tracked.
    if (p.oppEntryPrice === null && p.mainExit === null && oppShares >= p.sizeShares - 0.5) {
      await handleLegFill(engine, 'opp', p, oppShares, mainShares);
    }
```

(c) Replace the `handleLegFill` function (lines 90-116) with:

```ts
async function handleLegFill(
  engine: BotEngine,
  intent: 'opp' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency',
  p: NonNullable<BotEngine['state']['pair']>,
  oppShares: number,
  mainShares: number,
): Promise<void> {
  if (intent === 'opp' && p.oppEntryPrice === null) {
    p.oppEntryPrice = p.oppPostedLimit ?? 0;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'buy', p.oppEntryPrice, 'opp');
    engine.broadcastStrategyState();
    engine.log('strategy',
      `Real tracker: opp BUY filled ${oppSide.toUpperCase()} ` +
      `(orderID ${p.oppOrderID?.slice(-8) ?? '?'})`);
    // Upgrade unhedged → hedged.
    await engine.realExecutor.onOppFilled?.(p);
    return;
  }

  // A resting SELL filled → credit proceeds at its known limit price and mark
  // which leg sold (for the resolution settlement calc).
  if (intent === 'mainEmergency') {
    const price = p.mainEmergencyLimit ?? 0;
    p.restingProceeds = (p.restingProceeds ?? 0) + price * p.sizeShares;
    // Set mainExit so the I2 guard + resolution "main still held" logic agree.
    p.mainExit = { sellPrice: price, proceeds: price * p.sizeShares, oppSellLimit: p.emergencyOppLimit ?? 0, ts: Date.now() / 1000 };
    p.mainEmergencyOrderID = undefined;
    engine.broadcastTrade(p.mainSide, 'sell', price, 'emergency');
    engine.log('strategy', `Real tracker: emergency main filled @ ${price.toFixed(4)}`);
  } else if (intent === 'emergencyOpp' || intent === 'profitOpp') {
    const price = intent === 'emergencyOpp' ? (p.emergencyOppLimit ?? 0) : (p.profitOppLimit ?? 0);
    p.restingProceeds = (p.restingProceeds ?? 0) + price * p.sizeShares;
    p.oppSold = true;
    if (intent === 'emergencyOpp') p.emergencyOppOrderID = undefined;
    else p.profitOppOrderID = undefined;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'sell', price, intent === 'emergencyOpp' ? 'opp-exit' : 'profit-opp');
    engine.log('strategy', `Real tracker: ${intent} filled @ ${price.toFixed(4)}`);
  }

  // Full close → finalize realized PnL (no settlement: nothing held).
  if (mainShares <= 0.5 && oppShares <= 0.5) {
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    engine.state.realRealizedPnl += pnl;
    engine.state.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : engine.state.lastProfitExitTs;
    engine.recordPnlPoint();
    engine.state.pair = null;
    engine.broadcastStrategyState();
    engine.log('strategy',
      `Real tracker: pair closed via resting limits, pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
      `cum $${engine.state.realRealizedPnl.toFixed(2)}`);
  }
}
```

> The `mainEmergency` intent string is kept (not renamed to `emergencyMain`) to match the existing tracker naming. The pair field it reads is `mainEmergencyOrderID`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test -- real-fill-tracker`
Expected: PASS — existing opp-fill tests + the two new tests. (The existing opp-fill tests now also exercise `onOppFilled?.()`; since those tests set `e.realExecutor` to a `RealExecutor` without a pipeline, `onOppFilled` early-returns harmlessly. If an existing test left `realExecutor` undefined, set `e.realExecutor = { onOppFilled: async () => {} } as any` in that test's setup.)

- [ ] **Step 5: Commit**

```bash
git add ts-server/src/workers/real-fill-tracker.ts ts-server/tests/real-fill-tracker.test.ts
git commit -m "feat(ts-server): tracker invokes onOppFilled + async PnL on resting fills"
```

---

## Task 9: Full-suite green + build

**Files:**
- Possibly Modify: any test left asserting removed behavior

- [ ] **Step 1: Run the whole suite**

Run: `npm test` (from `ts-server/`)
Expected: all PASS. If `order-pipeline.test.ts` asserts the old `PipelineIntent` union or signatures, update it to include `'emergencyMain'` (already added in the working tree).

- [ ] **Step 2: Build**

Run: `npm run build`
Expected: no type errors. Remove any now-unused imports flagged (`OrderType` in `executor-real.ts` if no longer referenced).

- [ ] **Step 3: Grep for dead references**

Run: `git grep -n "captureProfitOrderIDs\|profitMainOrderID\|reason === 'profit'\|reason === 'emergency'" ts-server/src`
Expected: no remaining references in `executor-real.ts` (paper executor + strategy type may still reference `'profit'`/`'emergency'` — that is correct; paper still uses them).

- [ ] **Step 4: Commit any fixups**

```bash
git add -A ts-server
git commit -m "test(ts-server): green suite for resting-limit hedge model"
```

---

## Self-Review Notes (for the implementer)

- **Spec coverage:** entry posts (Task 4) ✓; opp-fill upgrade (Task 5) ✓; opp-never-fills = unhedged main rests (Task 4, nothing cancels it) ✓; hold-final cancel (Task 7) ✓; resolution cleanup + PnL (Task 6) ✓; async proceeds attribution (Task 8) ✓; remove reactive exits for real only (Task 7) ✓; paper untouched (Task 7 guard + Task 9 grep) ✓.
- **`mainExit` decision:** kept — set by the tracker when emergency-main fills, reused for the I2 guard and the resolution "main still held" test. (Resolves the spec's open question in favor of keeping it.)
- **Partial-fill limitation:** proceeds attribution assumes a resting SELL fully fills at its limit (`price * sizeShares`). Documented as out-of-scope in the spec.
- **Type consistency:** tracker intent strings `'mainEmergency'`/`'emergencyOpp'`/`'profitOpp'`/`'opp'` map to pair fields `mainEmergencyOrderID`/`emergencyOppOrderID`/`profitOppOrderID`/`oppOrderID`. Pipeline intents are `'opp'|'profitMain'|'profitOpp'|'emergencyOpp'|'emergencyMain'`.
