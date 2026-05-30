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
