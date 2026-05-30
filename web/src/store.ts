import { create } from 'zustand';
import type {
  WireEvent,
  WireEngineState,
  WireMarket,
  WirePosition,
  WireOpenOrder,
  ConnLevel,
} from './types';

const HISTORY_RETENTION_SECONDS = 310;
const LOG_CAP   = 500;

let stopWs: (() => void) | null = null;

export interface Market {
  slug:       string;
  endTs:      number;
  upToken:    string;
  downToken:  string;
  upPrice:    number;
  downPrice:  number;
}

export interface Position {
  label:      string;
  size:       number;
  avgPrice:   number;
  curPrice:   number;
  pnl:        number;
  pnlPct:     number;
  createdAt:  string;
}

export interface OpenOrder {
  orderId:       string;
  label:         string;
  side:          string;
  price:         number;
  originalSize:  number;
  sizeMatched:   number;
  status:        string;
  createdAt:     string;
}

export interface Orderbook {
  upBids:    [number, number][];
  upAsks:    [number, number][];
  downBids:  [number, number][];
  downAsks:  [number, number][];
  upBuy:     number;
  upSell:    number;
  downBuy:   number;
  downSell:  number;
}

export interface LogEntry {
  ts:     number;
  source: string;
  level:  'info' | 'warn' | 'error' | 'debug';
  msg:    string;
}

export interface Strategy {
  enabled:            boolean;
  sizeUsd:            number;
  latencyMs:          number;
  mode:               'paper' | 'real';
  paperMode:          boolean;
  paperBalance:       number;
  paperRealizedPnl:   number;
  realBalance:        number;
  realRealizedPnl:    number;
  pair: {
    mainSide: 'up' | 'down';
    mainEntryPrice: number;
    oppEntryPrice: number | null;
    sizeShares: number;
    entryTs: number;
    trigger: 'strat_a' | 'strat_b';
    mainExit: {
      sellPrice:    number;
      proceeds:     number;
      oppSellLimit: number;
      ts:           number;
    } | null;
    mode: 'paper' | 'real';
    mainOrderID?: string;
    oppOrderID?: string;
    profitMainOrderID?: string;
    profitOppOrderID?: string;
    emergencyOppOrderID?: string;
    oppPostedLimit?: number;
  } | null;
}

interface State {
  btc:           { price: number; prev: number };
  target:        number;
  market:        Market | null;
  orderbook:     Orderbook;
  spotHistory:   [number, number][];
  conn:          { spot: boolean; poly: boolean; clob: boolean; ws: ConnLevel };
  balance:       number;
  portfolioVal:  number;
  positions:     Position[];
  orders:        OpenOrder[];
  logs:          LogEntry[];
  strategy:      Strategy;
  // Cumulative realized paper-PnL plotted over time. Seeded from snapshot,
  // appended on every `strategy` event where realizedPnl changes.
  pnlHistory:    [number, number][];
  // Share-price history. Each point: [ts, upMid, downMid] where mid = (bid+ask)/2.
  // Appended on every `orderbook` event when both sides have liquidity.
  marketHistory: [number, number, number][];
  // Timestamps of each `market` (rotation) event — used to draw dividers on
  // the share-price chart at the 5-minute boundary.
  marketRotations: number[];
  // Per-fill buy/sell markers fed by the server's `trade` event. Each entry:
  // ts, side ('up'|'down'), kind ('buy'|'sell'), price (0..1), label.
  tradeEvents: { ts: number; side: 'up' | 'down'; kind: 'buy' | 'sell'; price: number; label: string }[];
  // Live strategy config (mutated server-side via /api/strategy/config). The
  // dashboard modal renders one input per key using `stratMeta` for labels
  // and descriptions. Seeded from snapshot; refreshed on every `strat_cfg` event.
  stratCfg:    Record<string, number | boolean>;
  stratMeta:   Record<string, { label: string; section: string; unit: string; kind: 'bool' | 'number'; description: string }>;
  // When non-empty, the keys whose values were updated in the most recent
  // `strat_cfg` event — modal can flash those rows briefly.
  stratCfgRecentlyChanged: string[];
  serverTimeOffsetMs: number;
  reset:        () => void;
  connect:      () => void;
  disconnect:   () => void;
}

const emptyStrategy: Strategy = {
  enabled: false, sizeUsd: 0, latencyMs: 0,
  mode: 'paper', paperMode: true,
  paperBalance: 0, paperRealizedPnl: 0,
  realBalance: 0, realRealizedPnl: 0,
  pair: null,
};

const emptyOrderbook: Orderbook = {
  upBids: [], upAsks: [], downBids: [], downAsks: [],
  upBuy: 0, upSell: 0, downBuy: 0, downSell: 0,
};

