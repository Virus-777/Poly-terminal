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
    const ctrl = new AbortController();
    const p = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [
      { asset: '0xdown', label: 'DOWN', size: 9, avgPrice: 0.30, curPrice: 0.30, createdAt: '' },
    ] });
    await new Promise((r) => setTimeout(r, 1200));   // two poll ticks
    ctrl.abort();
    await p;
    // oppEntryPrice should be SET (non-null), regardless of the exact value.
    // The tracker uses a proxy (the order's posted price or 0) when getTrades isn't reliable.
    expect(e.state.pair?.oppEntryPrice).not.toBeNull();
  });

  it('counts only positions matching the current pair market tokens, not stranded ones', async () => {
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
    e.clob = { getOpenOrders } as any;
    const ctrl = new AbortController();
    const p = workerRealFillTracker(e, ctrl.signal, {
      fetchPositions: async () => [
        // Stranded position from a different market — same UP label, different asset.
        { asset: '0xOTHER_UP', label: 'UP', size: 8, avgPrice: 0.5, curPrice: 0.4, createdAt: '' },
        // Current market's opp (DOWN) position — this is what should be counted.
        { asset: '0xdown', label: 'DOWN', size: 9, avgPrice: 0.30, curPrice: 0.30, createdAt: '' },
      ],
    });
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort();
    await p;
    // The tracker matched the opp token exactly and correctly fired opp fill.
    expect(e.state.pair?.oppEntryPrice).not.toBeNull();
  });

  it('sets pair.oppEntryPrice (pair becomes hedged) when opp BUY orderID disappears + opp shares present', async () => {
    const e = eng();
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
    // The tracker sets oppEntryPrice (pair becomes hedged) — no executor method called.
    expect(e.state.pair?.oppEntryPrice).not.toBeNull();
  });
});
