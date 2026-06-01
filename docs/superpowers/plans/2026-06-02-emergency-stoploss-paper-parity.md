# Emergency Stop-Loss + Paper/Real Parity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. TDD, checkbox steps, commit per task.

**Goal:** Make emergency-main and profit-opp reactive stop-losses (fire when price *drops* to a threshold) instead of resting limits, and make paper mode mirror the corrected real lifecycle.

**Architecture:** A hedged pair has exactly two resting limits (opp BUY, emergency-opp take-profit @ `hedgeEmergencyOpp`) and two reactive stop-losses monitored on every book flush (emergency-main: main bid ≤ `unhedged`/`hedgeEmergencyMain` + thesis-reversed; profit-opp: opp bid ≤ `oppStopFloor`). No main take-profit — main rides to resolution unless stopped out. Both executors share this lifecycle; `checkExits` drives the reactive triggers for both modes.

**Decisions (locked with user):**
- emergency-main = reactive stop-loss, keep the thesis-reversed gate.
- profit-opp = reactive stop-loss on the opp leg (opp bid ≤ floor), NOT a resting limit.
- emergency-opp = resting take-profit (opp bid ≥ `hedgeEmergencyOpp`), unchanged.
- Remove paper's reactive main take-profit (real has none).
- Pessimistic→upgrade hedge (unhedged at entry; upgrade when opp BUY fills).

---

## SellPair reason semantics (new)

`Action` SellPair `reason`:
- `'emergency'` — main stop-loss (sell the main leg).
- `'oppStop'` — opp stop-loss (sell the opp leg at the floor). **NEW.**
- `'resolution'` — settlement at market rotation.
- `'profit'` — **REMOVED** (no main take-profit anymore).

emergency-opp take-profit is NOT a SellPair — it's a resting limit (real: posted GTC + observed by fill-tracker; paper: simulated on book flush).

---

## Task 1: config — add `oppStopFloor`

**Files:** Modify `ts-server/src/config.ts`. Test: `ts-server/tests/` (none needed; covered by usage).

- [ ] **Step 1:** In `StratCfg` type add `oppStopFloor: number;` near `unhedgedEmergencyMain`. In `STRAT_CFG` add `oppStopFloor: num('STRAT_OPP_STOP_FLOOR', 5),`. In `STRAT_META` add an entry:
```ts
  oppStopFloor: { label: 'Opp stop floor', section: 'Risk', unit: '¢', kind: 'number', description: 'Reactive opp-leg stop-loss: sell the opp leg when its bid drops to/below this many cents (salvage a losing hedge before resolution pays 0).' },
```
- [ ] **Step 2:** `cd ts-server && npm run build` → clean.
- [ ] **Step 3:** Commit `feat(ts-server): add oppStopFloor config (reactive opp stop-loss)`.

---

## Task 2: strategy.ts — Action union

**Files:** Modify `ts-server/src/strategy.ts`. Test: `ts-server/tests/strategy.test.ts` (should still pass — computeActions returns only BuyPair).

- [ ] **Step 1:** Change the `Action` union SellPair line to:
```ts
  | { kind: 'SellPair'; reason: 'emergency' | 'oppStop' | 'resolution' };
```
Update the adjacent comment to describe: `emergency` = main stop-loss, `oppStop` = opp stop-loss, `resolution` = settlement (dispatched from checkExits / onRotation).
- [ ] **Step 2:** `npm run build` — expect type errors at the call sites that still use `reason: 'profit'` (engine.checkExits, executor-paper, executor-real, tests). These are fixed in Tasks 3–7. Confirm the ONLY errors are `'profit'`-related; if so proceed.
- [ ] **Step 3:** Do NOT commit yet (build is red until Task 7). Mark done and continue. (Alternatively the implementer may stage and let Task 7 commit; controller will sequence commits so the tree builds at each committed point — see note below.)

> **Sequencing note:** Tasks 2–7 are interdependent (the union change ripples). The controller will run Tasks 2–7 as one logical unit and only commit once the whole set builds + tests pass (Task 7 step). Each task below is still TDD'd in isolation against its file, but the shared commit lands at the end of Task 7.

