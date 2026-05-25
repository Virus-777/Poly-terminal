import { describe, it, expect } from 'vitest';
import {
  computeActions,
  type Action,
  type EngineStateForStrategy,
  type StratCfg,
} from '../src/strategy.js';

function defaultCfg(): StratCfg {
  return {
    avgGap: 5.0, targetGapA: 10.0, targetGapB: 50.0,
    bSustainSeconds: 10.0, takeProfit: 0.08, maxEntryPrice: 0.90,
    minTimeToClose: 30.0, deadZone: 10.0, flushWindowS: 10.0,
  };
}

function emptyState(): EngineStateForStrategy {
  return {
    btcPrice: 0, targetPrice: 0,
    last10Prices: [],
    upAsks: new Map(), upBids: new Map(),
    downAsks: new Map(), downBids: new Map(),
    paperUp: null, paperDown: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    market: null,
  };
}

function stateForWindow(opts: {
  btc: number; target: number;
  last10?: number[];
  upAsks?: Record<number, number>; upBids?: Record<number, number>;
  downAsks?: Record<number, number>; downBids?: Record<number, number>;
  paperUp?: { side: 'up'; entryPrice: number; sizeShares: number; entryTs: number; trigger: 'strat_a' | 'strat_b' } | null;
  paperDown?: { side: 'down'; entryPrice: number; sizeShares: number; entryTs: number; trigger: 'strat_a' | 'strat_b' } | null;
  btcAboveBandSince?: number;
  btcBelowBandSince?: number;
  endTs?: number;
}): EngineStateForStrategy {
  const s = emptyState();
  s.btcPrice = opts.btc;
  s.targetPrice = opts.target;
  s.last10Prices = opts.last10 ?? [];
  s.upAsks = new Map(Object.entries(opts.upAsks ?? {}).map(([k, v]) => [Number(k), v]));
  s.upBids = new Map(Object.entries(opts.upBids ?? {}).map(([k, v]) => [Number(k), v]));
  s.downAsks = new Map(Object.entries(opts.downAsks ?? {}).map(([k, v]) => [Number(k), v]));
  s.downBids = new Map(Object.entries(opts.downBids ?? {}).map(([k, v]) => [Number(k), v]));
  s.paperUp = opts.paperUp ?? null;
  s.paperDown = opts.paperDown ?? null;
  s.btcAboveBandSince = opts.btcAboveBandSince ?? 0;
  s.btcBelowBandSince = opts.btcBelowBandSince ?? 0;
  s.market = {
    slug: 'btc-updown-5m-test',
    conditionId: '0xc',
    upToken: '0xup',
    downToken: '0xdown',
    endTs: opts.endTs ?? 1_000_000.0,
    upPrice: 0.5, downPrice: 0.5,
  };
  return s;
}

describe('computeActions empty', () => {
  it('returns no actions on empty state', () => {
    expect(computeActions(emptyState(), defaultCfg(), 0)).toEqual([]);
  });

  it('returns no actions when market is null', () => {
    const s = stateForWindow({ btc: 100_000, target: 100_000 });
    s.market = null;
    expect(computeActions(s, defaultCfg(), 1_000_000 - 100)).toEqual([]);
  });
});

describe('Strategy A UP', () => {
  it('fires under canonical conditions', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyUp', trigger: 'strat_a' }]);
  });

  it('blocked by warmup (< 10 prices)', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(9).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by dead zone', () => {
    const s = stateForWindow({
      btc: 107_405, target: 107_400,
      last10: Array(10).fill(107_400),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by max entry price', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.95: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by min time to close', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 20)).toEqual([]);
  });

  it('blocked by existing UP paper position', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_999, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked when no UP ask liquidity', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: {},
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked when target not set (cold start)', () => {
    const s = stateForWindow({
      btc: 107_500, target: 0,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });
});

