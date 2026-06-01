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
});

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

    await (eng.realExecutor as any).cancelRestingSells(p);

    const cancelledIDs = cancelOrders.mock.calls.flatMap((c: any[]) => c[0]);
    expect(cancelledIDs).toEqual(expect.arrayContaining(['em-1', 'eo-1', 'po-1']));
    expect(cancelledIDs).not.toContain(oppBuyID);   // opp BUY left resting
    expect(p.mainEmergencyOrderID).toBeUndefined();
    expect(p.emergencyOppOrderID).toBeUndefined();
    expect(p.profitOppOrderID).toBeUndefined();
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
    await (eng.realExecutor as any).onOppFilled(p);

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
    await (eng.realExecutor as any).onOppFilled(p);
    clob.postOrder.mockClear();
    (clob as any).cancelOrders.mockClear();
    await (eng.realExecutor as any).onOppFilled(p);
    expect(clob.postOrder).not.toHaveBeenCalled();
    expect((clob as any).cancelOrders).not.toHaveBeenCalled();
  });
});

describe('RealExecutor.cancelOppBuy', () => {
  beforeEach(() => { STRAT_CFG.paperMode = false; });

  it('cancels the resting opp BUY and clears oppOrderID', async () => {
    const { eng, clob } = setupEngine();
    const cancelOrders = vi.fn(async (_ids: string[]) => ({ success: true }));
    (clob as any).cancelOrders = cancelOrders;
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    p.oppOrderID = 'opp-1';
    await (eng.realExecutor as any).cancelOppBuy(p);
    expect(cancelOrders).toHaveBeenCalledWith(['opp-1']);
    expect(p.oppOrderID).toBeUndefined();
  });

  it('is a no-op when there is no opp BUY id', async () => {
    const { eng, clob } = setupEngine();
    const cancelOrders = vi.fn(async () => ({ success: true }));
    (clob as any).cancelOrders = cancelOrders;
    await eng.realExecutor.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    p.oppOrderID = undefined;
    await (eng.realExecutor as any).cancelOppBuy(p);
    expect(cancelOrders).not.toHaveBeenCalled();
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