---

## Task 3: engine.checkExits — reactive stop-loss for BOTH modes

**Files:** Modify `ts-server/src/engine.ts` (`checkExits`). Test: `ts-server/tests/engine-checkexits.test.ts`.

The real and paper branches converge: both monitor the book and dispatch the two stop-losses. Real additionally cancels the resting emergency-opp at hold-final.

- [ ] **Step 1: Replace the test file** `engine-checkexits.test.ts` with:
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
  return e;
}

function pairAt(mode: 'real' | 'paper', over: any = {}) {
  return {
    mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null, sizeShares: 9,
    entryTs: 0, trigger: 'strat_a', mainExit: null, mode, ...over,
  };
}

describe('checkExits reactive stop-losses', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('fires emergency-main (real) when main bid <= unhedged threshold AND thesis reversed', () => {
    const e = engineWithMarket(120);
    e.clob = {} as any;
    e.state.targetPrice = 100000; e.state.btcPrice = 99000;   // up main, btc below target → reversed
    e.state.upBids = new Map([[STRAT_CFG.unhedgedEmergencyMain / 100 - 0.01, 50]]);
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.pair = pairAt('real') as any;
    (e as any).checkExits();
    expect(apply).toHaveBeenCalledWith({ kind: 'SellPair', reason: 'emergency' });
  });

  it('does NOT fire emergency-main when thesis not reversed', () => {
    const e = engineWithMarket(120);
    e.clob = {} as any;
    e.state.targetPrice = 100000; e.state.btcPrice = 101000;   // up main, btc above target → NOT reversed
    e.state.upBids = new Map([[0.10, 50]]);
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.pair = pairAt('real') as any;
    (e as any).checkExits();
    expect(apply).not.toHaveBeenCalled();
  });

  it('fires oppStop when hedged and opp bid <= oppStopFloor', () => {
    const e = engineWithMarket(120);
    e.clob = {} as any;
    e.state.targetPrice = 100000; e.state.btcPrice = 100000;   // not reversed → no main stop
    e.state.upBids = new Map([[0.55, 50]]);
    e.state.downBids = new Map([[STRAT_CFG.oppStopFloor / 100 - 0.01, 50]]);   // opp (down) bid below floor
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.pair = pairAt('real', { oppEntryPrice: 0.30 }) as any;   // hedged
    (e as any).checkExits();
    expect(apply).toHaveBeenCalledWith({ kind: 'SellPair', reason: 'oppStop' });
  });

  it('real: cancels resting sells once inside hold-final and does not dispatch', () => {
    const e = engineWithMarket(STRAT_CFG.holdFinalSeconds - 5);
    e.clob = {} as any;
    const cancel = vi.fn(async () => {});
    e.realExecutor = { cancelRestingSells: cancel } as any;
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.pair = pairAt('real', { oppEntryPrice: 0.30, emergencyOppOrderID: 'eo-1' }) as any;
    (e as any).checkExits();
    (e as any).checkExits();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(apply).not.toHaveBeenCalled();
    expect(e.state.pair!.holdFinalCancelled).toBe(true);
  });

  it('paper: fires emergency-main stop-loss too (shared logic)', () => {
    STRAT_CFG.paperMode = true;
    const e = engineWithMarket(120);
    e.state.targetPrice = 100000; e.state.btcPrice = 99000;
    e.state.upBids = new Map([[STRAT_CFG.unhedgedEmergencyMain / 100 - 0.01, 50]]);
    const apply = vi.spyOn(e, 'applyAction').mockResolvedValue(undefined as any);
    e.state.pair = pairAt('paper') as any;
    (e as any).checkExits();
    expect(apply).toHaveBeenCalledWith({ kind: 'SellPair', reason: 'emergency' });
  });
});
```

- [ ] **Step 2:** Run `npm test -- engine-checkexits` → fails (real branch doesn't dispatch; `oppStop` unknown).

- [ ] **Step 3: Rewrite `checkExits` from line 509 (the `const tRemaining`) to the end of the method** with the converged logic:
```ts
    const tRemaining = s.market.endTs - Date.now() / 1000;
    const p = s.pair;

    // Hold-to-resolution: in the final window, stop reacting. Real cancels its
    // resting emergency-opp take-profit once so the position rides to settlement.
    if (tRemaining <= STRAT_CFG.holdFinalSeconds) {
      if (p.mode === 'real' && !p.holdFinalCancelled) {
        p.holdFinalCancelled = true;
        void this.realExecutor.cancelRestingSells?.(p);
      }
      return;
    }

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const oppHeld = p.oppEntryPrice !== null;

    // ── emergency-main stop-loss: main bid dropped to threshold + thesis reversed
    const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
    if (mainBids.size > 0) {
      const bestMainBid = maxKey(mainBids);
      const mainThreshold = oppHeld
        ? STRAT_CFG.hedgeEmergencyMain / 100
        : STRAT_CFG.unhedgedEmergencyMain / 100;
      const buffer = STRAT_CFG.emergencyReversalBuffer;
      const target = s.targetPrice;
      const btc = s.btcPrice;
      const thesisReversed = target > 0 && (
        (p.mainSide === 'up' && btc < target - buffer) ||
        (p.mainSide === 'down' && btc > target + buffer)
      );
      if (bestMainBid <= mainThreshold && thesisReversed) {
        void this.applyAction({ kind: 'SellPair', reason: 'emergency' });
        return;
      }
    }

    // ── profit-opp stop-loss: only when hedged, opp not yet sold, opp bid floored
    if (oppHeld && !p.oppSold) {
      const oppBids = p.mainSide === 'up' ? s.downBids : s.upBids;
      if (oppBids.size > 0) {
        const bestOppBid = maxKey(oppBids);
        if (bestOppBid <= STRAT_CFG.oppStopFloor / 100) {
          void this.applyAction({ kind: 'SellPair', reason: 'oppStop' });
        }
      }
    }
