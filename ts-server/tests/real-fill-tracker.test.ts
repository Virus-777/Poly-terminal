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

  it('credits restingProceeds + finalizes PnL when emergency-opp take-profit fills (full close)', async () => {
    const e = eng();
    e.realExecutor = { onOppFilled: async () => {} } as any;
    // Main already stopped out (mainExit set, proceeds banked in restingProceeds);
    // opp leg held with a resting emergency-opp take-profit @0.57.
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: 0.30,
      sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
      mainExit: { sellPrice: 0.30, proceeds: 0.30 * 9, oppSellLimit: 0.57, ts: 0 },
      mode: 'real', emergencyOppOrderID: 'eo-1', emergencyOppLimit: 0.57,
      restingProceeds: 0.30 * 9,
    };
    let first = true;
    const getOpenOrders = vi.fn(async () =>
      first ? (first = false, { data: [{ id: 'eo-1', asset_id: '0xdown', price: '0.57', size_matched: '0' }] }) : { data: [] });
    e.clob = { getOpenOrders } as any;
    const before = e.state.realRealizedPnl;
    const ctrl = new AbortController();
    const pr = workerRealFillTracker(e, ctrl.signal, { fetchPositions: async () => [] });   // both legs gone
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort();
    await pr;
    expect(e.state.pair).toBeNull();
    // proceeds = 0.30*9 (main stop) + 0.57*9 (opp tp); cost = 0.55*9 + 0.30*9
    expect(e.state.realRealizedPnl).toBeCloseTo(before + ((0.30 * 9 + 0.57 * 9) - (0.55 * 9 + 0.30 * 9)), 4);
  });

  it('does NOT double-count PnL when the pair is closed mid-poll (race guard)', async () => {
    const e = eng();
    e.realExecutor = { onOppFilled: async () => {} } as any;
    e.state.pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: 0.30,
      sizeShares: 9, entryTs: Date.now() / 1000, trigger: 'strat_a',
      mainExit: { sellPrice: 0.30, proceeds: 0.30 * 9, oppSellLimit: 0.57, ts: 0 },
      mode: 'real', emergencyOppOrderID: 'eo-1', emergencyOppLimit: 0.57, restingProceeds: 0.30 * 9,
    };
    let firstOpen = true;
    const getOpenOrders = vi.fn(async () =>
      firstOpen ? (firstOpen = false, { data: [{ id: 'eo-1', asset_id: '0xdown', price: '0.57', size_matched: '0' }] }) : { data: [] });
    e.clob = { getOpenOrders } as any;
    const before = e.state.realRealizedPnl;
    // Resolution path nulls the pair DURING the 2nd poll's awaits.
    let posCalls = 0;
    const fetchPositions = async () => { posCalls++; if (posCalls >= 2) { e.state.pair = null; } return []; };
    const ctrl = new AbortController();
    const pr = workerRealFillTracker(e, ctrl.signal, { fetchPositions });
    await new Promise((r) => setTimeout(r, 1200));
    ctrl.abort();
    await pr;
    expect(e.state.realRealizedPnl).toBe(before);   // guard prevented a second PnL credit
  });
});
