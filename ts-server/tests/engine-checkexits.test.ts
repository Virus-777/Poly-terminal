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

  it('cancels resting sells once inside hold-final window', () => {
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