function marketFromWire(m: WireMarket | null): Market | null {
  if (!m) return null;
  return {
    slug:      m.slug,
    endTs:     m.end_ts,
    upToken:   m.up_token,
    downToken: m.down_token,
    upPrice:   m.up_price,
    downPrice: m.down_price,
  };
}

function num(x: unknown): number {
  const n = typeof x === 'number' ? x : Number(x);
  return Number.isFinite(n) ? n : 0;
}

function positionFromWire(p: WirePosition): Position {
  const size     = num(p.size);
  const avgPrice = num(p.avg_price);
  const curPrice = num(p.cur_price);
  const pnl    = p.pnl    !== undefined ? num(p.pnl)    : size * (curPrice - avgPrice);
  const pnlPct = p.pnl_pct !== undefined ? num(p.pnl_pct) : (avgPrice > 0 ? (curPrice / avgPrice - 1) * 100 : 0);
  return {
    label:     p.label,
    size,
    avgPrice,
    curPrice,
    pnl,
    pnlPct,
    createdAt: p.created_at,
  };
}

function orderFromWire(o: WireOpenOrder): OpenOrder {
  return {
    orderId:      o.order_id,
    label:        o.label,
    side:         o.side,
    price:        o.price,
    originalSize: o.original_size,
    sizeMatched:  o.size_matched,
    status:       o.status,
    createdAt:    o.created_at,
  };
}

/**
 * Compute mid-prices for UP and DOWN from the raw wire orderbook fields.
 * Robust to one-sided books: if a side has no bid, use the ask alone (and
 * vice versa). If a side has neither bid nor ask, fall back to `1 − other`
 * (binary-market complement). Returns 0 for a side only when both that side
 * and its complement are empty.
 */
export function computeMids(ob: {
  up_buy: number; up_sell: number; down_buy: number; down_sell: number;
}): { upMid: number; downMid: number } {
  // Note: up_buy = best ask (price to BUY UP), up_sell = best bid (price to SELL UP).
  const oneSide = (bid: number, ask: number): number => {
    if (bid > 0 && ask > 0) return (bid + ask) / 2;
    if (ask > 0) return ask;
    if (bid > 0) return bid;
    return 0;
  };
  let upMid   = oneSide(ob.up_sell,   ob.up_buy);
  let downMid = oneSide(ob.down_sell, ob.down_buy);
  if (upMid === 0   && downMid > 0) upMid   = 1 - downMid;
  if (downMid === 0 && upMid > 0)   downMid = 1 - upMid;
  return { upMid, downMid };
}

function dictPriceMapToPairs(d: { [k: string]: number }): [number, number][] {
  const out: [number, number][] = [];
  for (const k in d) out.push([Number(k), d[k]]);
  return out;
}

function bestPrice(d: { [k: string]: number }, mode: 'min' | 'max'): number {
  const keys = Object.keys(d);
  if (keys.length === 0) return 0;
  const nums = keys.map(Number);
  return mode === 'min' ? Math.min(...nums) : Math.max(...nums);
}

function applyState(state: WireEngineState): Partial<State> {
  return {
    btc: { price: state.btc_price, prev: state.btc_prev },
    target: state.target_price,
    market: marketFromWire(state.market),
    orderbook: {
      upBids:   dictPriceMapToPairs(state.up_bids),
      upAsks:   dictPriceMapToPairs(state.up_asks),
      downBids: dictPriceMapToPairs(state.down_bids),
      downAsks: dictPriceMapToPairs(state.down_asks),
      upBuy:    bestPrice(state.up_asks,   'min'),
      upSell:   bestPrice(state.up_bids,   'max'),
      downBuy:  bestPrice(state.down_asks, 'min'),
      downSell: bestPrice(state.down_bids, 'max'),
    },
    spotHistory: state.spot_history.slice(),
    conn: {
      spot: state.spot_connected,
      poly: state.poly_connected,
      clob: state.clob_authenticated,
      ws:   'open' as ConnLevel,
    },
    balance:          state.balance,
    portfolioVal:     state.portfolio_val,
    positions:        state.positions.map(positionFromWire),
    orders:           state.open_orders.map(orderFromWire),
  };
}