```
Keep the early-return guards and the clob-null guard above unchanged. Note `mainExit !== null` early-return (line 494) means a main already stopped/half-closed won't re-trigger.

- [ ] **Step 4:** `npm test -- engine-checkexits` → 5 pass (after Tasks 4–7 provide the executor methods the suite build needs; if build fails only on executor `'profit'` references, proceed — the test for checkExits logic itself should pass once those compile). 

---

## Task 4: executor-real — reactive stop-loss branches + slimmer onOppFilled/buyPair

**Files:** Modify `ts-server/src/executor-real.ts`. Test: `ts-server/tests/executor-real.test.ts`.

Changes:
- **buyPair:** stop posting the resting emergency-main. Keep main FAK + opp BUY. Remove the `emergencyMainSigned` sign+post and `s.pair.mainEmergencyLimit` (keep `restingProceeds = 0`).
- **onOppFilled:** remove the cancel-unhedged-main + repost-hedged-main steps and the profit-opp posting. Keep ONLY posting emergency-opp resting @ `hedgeEmergencyOpp`. Keep `hedgedUpgraded` guard.
- **sellPair:** add `'emergency'` (main stop FAK) and `'oppStop'` (opp stop FAK) branches; keep `'resolution'`.
- **cancelRestingSells:** cancel only `emergencyOppOrderID` now (drop mainEmergency/profitOpp — they're reactive).

- [ ] **Step 1: Tests.** In `executor-real.test.ts`:
  - Update the entry test `'posts main FAK, opp BUY, and an unhedged emergency-main SELL at entry'` → rename to `'posts main FAK + opp BUY at entry (no resting emergency-main)'`; assert `clob.postOrder` called **2** times (FAK + opp BUY); assert `p.mainEmergencyOrderID` is undefined.
  - Update `onOppFilled` test: after `onOppFilled`, assert `clob.postOrder` called **1** time (emergency-opp only); `p.emergencyOppOrderID` defined; `p.emergencyOppLimit ≈ hedgeEmergencyOpp/100`; NO cancelOrders call (nothing to cancel); `p.profitOppOrderID` undefined.
  - Add tests for new sellPair branches:
```ts
  it('emergency: sells main via FAK, sets mainExit, unhedged → closes pair', async () => {
    const { eng, clob } = setupEngine();
    (clob as any).cancelOrders = vi.fn(async () => ({ success: true }));
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.upBids = new Map([[0.30, 50]]);
    clob.createMarketOrder.mockClear(); clob.postOrder.mockClear();
    clob.postOrder.mockResolvedValueOnce({ success: true, orderID: 'em', status: 'matched', makingAmount: '9', takingAmount: '2.7', errorMsg: '' });
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'emergency' });
    expect(clob.createMarketOrder).toHaveBeenCalled();   // FAK sell signed
    expect(eng.state.pair).toBeNull();                   // unhedged close
  });

  it('oppStop: sells opp via FAK when hedged', async () => {
    const { eng, clob } = setupEngine();
    (clob as any).cancelOrders = vi.fn(async () => ({ success: true }));
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    eng.state.downBids = new Map([[0.05, 50]]);
    clob.createMarketOrder.mockClear(); clob.postOrder.mockClear();
    clob.postOrder.mockResolvedValueOnce({ success: true, orderID: 'os', status: 'matched', makingAmount: '9', takingAmount: '0.45', errorMsg: '' });
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'oppStop' });
    expect(clob.createMarketOrder).toHaveBeenCalled();
    expect(eng.state.pair!.oppSold).toBe(true);
  });
