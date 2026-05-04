import { describe, it, expect, beforeEach } from 'vitest';
import { useStore, applyEvent, unrealizedPnl, openPositionsCost } from './store';
import type { Holding } from './store';
import type { WireEvent, WireEngineState } from './types';

const baseState: WireEngineState = {
  btc_price: 0, btc_prev: 0, target_price: 0,
  chainlink_price: 0, chainlink_ts: 0,
  spot_history: [],
  pyth_connected: false, poly_connected: false, clob_authenticated: false,
  market: null, target_ts: 0,
  up_bids: {}, up_asks: {}, down_bids: {}, down_asks: {},
  balance: -1, portfolio_val: 0,
  positions: [], open_orders: [],
  auto: {
    enabled: false, size: 5, order_type: 'FOK',
    busy: false, signal_pending: false, buy_count: 0,
    holding_up: null, holding_down: null,
    realized_pnl_today: 0, daily_killed: false,
    sigma_per_sec: 0, last_fair_up: 0, last_fair_dn: 0,
  },
  paper_mode: false, paper_balance_init: 0,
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
                 pyth_connected: true, balance: 100 },
        logs:  [{ ts: 999, source: 'pyth', level: 'info', msg: 'hello' }],
      },
    };
    applyEvent(ev);
    const s = useStore.getState();
    expect(s.btc.price).toBe(78000);
    expect(s.target).toBe(78050);
    expect(s.conn.pyth).toBe(true);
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

  it('chart_history replaces spot history', () => {
    applyEvent({ type: 'btc_tick', ts: 1, data: { price: 100, prev: 100 } });
    applyEvent({ type: 'chart_history', ts: 2, data: { points: [] } });
    expect(useStore.getState().spotHistory.length).toBe(0);
  });

  it('target updates target slice', () => {
    applyEvent({ type: 'target', ts: 1, data: { price: 78001.5 } });
    expect(useStore.getState().target).toBe(78001.5);
  });

  it('connection flips conn dots', () => {
    applyEvent({ type: 'connection', ts: 1, data: { pyth: true, poly: false, clob: true } });
    const s = useStore.getState();
    expect(s.conn.pyth).toBe(true);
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
        data: { ts: i, source: 'pyth', level: 'info', msg: `msg ${i}` },
      });
    }
    const s = useStore.getState();
    expect(s.logs.length).toBe(500);
    expect(s.logs[0].msg).toBe('msg 100');
    expect(s.logs[499].msg).toBe('msg 599');
  });

  it('trade appends and caps at 200', () => {
    for (let i = 0; i < 250; i++) {
      applyEvent({
        type: 'trade', ts: i,
        data: { action: 'buy', direction: 'UP', reason: 'Manual',
                price: 0.5, size: 1, status: 'submitted', error: null },
      });
    }
    expect(useStore.getState().trades.length).toBe(200);
  });

  it('snapshot records server time offset', () => {
    const realNow = Date.now();
    const ev: WireEvent = {
      type: 'snapshot', ts: 1234567,
      data: { state: baseState, logs: [] },
    };
    applyEvent(ev);
    const offset = useStore.getState().serverTimeOffsetMs;
    // 1234567 * 1000 - realNow ≈ recorded offset (approximate equality)
    expect(Math.abs(offset - (1234567 * 1000 - realNow))).toBeLessThan(50);
  });
});

describe('unrealizedPnl', () => {
  const upHolding: Holding = {
    direction: 'UP', token: '0xup', entryPrice: 0.50, shares: 3.0, ts: '01-15 14:00',
  };
  const downHolding: Holding = {
    direction: 'DOWN', token: '0xdn', entryPrice: 0.40, shares: 5.0, ts: '01-15 14:00',
  };

  it('returns 0 when no positions are held', () => {
    expect(unrealizedPnl(null, null, 0.55, 0.45)).toBe(0);
  });

  it('computes UP-only positive unrealized when bid moved up from entry', () => {
    // 3 shares × (0.55 − 0.50) = +0.15
    expect(unrealizedPnl(upHolding, null, 0.55, 0)).toBeCloseTo(0.15, 6);
  });

  it('computes UP-only negative unrealized when bid dropped below entry', () => {
    // 3 shares × (0.45 − 0.50) = −0.15
    expect(unrealizedPnl(upHolding, null, 0.45, 0)).toBeCloseTo(-0.15, 6);
  });

  it('computes DOWN-only unrealized', () => {
    // 5 shares × (0.50 − 0.40) = +0.50
    expect(unrealizedPnl(null, downHolding, 0, 0.50)).toBeCloseTo(0.50, 6);
  });

  it('sums UP and DOWN sides when both held', () => {
    // 3 × (0.55 − 0.50) + 5 × (0.50 − 0.40) = 0.15 + 0.50 = 0.65
    expect(unrealizedPnl(upHolding, downHolding, 0.55, 0.50)).toBeCloseTo(0.65, 6);
  });

  it('returns 0 contribution when bid book is empty for that side', () => {
    // upSell = 0 means no MTM reference; UP holding contributes 0.
    expect(unrealizedPnl(upHolding, null, 0, 0)).toBe(0);
    expect(unrealizedPnl(null, downHolding, 0, 0)).toBe(0);
  });
});

describe('openPositionsCost', () => {
  const upHolding: Holding = {
    direction: 'UP', token: '0xup', entryPrice: 0.50, shares: 3.0, ts: '01-15 14:00',
  };
  const downHolding: Holding = {
    direction: 'DOWN', token: '0xdn', entryPrice: 0.40, shares: 5.0, ts: '01-15 14:00',
  };

  it('returns 0 with no positions', () => {
    expect(openPositionsCost(null, null)).toBe(0);
  });

  it('returns UP entry × shares for UP-only', () => {
    // 0.50 × 3.0 = 1.50
    expect(openPositionsCost(upHolding, null)).toBeCloseTo(1.50, 6);
  });

  it('returns DOWN entry × shares for DOWN-only', () => {
    // 0.40 × 5.0 = 2.00
    expect(openPositionsCost(null, downHolding)).toBeCloseTo(2.00, 6);
  });

  it('sums both sides', () => {
    // 1.50 + 2.00 = 3.50
    expect(openPositionsCost(upHolding, downHolding)).toBeCloseTo(3.50, 6);
  });

  it('matches the user-reported scenario: $50.27 → $48.77 after $1.50 BUY DOWN at 0.470', () => {
    // shares = 1.50 / 0.470 = 3.191489…
    // cost = 0.470 × 3.191489 = 1.50 (definitionally)
    const buyDown: Holding = {
      direction: 'DOWN', token: '0xdn', entryPrice: 0.470, shares: 1.50 / 0.470, ts: '08-11 11:00',
    };
    const init = 50.0;
    const realized = 0.27;
    const cost = openPositionsCost(null, buyDown);
    expect(cost).toBeCloseTo(1.50, 6);
    const cash = init + realized - cost;
    expect(cash).toBeCloseTo(48.77, 2);
  });
});