function strategyFromWire(s: import('./types').WireStrategy | undefined): Strategy {
  if (!s) return { ...emptyStrategy };
  return {
    enabled:           s.enabled,
    sizeUsd:           s.size_usd,
    latencyMs:         s.latency_ms,
    mode:              s.mode,
    paperMode:         s.paper_mode,
    paperBalance:      s.paper_balance,
    paperRealizedPnl:  s.paper_realized_pnl,
    realBalance:       s.real_balance,
    realRealizedPnl:   s.real_realized_pnl,
    pair: s.pair === null ? null : {
      mainSide:        s.pair.main_side,
      mainEntryPrice:  s.pair.main_entry_price,
      oppEntryPrice:   s.pair.opp_entry_price,
      sizeShares:      s.pair.size_shares,
      entryTs:         s.pair.entry_ts,
      trigger:         s.pair.trigger,
      mainExit:        s.pair.main_exit === null ? null : {
        sellPrice:    s.pair.main_exit.sell_price,
        proceeds:     s.pair.main_exit.proceeds,
        oppSellLimit: s.pair.main_exit.opp_sell_limit,
        ts:           s.pair.main_exit.ts,
      },
      mode:                  s.pair.mode,
      mainOrderID:           s.pair.main_order_id,
      oppOrderID:            s.pair.opp_order_id,
      profitMainOrderID:     s.pair.profit_main_order_id,
      profitOppOrderID:      s.pair.profit_opp_order_id,
      emergencyOppOrderID:   s.pair.emergency_opp_order_id,
      oppPostedLimit:        s.pair.opp_posted_limit,
    },
  };
}

function initialState(): Omit<State, 'reset' | 'connect' | 'disconnect'> {
  return {
    btc:           { price: 0, prev: 0 },
    target:        0,
    market:        null,
    orderbook:     { ...emptyOrderbook },
    spotHistory:   [],
    conn:          { spot: false, poly: false, clob: false, ws: 'connecting' },
    balance:       -1,
    portfolioVal:  0,
    positions:     [],
    orders:        [],
    logs:          [],
    strategy:      { ...emptyStrategy },
    pnlHistory:    [],
    marketHistory: [],
    marketRotations: [],
    tradeEvents: [],
    stratCfg: {},
    stratMeta: {},
    stratCfgRecentlyChanged: [],
    serverTimeOffsetMs: 0,
  };
}

export const useStore = create<State>((set, get) => ({
  ...initialState(),

  reset: () => {
    const s = get();
    s.disconnect();
    set({ ...initialState() });
  },

  connect: () => {
    stopWs?.();
    stopWs = null;

    const url = `ws://${location.host}/ws`;
    let ws: WebSocket | null = null;
    let backoff = 1000;
    let stopped = false;

    const open = () => {
      if (stopped) return;
      set({ conn: { ...get().conn, ws: 'connecting' } });
      ws = new WebSocket(url);
      ws.onopen = () => {
        backoff = 1000;
        set({ conn: { ...get().conn, ws: 'open' } });
      };
      ws.onmessage = (msg) => {
        try {
          const ev = JSON.parse(msg.data) as WireEvent;
          applyEvent(ev);
        } catch (e) {
          console.error('ws parse', e);
        }
      };
      ws.onerror = () => { };
      ws.onclose = () => {
        if (stopped) return;
        set({ conn: { ...get().conn, ws: 'closed' } });
        setTimeout(open, backoff);
        backoff = Math.min(backoff * 2, 30_000);
      };
    };

    stopWs = () => { stopped = true; ws?.close(); };
    open();
  },

  disconnect: () => {
    stopWs?.();
    stopWs = null;
  },
}));

