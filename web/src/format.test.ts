import { describe, it, expect } from 'vitest';
import { fmtUSD, fmtPct, fmtDuration, fmtPrice3, fmtChange } from './format';

describe('fmtUSD', () => {
  it('formats with two decimals and comma separators', () => {
    expect(fmtUSD(78148.57)).toBe('$78,148.57');
    expect(fmtUSD(0)).toBe('$0.00');
    expect(fmtUSD(1000)).toBe('$1,000.00');
  });
});

describe('fmtPct', () => {
  it('formats with one decimal and trailing %', () => {
    expect(fmtPct(0.521)).toBe('52.1%');
    expect(fmtPct(1.0)).toBe('100.0%');
    expect(fmtPct(0.0001)).toBe('0.0%');
  });
});

describe('fmtDuration', () => {
  it('formats unix seconds delta as M:SS, never negative', () => {
    expect(fmtDuration(125)).toBe('2:05');
    expect(fmtDuration(60)).toBe('1:00');
    expect(fmtDuration(0)).toBe('0:00');
    expect(fmtDuration(-5)).toBe('0:00');
    expect(fmtDuration(305)).toBe('5:05');
  });
});

describe('fmtPrice3', () => {
  it('formats share prices to 3 decimals', () => {
    expect(fmtPrice3(0.521)).toBe('0.521');
    expect(fmtPrice3(0.5)).toBe('0.500');
    expect(fmtPrice3(0)).toBe('0.000');
  });
});

describe('fmtChange', () => {
  it('formats a signed change with $ and color hint', () => {
    expect(fmtChange(0.98)).toEqual({ text: '+$0.98', sign: 'up' });
    expect(fmtChange(-1.50)).toEqual({ text: '-$1.50', sign: 'down' });
    expect(fmtChange(0)).toEqual({ text: '+$0.00', sign: 'up' });
  });
});