describe('Strategy A DOWN', () => {
  it('fires under canonical conditions', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyDown', trigger: 'strat_a' }]);
  });

  it('blocked by dead zone', () => {
    const s = stateForWindow({
      btc: 107_395, target: 107_400,
      last10: Array(10).fill(107_400),
      downAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('blocked by existing DOWN paper position', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_999, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });
});

describe('Strategy B UP (sustained breakout)', () => {
  it('fires after 10s continuous above band', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out).toContainEqual({ kind: 'BuyUp', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_902,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out.some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('does not fire when band-since is zero', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 0,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by existing UP paper position', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
      paperUp: { side: 'up', entryPrice: 0.50, sizeShares: 10, entryTs: 999_900, trigger: 'strat_b' },
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by max entry price', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.95: 100 },
      btcAboveBandSince: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked by min time to close', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_870,
      endTs: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_889)
      .some(a => a.kind === 'BuyUp' && a.trigger === 'strat_b')).toBe(false);
  });
});

describe('A wins over B on same side', () => {
  it('emits only the A action when both would fire', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      last10: Array(10).fill(107_450),
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    const upBuys = out.filter(a => a.kind === 'BuyUp');
    expect(upBuys).toEqual([{ kind: 'BuyUp', trigger: 'strat_a' }]);
  });
});

describe('Strategy B DOWN (sustained breakout)', () => {
  it('fires after 10s continuous below band', () => {
    const s = stateForWindow({
      btc: 107_340, target: 107_400,
      downAsks: { 0.70: 100 },
      btcBelowBandSince: 999_900,
    });
    expect(computeActions(s, defaultCfg(), 999_911))
      .toContainEqual({ kind: 'BuyDown', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_340, target: 107_400,
      downAsks: { 0.70: 100 },
      btcBelowBandSince: 999_902,
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyDown' && a.trigger === 'strat_b')).toBe(false);
  });
});

describe('Take profit', () => {
  it('UP fires when bid reaches entry + 8¢', () => {
    const s = stateForWindow({
      btc: 107_450, target: 107_400,
      upBids: { 0.53: 100, 0.52: 50 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellUp', reason: 'take_profit' });
  });

  it('UP does not fire below threshold', () => {
    const s = stateForWindow({
      btc: 107_450, target: 107_400,
      upBids: { 0.52: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950)
      .some(a => a.kind === 'SellUp' && a.reason === 'take_profit')).toBe(false);
  });

  it('UP ignores dead zone', () => {
    const s = stateForWindow({
      btc: 107_405, target: 107_400,
      upBids: { 0.53: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellUp', reason: 'take_profit' });
  });

  it('DOWN fires when bid reaches entry + 8¢', () => {
    const s = stateForWindow({
      btc: 107_350, target: 107_400,
      downBids: { 0.53: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_950))
      .toContainEqual({ kind: 'SellDown', reason: 'take_profit' });
  });
});

describe('Flush loser', () => {
  it('UP fires at window-end when underwater', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.40: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
      endTs: 1_000_000,
    });
    expect(computeActions(s, defaultCfg(), 999_995))
      .toContainEqual({ kind: 'SellUp', reason: 'flush_loser' });
  });

  it('UP does not fire when winning', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.46: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_995)
      .some(a => a.kind === 'SellUp' && a.reason === 'flush_loser')).toBe(false);
  });

  it('UP does not fire outside window', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      upBids: { 0.40: 100 },
      paperUp: { side: 'up', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_980)
      .some(a => a.kind === 'SellUp' && a.reason === 'flush_loser')).toBe(false);
  });

  it('DOWN fires at window-end when underwater', () => {
    const s = stateForWindow({
      btc: 107_400, target: 107_400,
      downBids: { 0.40: 100 },
      paperDown: { side: 'down', entryPrice: 0.45, sizeShares: 11.1, entryTs: 999_900, trigger: 'strat_a' },
    });
    expect(computeActions(s, defaultCfg(), 999_995))
      .toContainEqual({ kind: 'SellDown', reason: 'flush_loser' });
  });
});