```
  - Delete/adjust any remaining `mainEmergency`-resting assertions.

- [ ] **Step 2:** `npm test -- executor-real` → new/updated tests fail.

- [ ] **Step 3: Implement.**
  - **buyPair:** in the post-FAK block, drop the `emergencyMain` signing and its post. Result: sign only `opp`, post opp BUY. Keep `s.pair.oppPostedLimit` and `s.pair.restingProceeds = 0`. Remove `s.pair.mainEmergencyLimit`.
  - **onOppFilled:** reduce to: guard (mode/clob/pipeline/hedgedUpgraded), set hedgedUpgraded, then post emergency-opp resting only:
```ts
    try {
      const oppSigned = await this.pipeline.signLimit('emergencyOpp', {
        side: 'SELL', tokenID: oppToken, price: STRAT_CFG.hedgeEmergencyOpp / 100, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(oppSigned, OrderType.GTC);
      p.emergencyOppOrderID = String(resp.orderID ?? '');
      p.emergencyOppLimit = STRAT_CFG.hedgeEmergencyOpp / 100;
      this.engine.log('strategy', `Real hedge upgrade: emergency-opp take-profit @ ${(STRAT_CFG.hedgeEmergencyOpp/100).toFixed(4)} posted`);
    } catch (e) {
      this.engine.log('strategy', `Real hedge upgrade: post emergency opp FAILED: ${e instanceof Error ? e.message : String(e)}`, 'error');
    }
    this.engine.broadcastStrategyState();
```
  (Remove the mainToken cancel/repost and profit-opp blocks. `mainToken` may become unused — drop it if so.)
  - **sellPair:** add before/after the resolution branch (after the `if (a.reason !== 'resolution')` is removed — change to a switch/if-chain). New structure:
```ts
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;

    if (a.reason === 'emergency') return this.fireMainStop(p);
    if (a.reason === 'oppStop')  return this.fireOppStop(p);
    if (a.reason !== 'resolution') return;
    // ... existing resolution body unchanged ...
```
  Add two private methods:
```ts
  /** Main stop-loss: marketable FAK SELL of the main shares. */
  private async fireMainStop(p: NonNullable<EngineState['pair']>): Promise<void> {
    const s = this.engine.state;
    if (this.engine.clob === null || s.market === null) return;
    if (p.mainExit !== null) return;             // already stopped
    this.engine.inFlight.set('pair', { kind: 'SellPair', reason: 'emergency' });
    try {
      const mainToken = p.mainSide === 'up' ? s.market.upToken : s.market.downToken;
      const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
      let bestBid = 0; for (const k of mainBids.keys()) if (k > bestBid) bestBid = k;
      const cap = bestBid > 0 ? Math.max(0.01, bestBid - 0.02) : STRAT_CFG.unhedgedEmergencyMain / 100;
      let resp: any;
      try {
        const signed = await this.engine.clob.createMarketOrder({ tokenID: mainToken, price: cap, amount: p.sizeShares, side: 'SELL' as any, orderType: OrderType.FAK } as any);
        resp = await this.engine.clob.postOrder(signed, OrderType.FAK);
      } catch (e) {
        this.engine.log('strategy', `Real main stop FAK FAILED: ${e instanceof Error ? e.message : String(e)}; will retry`, 'error');
        return;
      }
      const filled = Number(resp.makingAmount ?? 0);     // SELL: makingAmount = shares sold
      const proceeds = Number(resp.takingAmount ?? 0);   // SELL: takingAmount = USDC received
      if (filled <= 0) { this.engine.log('strategy', `Real main stop 0-fill; pair untouched`, 'warn'); return; }
      const price = proceeds / filled;
      p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
      p.mainExit = { sellPrice: price, proceeds, oppSellLimit: p.emergencyOppLimit ?? 0, ts: Date.now() / 1000 };
      p.mainEmergencyOrderID = String(resp.orderID ?? '');
      this.engine.broadcastTrade(p.mainSide, 'sell', price, 'emergency');
      this.engine.log('strategy', `Real main stop ${p.mainSide.toUpperCase()} sold ${filled.toFixed(2)}sh @ ${price.toFixed(4)}`);
      const oppHeld = p.oppEntryPrice !== null;
      if (!oppHeld) {
        // unhedged: cancel the resting opp BUY so it can't fill later, close + realize.
        await this.cancelOppBuy(p);
        const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
        s.realRealizedPnl += pnl; this.engine.recordPnlPoint();
        s.pair = null;
        if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
      }
      this.engine.broadcastStrategyState();
    } finally { this.engine.inFlight.delete('pair'); }
  }

  /** Opp stop-loss: marketable FAK SELL of the opp shares at the floor. */
  private async fireOppStop(p: NonNullable<EngineState['pair']>): Promise<void> {
    const s = this.engine.state;
    if (this.engine.clob === null || s.market === null) return;
    if (p.oppEntryPrice === null || p.oppSold) return;
    this.engine.inFlight.set('pair', { kind: 'SellPair', reason: 'oppStop' });
    try {
      const oppToken = p.mainSide === 'up' ? s.market.downToken : s.market.upToken;
      const oppBids = p.mainSide === 'up' ? s.downBids : s.upBids;
      let bestBid = 0; for (const k of oppBids.keys()) if (k > bestBid) bestBid = k;
      const cap = bestBid > 0 ? Math.max(0.01, bestBid - 0.01) : STRAT_CFG.oppStopFloor / 100;
      let resp: any;
      try {
        const signed = await this.engine.clob.createMarketOrder({ tokenID: oppToken, price: cap, amount: p.sizeShares, side: 'SELL' as any, orderType: OrderType.FAK } as any);
        resp = await this.engine.clob.postOrder(signed, OrderType.FAK);
      } catch (e) {
        this.engine.log('strategy', `Real opp stop FAK FAILED: ${e instanceof Error ? e.message : String(e)}; will retry`, 'error');
        return;
      }
      const filled = Number(resp.makingAmount ?? 0);
      const proceeds = Number(resp.takingAmount ?? 0);
      if (filled <= 0) { this.engine.log('strategy', `Real opp stop 0-fill; pair untouched`, 'warn'); return; }
      const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
      p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
      p.oppSold = true;
      // cancel the resting emergency-opp take-profit (we just sold the opp leg).
      if (p.emergencyOppOrderID) { try { await this.engine.clob.cancelOrders([p.emergencyOppOrderID]); } catch {} p.emergencyOppOrderID = undefined; }
      this.engine.broadcastTrade(oppSide, 'sell', proceeds / filled, 'opp-exit');
      this.engine.log('strategy', `Real opp stop ${oppSide.toUpperCase()} sold ${filled.toFixed(2)}sh @ ${(proceeds/filled).toFixed(4)}`);
      this.engine.broadcastStrategyState();
    } finally { this.engine.inFlight.delete('pair'); }
  }
```
  - **cancelRestingSells:** reduce `ids` to `[p.emergencyOppOrderID]` filtered; clear only `p.emergencyOppOrderID`.

- [ ] **Step 4:** `npm test -- executor-real` → all pass. `npm run build` (will still fail on paper's `'profit'` until Task 6 — OK).

---

## Task 5: real-fill-tracker — drop mainEmergency/profitOpp tracking

**Files:** Modify `ts-server/src/workers/real-fill-tracker.ts`. Test: `ts-server/tests/real-fill-tracker.test.ts`.

emergency-main and profit-opp are reactive FAKs now (accounted in the executor at fire time). The tracker only tracks the opp BUY and the resting emergency-opp take-profit.

- [ ] **Step 1: Update tests.** Keep the opp-fill → `onOppFilled` test. Replace the `mainEmergency` resting-fill test with an `emergencyOpp` resting-fill test:
```ts
  it('credits restingProceeds + finalizes PnL when emergency-opp take-profit fills (full close)', async () => {
    const e = eng();
    e.realExecutor = { onOppFilled: async () => {} } as any;
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: 0.30,
      sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
      mainExit: { sellPrice: 0.30, proceeds: 0.30 * 9, oppSellLimit: 0.57, ts: 0 },  // main already stopped
      mode: 'real', emergencyOppOrderID: 'eo-1', emergencyOppLimit: 0.57,
      restingProceeds: 0.30 * 9,
    };
    let first = true;
    const getOpenOrders = vi.fn(async () => first ? (first = false, { data: [{ id: 'eo-1', asset_id: '0xdown', price: '0.57', size_matched: '0' }] }) : { data: [] });
    e.clob = { getOpenOrders } as any;
    const before = e.state.realRealizedPnl;
    const ctrl = new AbortController();
    const pr = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [] });
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort(); await pr;
    expect(e.state.pair).toBeNull();
    // proceeds = 0.30*9 (main stop) + 0.57*9 (opp tp); cost = 0.55*9 + 0.30*9
    expect(e.state.realRealizedPnl).toBeCloseTo(before + ((0.30*9 + 0.57*9) - (0.55*9 + 0.30*9)), 4);
  });
