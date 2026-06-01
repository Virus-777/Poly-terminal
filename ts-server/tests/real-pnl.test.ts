import { describe, it, expect } from 'vitest';
import { computeRealClosePnl } from '../src/real-pnl.js';
import type { Pair } from '../src/models.js';

function basePair(over: Partial<Pair> = {}): Pair {
  return {
    mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
    sizeShares: 10, entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
    restingProceeds: 0, ...over,
  };
}

describe('computeRealClosePnl', () => {
  it('unhedged emergency-main fill: proceeds = limit*shares, cost = entry*shares', () => {
    // main bought @0.55, emergency sold @0.30, no opp. 10 shares.
    const p = basePair({ restingProceeds: 0.30 * 10 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    expect(pnl).toBeCloseTo(0.30 * 10 - 0.55 * 10, 6);   // -2.5
  });

  it('hedged, both legs sold via resting limits: includes opp cost basis', () => {
    // main @0.55, opp @0.30, emergency main sold @0.51, emergency opp sold @0.57.
    const p = basePair({ oppEntryPrice: 0.30, restingProceeds: 0.51 * 10 + 0.57 * 10 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    const cost = 0.55 * 10 + 0.30 * 10;
    expect(pnl).toBeCloseTo(0.51 * 10 + 0.57 * 10 - cost, 6);
  });

  it('rotation resolution, main still held and won: settlement counts', () => {
    // main @0.55 held to resolution, won → $1*10 settlement. no opp, no resting sells.
    const p = basePair({ restingProceeds: 0 });
    const pnl = computeRealClosePnl(p, { mainSettlement: 10, oppSettlement: 0 });
    expect(pnl).toBeCloseTo(10 - 0.55 * 10, 6);   // +4.5
  });
});
