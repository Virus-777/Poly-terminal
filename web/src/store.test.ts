import { describe, it, expect, beforeEach } from 'vitest';
import { useStore, applyEvent } from './store';
import type { WireEvent, WireEngineState, WireStrategy } from './types';

const baseState: WireEngineState = {
  btc_price: 0, btc_prev: 0, target_price: 0,
  chainlink_price: 0, chainlink_ts: 0,
  spot_history: [],
  spot_connected: false, poly_connected: false, clob_authenticated: false,
  market: null, target_ts: 0,
  up_bids: {}, up_asks: {}, down_bids: {}, down_asks: {},
  balance: -1, portfolio_val: 0,
  positions: [], open_orders: [],
};

beforeEach(() => {
  useStore.getState().reset();
});

describe('store dispatch', () => {
  it('snapshot populates the slices', () => {
    const ev: WireEvent = {
      type: 'snapshot',
      ts:   1000,
      data: {
        state: { ...baseState, btc_price: 78000, target_price: 78050,
                 spot_connected: true, balance: 100 },
        logs:  [{ ts: 999, source: 'binance', level: 'info', msg: 'hello' }],
      },
    };
    applyEvent(ev);
    const s = useStore.getState();
    expect(s.btc.price).toBe(78000);
    expect(s.target).toBe(78050);
    expect(s.conn.spot).toBe(true);
    expect(s.balance).toBe(100);
    expect(s.logs.length).toBe(1);
    expect(s.logs[0].msg).toBe('hello');
  });

  it('btc_tick appends to spot history and updates btc.prev', () => {
    applyEvent({ type: 'btc_tick', ts: 1, data: { price: 100, prev: 99 } });
    applyEvent({ type: 'btc_tick', ts: 2, data: { price: 101, prev: 100 } });
    const s = useStore.getState();
    expect(s.btc.price).toBe(101);
    expect(s.btc.prev).toBe(100);
    expect(s.spotHistory.length).toBe(2);
    expect(s.spotHistory[0]).toEqual([1, 100]);
    expect(s.spotHistory[1]).toEqual([2, 101]);
  });

  it('btc_tick trims history older than 310 seconds', () => {
    applyEvent({ type: 'btc_tick', ts: 1000, data: { price: 100, prev: 100 } });
    applyEvent({ type: 'btc_tick', ts: 1500, data: { price: 200, prev: 100 } });
    const s = useStore.getState();
    // Cutoff is now - 310 = 1500 - 310 = 1190; the t=1000 entry is dropped.
    expect(s.spotHistory.length).toBe(1);
    expect(s.spotHistory[0]).toEqual([1500, 200]);
  });

  it('target updates target slice', () => {
    applyEvent({ type: 'target', ts: 1, data: { price: 78001.5 } });
    expect(useStore.getState().target).toBe(78001.5);
  });

  it('connection flips conn dots', () => {
    applyEvent({ type: 'connection', ts: 1, data: { spot: true, poly: false, clob: true } });
    const s = useStore.getState();
    expect(s.conn.spot).toBe(true);
    expect(s.conn.poly).toBe(false);
    expect(s.conn.clob).toBe(true);
  });

  it('orderbook replaces all four book sides and best prices', () => {
    applyEvent({
      type: 'orderbook', ts: 1,
      data: {
        up_bids: [[0.5, 100]], up_asks: [[0.51, 50]],
        down_bids: [[0.49, 80]], down_asks: [[0.50, 60]],
        up_buy: 0.51, up_sell: 0.5, down_buy: 0.50, down_sell: 0.49,
      },
    });
    const s = useStore.getState();
    expect(s.orderbook.upBids).toEqual([[0.5, 100]]);
    expect(s.orderbook.upAsks).toEqual([[0.51, 50]]);
    expect(s.orderbook.upBuy).toBe(0.51);
  });

  it('log appends and caps at 500', () => {
    for (let i = 0; i < 600; i++) {
      applyEvent({
        type: 'log', ts: i,
        data: { ts: i, source: 'binance', level: 'info', msg: `msg ${i}` },
      });
    }
    const s = useStore.getState();
    expect(s.logs.length).toBe(500);
    expect(s.logs[0].msg).toBe('msg 100');
    expect(s.logs[499].msg).toBe('msg 599');
  });

  it('maps a real-mode strategy event with both ledgers', () => {
    const wireStrat: WireStrategy = {
      enabled: true,
      size_usd: 25,
      latency_ms: 0,
      mode: 'real',
      paper_mode: false,
      paper_balance: 42.5,
      paper_realized_pnl: -2.5,
      real_balance: 18.0,
      real_realized_pnl: 1.25,
      pair: null,
    };
    const ev: WireEvent = { type: 'strategy', ts: 2000, data: wireStrat };
    applyEvent(ev);
    const s = useStore.getState();
    expect(s.strategy.mode).toBe('real');
    expect(s.strategy.paperBalance).toBe(42.5);
    expect(s.strategy.paperRealizedPnl).toBe(-2.5);
    expect(s.strategy.realBalance).toBe(18.0);
    expect(s.strategy.realRealizedPnl).toBe(1.25);
    expect(s.strategy.pair).toBeNull();
    // combined PnL appended to history
    expect(s.pnlHistory[s.pnlHistory.length - 1][1]).toBeCloseTo(-1.25);
  });

  it('snapshot records server time offset', () => {
    const realNow = Date.now();
    const ev: WireEvent = {
      type: 'snapshot', ts: 1234567,
      data: { state: baseState, logs: [] },
    };
    applyEvent(ev);
    const offset = useStore.getState().serverTimeOffsetMs;
    expect(Math.abs(offset - (1234567 * 1000 - realNow))).toBeLessThan(50);
  });
});
