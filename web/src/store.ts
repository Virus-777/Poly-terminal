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
  enabled:       boolean;
  sizeUsd:       number;
  latencyMs:     number;
  balance:       number;
  realizedPnl:   number;
  hasPaperUp:    boolean;
  hasPaperDown:  boolean;
  paperUpEntryPrice:   number | null;
  paperDownEntryPrice: number | null;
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
  serverTimeOffsetMs: number;
  reset:        () => void;
  connect:      () => void;
  disconnect:   () => void;
}

const emptyStrategy: Strategy = {
  enabled: false, sizeUsd: 0, latencyMs: 0,
  balance: 0, realizedPnl: 0,
  hasPaperUp: false, hasPaperDown: false,
  paperUpEntryPrice: null, paperDownEntryPrice: null,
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
    enabled:      s.enabled,
    sizeUsd:      s.size_usd,
    latencyMs:    s.latency_ms,
    balance:      s.balance,
    realizedPnl:  s.realized_pnl,
    hasPaperUp:   s.has_paper_up,
    hasPaperDown: s.has_paper_down,
    paperUpEntryPrice:   s.paper_up_entry_price,
    paperDownEntryPrice: s.paper_down_entry_price,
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
      set({
        ...applyState(ev.data.state),
        logs: ev.data.logs.map(l => ({ ...l })),
        strategy: strategyFromWire(ev.data.strategy),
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
      set({ market: marketFromWire(ev.data) });
      return;
    }
    case 'orderbook': {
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
      set({
        strategy: {
          enabled:      ev.data.enabled,
          sizeUsd:      ev.data.size_usd,
          latencyMs:    ev.data.latency_ms,
          balance:      ev.data.balance,
          realizedPnl:  ev.data.realized_pnl,
          hasPaperUp:   ev.data.has_paper_up,
          hasPaperDown: ev.data.has_paper_down,
          paperUpEntryPrice:   ev.data.paper_up_entry_price,
          paperDownEntryPrice: ev.data.paper_down_entry_price,
        },
      });
      return;
    }
    case 'shutdown': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, ws: 'closed' } });
      return;
    }
  }
}