export function applyEvent(ev: WireEvent): void {
  const set = useStore.setState;
  switch (ev.type) {
    case 'snapshot': {
      const strat = strategyFromWire(ev.data.strategy);
      // Restore the four rolling histories from the snapshot so a refresh
      // doesn't reset the charts. If the server hasn't sent them (e.g. older
      // build), fall back to seeding pnlHistory with a single snapshot point.
      const serverPnl    = ev.data.pnl_history;
      const serverMarket = ev.data.market_history;
      const serverRots   = ev.data.market_rotations;
      const serverTrades = ev.data.trade_events;
      set({
        ...applyState(ev.data.state),
        logs: ev.data.logs.map(l => ({ ...l })),
        strategy: strat,
        pnlHistory:      (serverPnl    && serverPnl.length    > 0) ? serverPnl    : [[ev.ts, strat.paperRealizedPnl + strat.realRealizedPnl]],
        marketHistory:   serverMarket ?? [],
        marketRotations: serverRots   ?? [],
        tradeEvents:     (serverTrades ?? []).map(t => ({
          ts: t.ts, side: t.side, kind: t.kind, price: t.price, label: t.label,
        })),
        // Seed live strategy config + per-field metadata. Both are server-
        // authoritative; modal renders against these.
        stratCfg:  ev.data.strat_cfg  ?? {},
        stratMeta: ev.data.strat_meta ?? {},
        stratCfgRecentlyChanged: [],
        serverTimeOffsetMs: ev.ts * 1000 - Date.now(),
      });
      return;
    }
    case 'btc_tick': {
      const cur = useStore.getState();
      const next = [...cur.spotHistory, [ev.ts, ev.data.price] as [number, number]];
      const cutoff = ev.ts - HISTORY_RETENTION_SECONDS;
      const trimmed = next.filter(([t]) => t >= cutoff);
      set({
        btc: { price: ev.data.price, prev: ev.data.prev },
        spotHistory: trimmed,
      });
      return;
    }
    case 'target': {
      set({ target: ev.data.price });
      return;
    }
    case 'connection': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, spot: ev.data.spot, poly: ev.data.poly, clob: ev.data.clob } });
      return;
    }
    case 'market': {
      const cur = useStore.getState();
      // Append a rotation marker only if it's a new slug.
      const newSlug = ev.data.slug;
      const rotations = cur.market?.slug === newSlug
        ? cur.marketRotations
        : [...cur.marketRotations, ev.ts];
      set({ market: marketFromWire(ev.data), marketRotations: rotations });
      return;
    }
    case 'orderbook': {
      // Append a market-history point whenever EITHER side has any liquidity.
      // up_buy = best ask, up_sell = best bid; same for down. Compute mid
      // robustly: use (bid+ask)/2 if both exist, else whichever single side
      // is available, else fall back to the complement (UP+DOWN ≈ 1 in a
      // binary market). Without this, one-sided books drop entire ticks.
      const cur = useStore.getState();
      const { upMid, downMid } = computeMids(ev.data);
      let marketHistory = cur.marketHistory;
      if (upMid > 0 || downMid > 0) {
        marketHistory = [...cur.marketHistory, [ev.ts, upMid, downMid] as [number, number, number]];
        if (marketHistory.length > 10000) marketHistory = marketHistory.slice(-10000);
      }
      set({
        orderbook: {
          upBids:   ev.data.up_bids,
          upAsks:   ev.data.up_asks,
          downBids: ev.data.down_bids,
          downAsks: ev.data.down_asks,
          upBuy:    ev.data.up_buy,
          upSell:   ev.data.up_sell,
          downBuy:  ev.data.down_buy,
          downSell: ev.data.down_sell,
        },
        marketHistory,
      });
      return;
    }
    case 'chainlink': {
      return;
    }
    case 'balance': {
      set({ balance: ev.data.balance, portfolioVal: ev.data.portfolio_val });
      return;
    }
    case 'positions': {
      set({ positions: ev.data.positions.map(positionFromWire) });
      return;
    }
    case 'orders': {
      set({ orders: ev.data.orders.map(orderFromWire) });
      return;
    }
    case 'log': {
      const cur = useStore.getState();
      const next = [...cur.logs, ev.data];
      while (next.length > LOG_CAP) next.shift();
      set({ logs: next });
      return;
    }
    case 'strategy': {
      const cur = useStore.getState();
      const wireStrat = ev.data as import('./types').WireStrategy;
      const newStrategy = strategyFromWire(wireStrat);
      const oldPnl = cur.strategy.realRealizedPnl + cur.strategy.paperRealizedPnl;
      const newPnl = newStrategy.realRealizedPnl + newStrategy.paperRealizedPnl;
      // Append a PnL point only when realized value moved. Strategy events also
      // fire on opp-leg fills and balance broadcasts where pnl is unchanged.
      const last = cur.pnlHistory[cur.pnlHistory.length - 1];
      const pnlHistory = (last && last[1] === newPnl && oldPnl === newPnl)
        ? cur.pnlHistory
        : [...cur.pnlHistory, [ev.ts, newPnl] as [number, number]];
      set({ strategy: newStrategy, pnlHistory });
      return;
    }
    case 'trade': {
      const cur = useStore.getState();
      const next = [...cur.tradeEvents, {
        ts:    ev.ts,
        side:  ev.data.side,
        kind:  ev.data.kind,
        price: ev.data.price,
        label: ev.data.label,
      }];
      // Cap to last 2000 trade markers — keeps marker rendering snappy.
      while (next.length > 2000) next.shift();
      set({ tradeEvents: next });
      return;
    }
    case 'strat_cfg': {
      set({
        stratCfg: ev.data.cfg,
        stratCfgRecentlyChanged: ev.data.changed,
      });
      // Clear the highlight after a short flash window so the modal can flash
      // changed rows without sticking.
      setTimeout(() => {
        const s = useStore.getState();
        // Only clear if no newer event has overridden it.
        if (s.stratCfgRecentlyChanged === ev.data.changed) {
          useStore.setState({ stratCfgRecentlyChanged: [] });
        }
      }, 1500);
      return;
    }
    case 'shutdown': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, ws: 'closed' } });
      return;
    }
  }
}
