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
      // BUY FAK response (maker perspective): we paid USDC, received shares.
      makingAmount: '4.95',  // USDC paid (~$5)
      takingAmount: '9',     // shares received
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
  eng.state.marketRotations.push(Math.floor(Date.now() / 1000) - 300);
  eng.realExecutor = new RealExecutor(eng);
  return { eng, clob };
}

describe('RealExecutor.applyAction(BuyPair)', () => {
  beforeEach(() => {
    STRAT_CFG.paperMode = false;
  });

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

// ── Bug-fix regression: postOrders error handling + orderID capture ───────────

describe('Bug-fix: profit-exit error handling and orderID capture', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('profit: catches postOrders error and logs, leaves pair held for retry', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    clob.postOrders.mockRejectedValueOnce(new Error('insufficient balance'));
    // applyAction must NOT throw — error gets caught + logged.
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    // Pair must still be open (the position is real; we haven't sold).
    expect(eng.state.pair).not.toBeNull();
    // inFlight is released so the next dispatch can retry.
    expect(eng.inFlight.has('pair')).toBe(false);
  });

  it('profit: captures orderIDs from postOrders array response into pair', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    // Simulate the SDK response shape: array of OrderResponse-like objects.
    clob.postOrders.mockResolvedValueOnce([
      { success: true, orderID: 'profit-main-xyz', status: 'live' },
      { success: true, orderID: 'profit-opp-abc',  status: 'live' },
    ]);
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.pair!.profitMainOrderID).toBe('profit-main-xyz');
    expect(eng.state.pair!.profitOppOrderID).toBe('profit-opp-abc');
  });

  it('emergency: catches main FAK error and leaves pair untouched', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    eng.state.upBids = new Map([[0.52, 50]]);
    // The createMarketOrder call (signing) throws.
    clob.createMarketOrder.mockRejectedValueOnce(new Error('signature timeout'));
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'emergency' });
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.mainExit).toBeNull();   // not corrupted
    expect(eng.inFlight.has('pair')).toBe(false);
  });
});

// ── Idempotency + per-order errorMsg regression tests ─────────────────────────

describe('Bug-fix: profit-exit idempotency and per-order errorMsg parsing', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('profit: skip when orderID already captured (idempotent across checkExits firings)', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    // First profit attempt: succeeds, captures orderID.
    clob.postOrders.mockResolvedValueOnce([
      { success: true, orderID: 'pmain-1', errorMsg: '', status: 'live' },
      { success: true, orderID: 'popp-1',  errorMsg: '', status: 'live' },
    ]);
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.pair!.profitMainOrderID).toBe('pmain-1');
    expect(eng.state.pair!.profitOppOrderID).toBe('popp-1');
    // Second attempt should skip without calling postOrders again.
    clob.postOrders.mockClear();
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(clob.postOrders).not.toHaveBeenCalled();
  });

  it('profit: per-order errorMsg treated as rejection; orderID NOT captured', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    // Both legs rejected with empty orderID + errorMsg.
    clob.postOrders.mockResolvedValueOnce([
      { success: true, orderID: '', errorMsg: 'not enough balance', status: '' },
      { success: true, orderID: '', errorMsg: 'not enough balance', status: '' },
    ]);
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.pair!.profitMainOrderID).toBeUndefined();
    expect(eng.state.pair!.profitOppOrderID).toBeUndefined();
  });

  it('profit: mixed accept/reject — only the accepted orderID is captured', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    clob.postOrders.mockResolvedValueOnce([
      { success: true, orderID: '0xabc', errorMsg: '', status: 'live' },
      { success: true, orderID: '',      errorMsg: 'not enough balance', status: '' },
    ]);
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.pair!.profitMainOrderID).toBe('0xabc');
    expect(eng.state.pair!.profitOppOrderID).toBeUndefined();
  });

  it('profit: idempotency triggers when only one leg has been captured', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    eng.state.pair!.profitMainOrderID = '0xabc';  // already captured from earlier attempt
    clob.postOrders.mockClear();
    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'profit' });
    expect(clob.postOrders).not.toHaveBeenCalled();
  });
});

// ── Regression tests for code-review fixes ───────────────────────────────────

