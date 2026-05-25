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

// ── checkPaperExits via flushOrderBook ──────────────────────────────────────
// Exits used to live in computeActions (strategy.ts). They moved to
// engine.checkPaperExits, which is called from flushOrderBook so exits react
// on order-book updates rather than waiting for the next BTC tick.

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

describe('checkPaperExits via flushOrderBook', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000_000_000));  // fixed clock; now() = 1e9 sec
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  // Triggers flushOrderBook + checkPaperExits (100ms coalesce), then waits
  // through the paper-fill latency window so doPaperFill resolves.
  function trigger(eng: BotEngine): void {
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);   // flushOrderBook → checkPaperExits → applyPaperAction
    vi.advanceTimersByTime(250);   // STRAT_LATENCY_MS → doPaperFill
  }

  it('take-profit UP fires when bid reaches entry + 8¢', () => {
    setMarket(eng, 1_000_000_000 + 200);  // 200s remaining — outside flush window
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100], [0.52, 50]]);
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperBalance).toBeCloseTo(50.8883, 4);   // 45 + 0.53*11.11
  });

  it('take-profit UP does not fire below threshold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.52, 100]]);                // < 0.45 + 0.08
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('take-profit DOWN fires when bid reaches entry + 8¢', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.downBids = new Map([[0.53, 100]]);
    trigger(eng);
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperBalance).toBeCloseTo(50.8883, 4);
  });

  it('flush-loser UP fires inside flush window when underwater', () => {
    setMarket(eng, 1_000_000_000 + 5);   // 5s remaining — inside 10s flushWindowS
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.40, 100]]);                // 0.40 < entry 0.45
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperBalance).toBeCloseTo(49.444, 3);    // 45 + 0.40*11.11
    expect(eng.state.paperRealizedPnl).toBeLessThan(0);
  });

  it('flush-loser UP does not fire when winning (bestBid >= entryPrice)', () => {
    setMarket(eng, 1_000_000_000 + 5);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.46, 100]]);                // 0.46 >= entry, not underwater
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('flush-loser UP does not fire outside window', () => {
    setMarket(eng, 1_000_000_000 + 20);  // 20s — outside flush window (10s)
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.40, 100]]);                // underwater
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();                 // held
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('flush-loser DOWN fires inside flush window when underwater', () => {
    setMarket(eng, 1_000_000_000 + 5);
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.downBids = new Map([[0.40, 100]]);
    trigger(eng);
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeLessThan(0);
  });

  it('does nothing when no paper position', () => {
    setMarket(eng, 1_000_000_000 + 5);
    eng.state.upBids = new Map([[0.99, 100]]);
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperDown).toBeNull();
  });

  it('dedupes: rapid book updates do not double-sell during latency window', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100]]);

    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);            // first checkPaperExits → applyPaperAction → inFlight
    expect(eng.inFlight.has('up')).toBe(true);

    eng.state.upBids = new Map([[0.55, 100]]);   // bid improves further
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);            // second checkPaperExits → applyPaperAction returns silently (dedupe)

    vi.advanceTimersByTime(150);            // STRAT_LATENCY_MS elapses → doPaperFill
    expect(eng.state.paperUp).toBeNull();
    // Filled at 0.55 (latest book at fill time), not 0.53; balance += 0.55 * 11.11 ≈ 51.11
    expect(eng.state.paperBalance).toBeCloseTo(51.1105, 4);
  });
});
