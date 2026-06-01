import { describe, it, expect } from 'vitest';
import { BotEngine } from '../src/engine.js';

describe('recordPnlPoint charts total realized PnL (paper + real)', () => {
  it('charts real-mode PnL moves (not just paper)', () => {
    const e = new BotEngine();
    e.state.realRealizedPnl = 1.25;     // a real-mode close moved real PnL
    e.recordPnlPoint();
    const last = e.state.pnlHistory[e.state.pnlHistory.length - 1];
    expect(last[1]).toBeCloseTo(1.25, 6);
  });

  it('charts the SUM when both paper and real have moved', () => {
    const e = new BotEngine();
    e.state.paperRealizedPnl = -2.5;
    e.state.realRealizedPnl = 1.25;
    e.recordPnlPoint();
    const last = e.state.pnlHistory[e.state.pnlHistory.length - 1];
    expect(last[1]).toBeCloseTo(-1.25, 6);   // -2.5 + 1.25, matches the frontend
  });

  it('dedupes against the total, not the paper value', () => {
    const e = new BotEngine();
    e.state.realRealizedPnl = 3;
    e.recordPnlPoint();
    e.recordPnlPoint();                 // total unchanged → no second point
    expect(e.state.pnlHistory.length).toBe(1);
  });
});
