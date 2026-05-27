import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BotEngine } from '../src/engine.js';
import type { Action } from '../src/strategy.js';

describe('doPaperFill', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('BuyUp fills at best ask, decrements balance + fee, sets paperUp', () => {
    eng.state.upAsks = new Map([[0.50, 100], [0.51, 200]]);
    eng.doPaperFill({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperUp!.entryPrice).toBe(0.50);
    expect(eng.state.paperUp!.sizeShares).toBeCloseTo(10.0, 4);
    expect(eng.state.paperUp!.trigger).toBe('strat_a');
    // fee = 10 Ã— 0.07 Ã— 0.50 Ã— 0.50 = 0.175; balance = 50 âˆ’ 5 âˆ’ 0.175 = 44.825
    expect(eng.state.paperBalance).toBeCloseTo(44.825, 4);
  });

  it('BuyUp rejected when no asks', () => {
    eng.state.upAsks = new Map();
    eng.doPaperFill({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('SellUp realizes PnL net of fees and credits net proceeds', () => {
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100], [0.52, 50]]);
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperUp).toBeNull();
    // gross = 0.53 Ã— 11.11 = 5.8883;
    // sellFee = 11.11 Ã— 0.07 Ã— 0.53 Ã— 0.47 = 0.19372;
    // buyFee  = 11.11 Ã— 0.07 Ã— 0.45 Ã— 0.55 = 0.19248;
    // pnl = 5.8883 âˆ’ 0.19372 âˆ’ 5 âˆ’ 0.19248 = 0.5021;
    // balance = 45 + (5.8883 âˆ’ 0.19372) = 50.6946
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.5021, 4);
    expect(eng.state.paperBalance).toBeCloseTo(50.6946, 4);
  });

  it('SellUp skipped when no position', () => {
    eng.state.upBids = new Map([[0.53, 100]]);
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('SellUp rejected when no bids â€” position held', () => {
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 10, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map();
    eng.doPaperFill({ kind: 'SellUp', reason: 'take_profit' });
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('SellUp resolution with no bids: clears position, books cost-basis loss', () => {
    // Simulates a market that resolved before the bot could find a bid.
    // Without this branch, the position would leak into the next 5-min window
    // and get sold into a different market's order book (real bug we hit).
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 44.81;  // already debited 5 + buyFee 0.1925 at entry
    eng.state.upBids = new Map();
    eng.doPaperFill({ kind: 'SellUp', reason: 'resolution' });
    // Position MUST be cleared so the next market doesn't inherit it.
    expect(eng.state.paperUp).toBeNull();
    // Loss = -(STRAT_SIZE_USD + buyFee) = -(5 + 0.1925) = -5.1925
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-5.1925, 4);
    // Balance unchanged â€” buy fee was already debited at entry.
    expect(eng.state.paperBalance).toBeCloseTo(44.81, 4);
  });

  it('SellDown resolution with no bids: clears position, books cost-basis loss', () => {
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 44.81;
    eng.state.downBids = new Map();
    eng.doPaperFill({ kind: 'SellDown', reason: 'resolution' });
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-5.1925, 4);
    expect(eng.state.paperBalance).toBeCloseTo(44.81, 4);
  });

  it('BuyDown + SellDown mirror UP semantics (incl. fees)', () => {
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.doPaperFill({ kind: 'BuyDown', trigger: 'strat_b' });
    expect(eng.state.paperDown).not.toBeNull();
    // fee = 10 Ã— 0.07 Ã— 0.50 Ã— 0.50 = 0.175
    expect(eng.state.paperBalance).toBeCloseTo(44.825, 4);

    eng.state.downBids = new Map([[0.60, 100]]);
    eng.doPaperFill({ kind: 'SellDown', reason: 'take_profit' });
    expect(eng.state.paperDown).toBeNull();
    // gross = 0.60 Ã— 10 = 6.0; sellFee = 10 Ã— 0.07 Ã— 0.60 Ã— 0.40 = 0.168;
    // buyFee = 0.175; pnl = 6.0 âˆ’ 0.168 âˆ’ 5 âˆ’ 0.175 = 0.657;
    // balance = 44.825 + (6.0 âˆ’ 0.168) = 50.657
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.657, 4);
    expect(eng.state.paperBalance).toBeCloseTo(50.657, 4);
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
    // Only one buy actually happened â€” balance reduced by entry + fee once.
    expect(eng.state.paperBalance).toBeCloseTo(44.825, 4);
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

  it('reversal: BuyDown while paperUp held â†’ SellUp[reversal] first, then BuyDown', () => {
    // Mirrors the user's reported scenario: BUY UP @ 0.59 then BUY DOWN @ 0.69
    // fired ~18s later, with UP underwater. Reversal-exit closes UP first.
    eng.state.paperUp = { side: 'up', entryPrice: 0.59, sizeShares: 8.47, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 44.86;             // after entry 5 + buyFee 0.1435
    eng.state.upBids   = new Map([[0.31, 100]]); // UP collapsed
    eng.state.downAsks = new Map([[0.69, 100]]); // DOWN entry price
    eng.applyPaperAction({ kind: 'BuyDown', trigger: 'strat_a' });
    // Both sides are in flight: SellUp[reversal] AND BuyDown.
    expect(eng.inFlight.has('up')).toBe(true);
    expect(eng.inFlight.has('down')).toBe(true);
    vi.advanceTimersByTime(250);
    // After latency: UP closed (reversal exit), DOWN opened.
    expect(eng.state.paperUp).toBeNull();
    expect(eng.state.paperDown).not.toBeNull();
    expect(eng.state.paperDown!.entryPrice).toBe(0.69);
  });

  it('reversal: BuyUp while paperDown held â†’ SellDown[reversal] first, then BuyUp', () => {
    eng.state.paperDown = { side: 'down', entryPrice: 0.55, sizeShares: 9.09, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 44.84;
    eng.state.downBids = new Map([[0.40, 100]]);
    eng.state.upAsks   = new Map([[0.60, 100]]);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    expect(eng.inFlight.has('down')).toBe(true);
    expect(eng.inFlight.has('up')).toBe(true);
    vi.advanceTimersByTime(250);
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperUp!.entryPrice).toBe(0.60);
  });

  it('reversal: no-op when opposite side is empty', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    // No paperDown to close â€” only UP slot should be in flight.
    expect(eng.inFlight.has('up')).toBe(true);
    expect(eng.inFlight.has('down')).toBe(false);
    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperDown).toBeNull();
  });
});

// â”€â”€ checkPaperExits via flushOrderBook â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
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
    vi.advanceTimersByTime(100);   // flushOrderBook â†’ checkPaperExits â†’ applyPaperAction
    vi.advanceTimersByTime(250);   // STRAT_LATENCY_MS â†’ doPaperFill
  }

  it('take-profit UP fires when bid reaches entry + 8Â¢', () => {
    setMarket(eng, 1_000_000_000 + 200);  // 200s remaining â€” outside flush window
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100], [0.52, 50]]);
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
    // gross 5.8883 âˆ’ sellFee 0.19372 = 5.6946 net; balance = 45 + 5.6946
    expect(eng.state.paperBalance).toBeCloseTo(50.6946, 4);
  });

  it('take-profit UP does not fire below threshold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.52, 100]]);                // < 0.45 + 0.08
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('take-profit DOWN fires when bid reaches entry + 8Â¢', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.downBids = new Map([[0.53, 100]]);
    trigger(eng);
    expect(eng.state.paperDown).toBeNull();
    expect(eng.state.paperBalance).toBeCloseTo(50.6946, 4);
  });

  it('flush-loser UP fires inside flush window when underwater', () => {
    setMarket(eng, 1_000_000_000 + 5);   // 5s remaining â€” inside 10s flushWindowS
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.40, 100]]);                // 0.40 < entry 0.45
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
    // gross 4.444 âˆ’ sellFee 0.18665 = 4.25735 net; balance = 45 + 4.25735
    expect(eng.state.paperBalance).toBeCloseTo(49.2574, 4);
    expect(eng.state.paperRealizedPnl).toBeLessThan(0);
  });

  it('flush-loser UP does not fire when winning (bestBid >= entryPrice)', () => {
    setMarket(eng, 1_000_000_000 + 5);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.46, 100]]);                // 0.46 >= entry, not underwater
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('flush-loser UP does not fire outside window', () => {
    setMarket(eng, 1_000_000_000 + 20);  // 20s â€” outside flush window (10s)
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.40, 100]]);                // underwater
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();                 // held
    expect(eng.state.paperBalance).toBe(45.0);
  });

  it('flush-loser DOWN fires inside flush window when underwater', () => {
    setMarket(eng, 1_000_000_000 + 5);
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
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

  it('max_hold: SKIPS force-sell when BTC is safely on our side (btc >= target+10)', () => {
    // UP position held >2min and BTC sits clearly above the target ($100 above
    // target, well past the +10 safety margin). Don't force a sale just
    // because the clock ran out — the trade is still going our way.
    setMarket(eng, 1_000_000_000 + 200);   // 200s remaining
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11,
                          entryTs: 1_000_000_000 - 150, trigger: 'strat_a' };  // held 150s > 120
    eng.state.paperBalance = 44.81;
    eng.state.btcPrice = 77_500;
    eng.state.targetPrice = 77_400;        // btc - target = 100, >= +10 margin
    eng.state.upBids = new Map([[0.50, 100]]);  // bid above entry, < entry+0.08 TP
    trigger(eng);
    expect(eng.state.paperUp).not.toBeNull();
    expect(eng.state.paperBalance).toBe(44.81);
  });

  it('max_hold: FIRES when held >2min and BTC margin has shrunk (< target+10)', () => {
    // BTC dropped close to target but still slightly above it. The +10 safety
    // margin is gone, so max_hold force-sells even though btc > target.
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11,
                          entryTs: 1_000_000_000 - 150, trigger: 'strat_a' };
    eng.state.paperBalance = 44.81;
    eng.state.btcPrice = 77_405;
    eng.state.targetPrice = 77_400;        // btc - target = 5, < +10 margin
    eng.state.upBids = new Map([[0.50, 100]]);
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();
  });

  it('max_hold: FIRES when held >2min and BTC has crossed against us (UP)', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11,
                          entryTs: 1_000_000_000 - 150, trigger: 'strat_a' };
    eng.state.paperBalance = 44.81;
    eng.state.btcPrice = 77_300;
    eng.state.targetPrice = 77_400;        // btc < target → DOWN territory now
    eng.state.upBids = new Map([[0.50, 100]]);  // bid still ok, but BTC turned
    trigger(eng);
    expect(eng.state.paperUp).toBeNull();       // force-sold
  });

  it('max_hold: SKIPS on DOWN when BTC is safely on our side (btc <= target-10)', () => {
    // Mirror of the UP "safely on our side" case: DOWN held, BTC well below
    // target → still going our way → don't force a sale.
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperDown = { side: 'down', entryPrice: 0.45, sizeShares: 11.11,
                            entryTs: 1_000_000_000 - 150, trigger: 'strat_a' };
    eng.state.paperBalance = 44.81;
    eng.state.btcPrice = 77_300;
    eng.state.targetPrice = 77_400;        // target - btc = 100, well past -10 margin
    eng.state.downBids = new Map([[0.50, 100]]);
    trigger(eng);
    expect(eng.state.paperDown).not.toBeNull();
  });

  it('warmup: blocks every trade for the first 300s after start, allows after', () => {
    setMarket(eng, 1_000_000_000 + 3600);
    // Pretend engine started "now" (warmup just began).
    (eng as unknown as { startedAt: number }).startedAt = Date.now() / 1000;
    eng.state.upAsks = new Map([[0.50, 100]]);

    // At t=100s: in warmup, BuyUp blocked.
    vi.advanceTimersByTime(100_000);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).toBeNull();

    // At t=301s: past warmup, BuyUp goes through.
    vi.advanceTimersByTime(201_000);
    eng.applyPaperAction({ kind: 'BuyUp', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperUp).not.toBeNull();
  });

  it('dedupes: rapid book updates do not double-sell during latency window', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperUp = { side: 'up', entryPrice: 0.45, sizeShares: 11.11, entryTs: 1_000_000_000 - 30, trigger: 'strat_a' };
    eng.state.paperBalance = 45.0;
    eng.state.upBids = new Map([[0.53, 100]]);

    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);            // first checkPaperExits â†’ applyPaperAction â†’ inFlight
    expect(eng.inFlight.has('up')).toBe(true);

    eng.state.upBids = new Map([[0.55, 100]]);   // bid improves further
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);            // second checkPaperExits â†’ applyPaperAction returns silently (dedupe)

    vi.advanceTimersByTime(150);            // STRAT_LATENCY_MS elapses â†’ doPaperFill
    expect(eng.state.paperUp).toBeNull();
    // Filled at 0.55 (latest book at fill time): gross 6.1105 âˆ’ sellFee 0.19248 = 5.918 net
    expect(eng.state.paperBalance).toBeCloseTo(50.918, 4);
  });
});
