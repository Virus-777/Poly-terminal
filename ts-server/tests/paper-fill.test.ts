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
