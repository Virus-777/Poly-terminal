import { describe, it, expect } from 'vitest';
import type { Pair } from '../src/models.js';
import { btcSlug, fmtUsd, windowTs } from '../src/models.js';

describe('windowTs', () => {
  it('floors to 5-minute boundary in epoch seconds', () => {
    expect(windowTs(1_000_000_100)).toBe(1_000_000_100 - (1_000_000_100 % 300));
  });
});

describe('btcSlug', () => {
  it('formats slug with explicit ts', () => {
    expect(btcSlug(1_700_000_000)).toBe('btc-updown-5m-1700000000');
  });
  it('formats slug from current 5-min floor when ts omitted', () => {
    const s = btcSlug();
    expect(s).toMatch(/^btc-updown-5m-\d+$/);
    const tail = Number(s.replace('btc-updown-5m-', ''));
    expect(tail % 300).toBe(0);
  });
});

describe('fmtUsd', () => {
  it('formats with $ and 2 decimals + thousands separators', () => {
    expect(fmtUsd(1234.567)).toBe('$1,234.57');
    expect(fmtUsd(0)).toBe('$0.00');
    expect(fmtUsd(107_500)).toBe('$107,500.00');
  });
});

describe('Pair resting-limit fields', () => {
  it('accepts the new optional resting-limit fields', () => {
    const p: Pair = {
      mainSide: 'up', mainEntryPrice: 0.55, oppEntryPrice: null,
      sizeShares: 9, entryTs: 0, trigger: 'strat_a', mainExit: null, mode: 'real',
      mainEmergencyLimit: 0.30,
      emergencyOppLimit: 0.57,
      profitOppLimit: 0.05,
      oppSold: false,
      restingProceeds: 0,
      hedgedUpgraded: false,
      holdFinalCancelled: false,
    };
    expect(p.mainEmergencyLimit).toBe(0.30);
    expect(p.restingProceeds).toBe(0);
  });
});