describe('C4 regression: emergency sellCap uses Math.min (permissive floor)', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('sellCap <= mainSellPrice when bestBid is below mainSellPrice', async () => {
    const { eng, clob } = setupEngine();
    // Enter a pair
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    // bestBid = 0.51, mainSellPrice comes from hedgeEmergencyMain (e.g. 20 cents → 0.20)
    eng.state.upBids = new Map([[0.51, 50]]);
    clob.createMarketOrder.mockClear();
    clob.postOrder.mockClear();
    clob.postOrder.mockResolvedValueOnce({
      success: true, orderID: 'c4', status: 'matched',
      makingAmount: '9', takingAmount: '4.59', errorMsg: '',
    });

    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'emergency' });

    // The price argument passed to createMarketOrder must be <= mainSellPrice.
    // (Math.min ensures the cap is at most the nominal sell price.)
    const createCall = clob.createMarketOrder.mock.calls[0][0] as any;
    const mainSellPrice = STRAT_CFG.hedgeEmergencyMain / 100;
    expect(createCall.price).toBeLessThanOrEqual(mainSellPrice);
  });
});

describe('C3 regression: emergency FAK 0-fill leaves pair untouched', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('does not set mainExit and does not post emergencyOpp when FAK returns 0 fill', async () => {
    const { eng, clob } = setupEngine();
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    eng.state.pair!.oppEntryPrice = 0.30;
    eng.state.upBids = new Map([[0.52, 50]]);
    clob.createMarketOrder.mockClear();
    clob.postOrder.mockClear();
    // FAK returns 0 fill
    clob.postOrder.mockResolvedValueOnce({
      success: true, orderID: 'c3', status: 'unmatched',
      makingAmount: '0', takingAmount: '0', errorMsg: '',
    });

    await eng.realExecutor.applyAction({ kind: 'SellPair', reason: 'emergency' });

    const p = eng.state.pair!;
    expect(p).not.toBeNull();
    expect(p.mainExit).toBeNull();           // pair NOT half-closed
    // Only 1 postOrder call (the FAK itself); no emergencyOpp post followed
    expect(clob.postOrder).toHaveBeenCalledTimes(1);
  });
});

describe('C5 regression: warmup gate blocks real BuyPair immediately after start', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('returns early without posting orders when engine just started', async () => {
    const { eng, clob } = setupEngine();
    eng.state.marketRotations = [];   // simulate cold start: no market data yet
    // Simulate "just started" — startedAt is now, uptimeSeconds ≈ 0
    eng.startedAt = Date.now() / 1000;
    clob.postOrder.mockClear();
    clob.createMarketOrder.mockClear();

    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });

    expect(eng.state.pair).toBeNull();
    expect(clob.postOrder).not.toHaveBeenCalled();
    expect(clob.createMarketOrder).not.toHaveBeenCalled();
  });
});

// ── BUY FAK semantics regression tests ───────────────────────────────────────

describe('BUY FAK response semantics: makingAmount=USDC paid, takingAmount=shares received', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('correctly interprets BUY FAK response: makingAmount=USDC paid, takingAmount=shares received', async () => {
    const { eng, clob } = setupEngine();
    // BUY at 0.78 cap, $5 spent → 6.41 shares received.
    clob.postOrder.mockResolvedValueOnce({
      success: true, orderID: 'buy-test', status: 'matched',
      makingAmount: '5.00',   // BUY: USDC paid
      takingAmount: '6.41',   // BUY: shares received
      errorMsg: '',
    });
    // Adjust the book so bestAsk = 0.78
    eng.state.upAsks = new Map([[0.78, 100]]);
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    expect(p).not.toBeNull();
    expect(p.sizeShares).toBeCloseTo(6.41, 4);          // takingAmount, NOT makingAmount
    expect(p.mainEntryPrice).toBeCloseTo(5.00 / 6.41, 4);   // ≈ 0.7800
    // Critical: must be a legal share price (0,1) — would have been 1.28 with the bug.
    expect(p.mainEntryPrice).toBeGreaterThan(0);
    expect(p.mainEntryPrice).toBeLessThan(1);
  });

  it('aborts with loud log when computed mainEntryPrice is out of (0,1) range', async () => {
    const { eng, clob } = setupEngine();
    // Pathological response: would yield mainEntryPrice = 5/3 ≈ 1.67 (out of range).
    clob.postOrder.mockResolvedValueOnce({
      success: true, orderID: 'bad', status: 'matched',
      makingAmount: '5.00',
      takingAmount: '3.00',
      errorMsg: '',
    });
    eng.state.upAsks = new Map([[0.55, 100]]);
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    // Pair must NOT be created; the abort fires before s.pair = {...}.
    expect(eng.state.pair).toBeNull();
  });
});