```
Remove the old `mainEmergency` resting-fill test and the cancel-opp-BUY-on-mainEmergency test (that path is now in the executor's `fireMainStop`).

- [ ] **Step 2:** Run → fails.

- [ ] **Step 3: Implement.** In the `tracked` array drop `profitOpp` and `mainEmergency`; keep `['opp', p.oppOrderID]` and `['emergencyOpp', p.emergencyOppOrderID]`. In `handleLegFill`: keep the `opp` branch (calls `onOppFilled`). Replace the resting-sell branch so only `emergencyOpp` is handled:
```ts
  if (intent === 'emergencyOpp') {
    const price = p.emergencyOppLimit ?? 0;
    p.restingProceeds = (p.restingProceeds ?? 0) + price * p.sizeShares;
    p.oppSold = true;
    p.emergencyOppOrderID = undefined;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'sell', price, 'opp-exit');
    engine.log('strategy', `Real tracker: emergency-opp take-profit filled @ ${price.toFixed(4)}`);
  }
```
Keep the race guard (`engine.state.pair !== p`) and the full-close finalize block. Update the `tracked` intent type union to `'opp' | 'emergencyOpp'`.

- [ ] **Step 4:** `npm test -- real-fill-tracker` → pass.

---

## Task 6: executor-paper — mirror the corrected lifecycle

**Files:** Modify `ts-server/src/executor-paper.ts`. Test: `ts-server/tests/executor-paper.test.ts`.

Paper simulates the same lifecycle: entry (main + opp pending), opp fill → hedged (activate emergency-opp take-profit sim), reactive stop-losses (emergency-main, profit-opp via SellPair from checkExits), emergency-opp take-profit on book flush, resolution. Remove the `'profit'` (main take-profit) branch.

- [ ] **Step 1: Tests.** Rework `executor-paper.test.ts`:
  - Keep entry + opp-pending tests (doPaperFill BuyPair) — unchanged.
  - Delete the `doPaperFill(SellPair) — profit exit` describe block (main profit removed).
  - Replace the `doPaperFill(SellPair) — emergency exit` block to test `reason: 'emergency'` (main stop) and `reason: 'oppStop'` (opp stop). For emergency (unhedged): sells main at the bid-derived price, closes pair. For oppStop (hedged): sells opp leg, sets oppSold, leaves main.
  - Update the `checkPaperExits via flushOrderBook` block: emergency fires on `mainBid ≤ threshold && thesisReversed`; oppStop fires on `oppBid ≤ oppStopFloor`. The emergency-opp take-profit fills on book flush when `oppBid ≥ hedgeEmergencyOpp`.
  - Provide concrete fee-based PnL expectations consistent with the existing `takerFee` model (the implementer computes them; keep the existing fee formula `shares * feeRate * p * (1-p)`).

  (The implementer should preserve paper's taker-fee accounting — paper models fees; real does not. Mirror the *lifecycle/triggers*, not the fee model.)

- [ ] **Step 2:** Run → fails.

- [ ] **Step 3: Implement** in `executor-paper.ts`:
  - `doPaperFill(SellPair)`: remove the `'profit'` branch entirely. Add:
    - `'emergency'`: sell the MAIN leg at the emergency sell price = current main best bid (clamped), with fee. If unhedged → realize PnL, close pair. If hedged → set `mainExit` (main sold), keep opp; opp continues via emergency-opp take-profit / profit-opp stop / resolution.
    - `'oppStop'`: sell the OPP leg at current opp best bid (clamped) with fee; set `oppSold`. If main already sold (`mainExit !== null`) and opp now sold → close + realize. Else keep main.
    - `'resolution'`: unchanged accounting, but use `mainExit`/`oppSold` to decide which legs still settle (mirror real's resolution gating).
  - `onOrderBookFlush`: keep `tryFillPendingOpp` (opp BUY fill → on fill, the pair becomes hedged; no extra posting needed in paper — hedged state is `oppEntryPrice !== null`). Replace `tryFillPendingOppSell` with `tryFillEmergencyOppTakeProfit`: when `oppEntryPrice !== null && !oppSold && mainExit` may or may not be set, and best opp bid ≥ `hedgeEmergencyOpp/100`, sell the opp leg at that limit (take-profit), set `oppSold`; if both legs closed → realize + close. (Honor the hold-final gate: skip in the final `holdFinalSeconds`.)
  - The reactive stop-losses themselves are dispatched by `checkExits` (Task 3) as `SellPair` → `doPaperFill`. So paper's `onOrderBookFlush` only simulates the two RESTING behaviors (opp BUY fill, emergency-opp take-profit).

- [ ] **Step 4:** `npm test -- executor-paper` → pass. `npm run build` → now clean (all `'profit'` refs gone).

---

## Task 7: full suite green + commit the unit

**Files:** any remaining test references to `reason: 'profit'`.

- [ ] **Step 1:** `git grep -n "reason: 'profit'\|reason === 'profit'\|'profit'" ts-server/src ts-server/tests` — fix any stragglers (strategy.test.ts priority test, store.test.ts wire types if referenced).
- [ ] **Step 2:** `npm test` → all green. `npm run build` → clean.
- [ ] **Step 3:** Commit the whole unit:
```bash
git add ts-server
git commit -m "feat(ts-server): emergency-main & profit-opp as reactive stop-losses; paper mirrors real"
```

---

## Self-review checklist
- emergency-main fires on main bid DROP to threshold (+ thesis gate), both modes. ✓
- profit-opp fires on opp bid DROP to floor, both modes. ✓
- emergency-opp remains a resting take-profit (opp bid RISE), both modes. ✓
- No main take-profit anywhere. ✓
- Pessimistic→upgrade hedge preserved (unhedged threshold → hedged on opp fill). ✓
- Real PnL still flows through computeRealClosePnl / recordPnlPoint (paper+real total). ✓
- Tracker no longer tracks reactive legs (emergency-main, profit-opp). ✓
- Paper keeps its taker-fee accounting (lifecycle mirrored, not the fee model). ✓
