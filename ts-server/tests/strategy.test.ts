import { describe, it, expect } from 'vitest';
import {
  computeActions,
  type EngineStateForStrategy,
  type StratCfg,
} from '../src/strategy.js';
import type { PaperPair } from '../src/models.js';

function defaultCfg(): StratCfg {
  return {
    avgGap: 5.0, targetGapA: 10.0, targetGapB: 50.0,
    bSustainSeconds: 10.0, minEntryPrice: 0.40, maxEntryPrice: 0.90,
    minTimeToClose: 30.0, minTimeFromOpen: 30.0, deadZone: 10.0,
    hedgeOffset: 3, hedgeDeltaMain: 15, hedgeDeltaOpp: 8,
    hedgeEmergencyMain: 51, hedgeEmergencyOpp: 57,
    hedgeOppFloor: 10, hedgeOppFloorTrigger: 8,
    emergencyReversalBuffer: 0,
    holdFinalSeconds: 30,
    unhedgedEmergencyMain: 30,
    profitCooldownSeconds: 10,
  };
}

function emptyState(): EngineStateForStrategy {
  return {
    btcPrice: 0, targetPrice: 0,
    last10Prices: [],
    upAsks: new Map(), upBids: new Map(),
    downAsks: new Map(), downBids: new Map(),
    paperPair: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    market: null,
    lastProfitExitTs: 0,
  };
}

function stateForWindow(opts: {
  btc: number; target: number;
  last10?: number[];
  upAsks?: Record<number, number>; upBids?: Record<number, number>;
  downAsks?: Record<number, number>; downBids?: Record<number, number>;
  paperPair?: PaperPair | null;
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
  s.paperPair = opts.paperPair ?? null;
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

function pair(mainSide: 'up' | 'down'): PaperPair {
  return {
    mainSide, mainEntryPrice: 0.50, oppEntryPrice: 0.45,
    sizeShares: 10, entryTs: 999_999, trigger: 'strat_a',
    mainExit: null,
  };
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
    // Engine maintains up to 11 prices (newest unshifted at index 0); strategy
    // drops the newest via slice(1) and averages the prior 10.
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(11).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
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

  it('blocked by min entry price (lottery-priced ask filtered out)', () => {
    // bestAsk 0.10 < minEntryPrice 0.40 — should NOT enter even though all
    // other gates pass. Prevents emergency-exit fake-PnL exploit at low entries.
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(11).fill(107_493),
      upAsks: { 0.10: 100 },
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

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(10).fill(107_493),
      upAsks: { 0.50: 100 },
      paperPair: pair('up'),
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
      last10: Array(11).fill(107_307),
      downAsks: { 0.50: 100 },
    });
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_a' }]);
  });

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_300, target: 107_400,
      last10: Array(10).fill(107_307),
      downAsks: { 0.50: 100 },
      paperPair: pair('down'),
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
    expect(out).toContainEqual({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_b' });
  });

  it('does not fire at 9s', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_902,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out.some(a => a.kind === 'BuyPair' && a.trigger === 'strat_b')).toBe(false);
  });

  it('blocked when a pair is already held', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
      paperPair: pair('up'),
    });
    expect(computeActions(s, defaultCfg(), 999_911)
      .some(a => a.kind === 'BuyPair' && a.trigger === 'strat_b')).toBe(false);
  });
});

describe('Post-profit cooldown', () => {
  it('blocks new entries while now - lastProfitExitTs < profitCooldownSeconds', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(11).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    // Profit exit happened 3s ago; cooldown is 10s → block.
    s.lastProfitExitTs = (1_000_000 - 200) - 3;
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200)).toEqual([]);
  });

  it('allows new entries once the cooldown elapses', () => {
    const s = stateForWindow({
      btc: 107_500, target: 107_400,
      last10: Array(11).fill(107_493),
      upAsks: { 0.50: 100 },
    });
    // Profit exit happened 11s ago; cooldown 10s elapsed → allowed.
    s.lastProfitExitTs = (1_000_000 - 200) - 11;
    expect(computeActions(s, defaultCfg(), 1_000_000 - 200))
      .toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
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
      .toContainEqual({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
  });
});

describe('priority', () => {
  it('A wins over B on the same side (only the A action emitted)', () => {
    const s = stateForWindow({
      btc: 107_460, target: 107_400,
      last10: Array(11).fill(107_450),
      upAsks: { 0.70: 100 },
      btcAboveBandSince: 999_900,
    });
    const out = computeActions(s, defaultCfg(), 999_911);
    expect(out).toEqual([{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]);
  });
});
