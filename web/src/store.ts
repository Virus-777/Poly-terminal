import { create } from 'zustand';
import type {
  WireEvent,
  WireEngineState,
  WireMarket,
  WirePosition,
  WireOpenOrder,
  WireAutoState,
  WireHolding,
  ConnLevel,
} from './types';

const HISTORY_RETENTION_SECONDS = 310;
const LOG_CAP   = 500;
const TRADE_CAP = 200;

// Module-scope WS cleanup handle. Set by connect(), called by disconnect().
let stopWs: (() => void) | null = null;

// ── Camel-cased store types ──────────────────────────────────────────────────
export interface Holding {
  direction:   'UP' | 'DOWN';
  token:       string;
  entryPrice:  number;
  shares:      number;
  ts:          string;
}

export interface AutoState {
  enabled:          boolean;
  size:             number;
  orderType:        'FOK' | 'GTC';
  busy:             boolean;
  signalPending:    boolean;
  buyCount:         number;
  holdingUp:        Holding | null;
  holdingDown:      Holding | null;
  realizedPnlToday: number;
  dailyKilled:      boolean;
  sigmaPerSec:      number;
  lastFairUp:       number;
  lastFairDn:       number;
}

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

export interface TradeEvent {
  ts:        number;
  action:    'buy' | 'sell';
  direction: 'UP' | 'DOWN';
  reason:    string;
  price:     number;
  size:      number;
  status:    'submitted' | 'confirmed' | 'failed';
  error:     string | null;
}

export interface Toast {
  id:    number;
  ts:    number;
  tone:  'info' | 'success' | 'warn' | 'danger';
  title: string;
  body:  string;
}

interface State {
  btc:           { price: number; prev: number };
  target:        number;
  market:        Market | null;
  orderbook:     Orderbook;
  spotHistory:   [number, number][];
  conn:          { pyth: boolean; poly: boolean; clob: boolean; ws: ConnLevel };
  balance:       number;
  portfolioVal:  number;
  positions:     Position[];
  orders:        OpenOrder[];
  auto:          AutoState;
  logs:          LogEntry[];
  trades:        TradeEvent[];
  toasts:        Toast[];
  serverTimeOffsetMs: number;
  // Strategy v2 paper-mode constants (server-startup values; never change at runtime)
  paperMode:        boolean;
  paperBalanceInit: number;
  // actions
  reset:        () => void;
  connect:      () => void;
  disconnect:   () => void;
  dismissToast: (id: number) => void;
}

const emptyOrderbook: Orderbook = {
  upBids: [], upAsks: [], downBids: [], downAsks: [],
  upBuy: 0, upSell: 0, downBuy: 0, downSell: 0,
};

const emptyAuto: AutoState = {
  enabled: false, size: 5, orderType: 'FOK',
  busy: false, signalPending: false, buyCount: 0,
  holdingUp: null, holdingDown: null,
  realizedPnlToday: 0, dailyKilled: false,
  sigmaPerSec: 0, lastFairUp: 0, lastFairDn: 0,
};

function holdingFromWire(h: WireHolding | null): Holding | null {
  if (!h) return null;
  return {
    direction:  h.direction === 'DOWN' ? 'DOWN' : 'UP',
    token:      h.token,
    entryPrice: h.entry_price,
    shares:     h.shares,
    ts:         h.ts,
  };
}

function autoFromWire(a: WireAutoState): AutoState {
  return {
    enabled:          a.enabled,
    size:             a.size,
    orderType:        a.order_type,
    busy:             a.busy,
    signalPending:    a.signal_pending,
    buyCount:         a.buy_count,
    holdingUp:        holdingFromWire(a.holding_up),
    holdingDown:      holdingFromWire(a.holding_down),
    realizedPnlToday: a.realized_pnl_today ?? 0,
    dailyKilled:      a.daily_killed ?? false,
    sigmaPerSec:      a.sigma_per_sec ?? 0,
    lastFairUp:       a.last_fair_up ?? 0,
    lastFairDn:       a.last_fair_dn ?? 0,
  };
}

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
  // Server should send pnl/pnl_pct, but fall back to computing them so a missing
  // field (e.g. older server build) doesn't crash the table.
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
      pyth: state.pyth_connected,
      poly: state.poly_connected,
      clob: state.clob_authenticated,
      ws:   'open' as ConnLevel,
    },
    balance:          state.balance,
    portfolioVal:     state.portfolio_val,
    positions:        state.positions.map(positionFromWire),
    orders:           state.open_orders.map(orderFromWire),
    auto:             autoFromWire(state.auto),
    paperMode:        state.paper_mode ?? false,
    paperBalanceInit: state.paper_balance_init ?? 0,
  };
}

function initialState(): Omit<State, 'reset' | 'connect' | 'disconnect' | 'dismissToast'> {
  return {
    btc:           { price: 0, prev: 0 },
    target:        0,
    market:        null,
    orderbook:     { ...emptyOrderbook, upBids: [], upAsks: [], downBids: [], downAsks: [] },
    spotHistory:   [],
    conn:          { pyth: false, poly: false, clob: false, ws: 'connecting' },
    balance:       -1,
    portfolioVal:  0,
    positions:     [],
    orders:        [],
    auto:          { ...emptyAuto },
    logs:          [],
    trades:        [],
    toasts:        [],
    serverTimeOffsetMs: 0,
    paperMode:        false,
    paperBalanceInit: 0,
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
    // Ensure any prior session is fully torn down (idempotent under StrictMode).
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
      ws.onerror = () => { /* swallow; close handler reconnects */ };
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

  dismissToast: (id) => {
    set({ toasts: get().toasts.filter(t => t.id !== id) });
  },
}));

// Total cost (entry-price × shares) of every currently-open holding.
// The cash-only paper balance subtracts this from realized P&L so the
// headline drops by the full trade cost on buy and rises by the full
// proceeds on sell — matching a literal wallet view.
export function openPositionsCost(
  holdingUp:   Holding | null,
  holdingDown: Holding | null,
): number {
  let cost = 0;
  if (holdingUp)   cost += holdingUp.entryPrice   * holdingUp.shares;
  if (holdingDown) cost += holdingDown.entryPrice * holdingDown.shares;
  return cost;
}

// Unrealized P&L on currently-open holdings, marked-to-market against the
// top bid (the price we'd realize if we sold right now). Used as a
// secondary breakdown row alongside the cash-only headline so the operator
// can see how open positions are tracking without conflating cash and MTM.
//
// Returns 0 when no positions are open or the bid book is empty (no MTM
// reference available).
export function unrealizedPnl(
  holdingUp:   Holding | null,
  holdingDown: Holding | null,
  upSell:      number,
  downSell:    number,
): number {
  let pnl = 0;
  if (holdingUp   && upSell   > 0) pnl += holdingUp.shares   * (upSell   - holdingUp.entryPrice);
  if (holdingDown && downSell > 0) pnl += holdingDown.shares * (downSell - holdingDown.entryPrice);
  return pnl;
}

// Toast cap (oldest dropped if exceeded).
const TOAST_CAP = 6;
let _toastIdSeq = 1;
function pushToast(t: Omit<Toast, 'id'>): void {
  const id = _toastIdSeq++;
  const cur = useStore.getState().toasts;
  const next = [...cur, { ...t, id }];
  while (next.length > TOAST_CAP) next.shift();
  useStore.setState({ toasts: next });
}

function toastForTrade(ev: { ts: number } & TradeEvent): Toast | null {
  // Only toast on terminal status to avoid double-firing on submitted+confirmed.
  if (ev.status === 'submitted') return null;

  const dir   = ev.direction;
  const verb  = ev.action === 'buy' ? 'BUY' : 'SELL';
  const price = ev.price ? ev.price.toFixed(3) : '—';

  if (ev.status === 'failed') {
    return {
      id: 0, ts: ev.ts, tone: 'danger',
      title: `${verb} ${dir} failed`,
      body: ev.error ?? 'unknown error',
    };
  }

  // confirmed
  let tone: Toast['tone'] = 'info';
  if (ev.action === 'buy') {
    tone = 'info';
  } else {
    // For sells, color by reason.
    if (ev.reason === 'TP')         tone = 'success';
    else if (ev.reason === 'SL')    tone = 'danger';
    else if (ev.reason === 'Timeout') tone = 'warn';
    else                              tone = 'info';   // Resolution, manual, etc.
  }

  const sizeLabel = ev.action === 'buy'
    ? `$${ev.size.toFixed(2)}`
    : `${ev.size.toFixed(2)} sh`;
  const reasonTag = ev.reason ? ` [${ev.reason}]` : '';
  return {
    id: 0, ts: ev.ts, tone,
    title: `${verb} ${dir}${reasonTag}`,
    body:  `@ ${price} · ${sizeLabel}`,
  };
}

// Test-friendly entry point: applies a parsed event to the store.
export function applyEvent(ev: WireEvent): void {
  const set = useStore.setState;
  switch (ev.type) {
    case 'snapshot': {
      set({
        ...applyState(ev.data.state),
        logs: ev.data.logs.map(l => ({ ...l })),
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
    case 'chart_history': {
      set({ spotHistory: ev.data.points.slice() });
      return;
    }
    case 'target': {
      set({ target: ev.data.price });
      return;
    }
    case 'connection': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, pyth: ev.data.pyth, poly: ev.data.poly, clob: ev.data.clob } });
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
      // Recorded but no dedicated slice; reserved for future use.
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
    case 'auto_state': {
      set({ auto: autoFromWire(ev.data) });
      return;
    }
    case 'log': {
      const cur = useStore.getState();
      const next = [...cur.logs, ev.data];
      while (next.length > LOG_CAP) next.shift();
      set({ logs: next });
      // Side-effect: BUY UP/DOWN MOMENT signals from the engine are
      // surfaced as a toast so the operator catches them without watching
      // the log panel. Backend already enforces a 5-second per-side
      // cooldown, so no extra rate-limit is needed here.
      if (ev.data.source === 'signal') {
        const m = ev.data.msg.match(/^THIS IS BUY (UP|DOWN) MOMENT(?::\s*(.+))?$/);
        if (m) {
          const dir     = m[1] as 'UP' | 'DOWN';
          const askInfo = m[2] ?? '';
          pushToast({
            ts:    ev.ts,
            tone:  dir === 'UP' ? 'success' : 'danger',
            title: `BUY ${dir} MOMENT`,
            body:  askInfo ? `ask ${askInfo}` : '',
          });
        }
      }
      return;
    }
    case 'trade': {
      const cur = useStore.getState();
      const tradeEvent: TradeEvent = { ts: ev.ts, ...ev.data };
      const next: TradeEvent[] = [...cur.trades, tradeEvent];
      while (next.length > TRADE_CAP) next.shift();
      set({ trades: next });
      // Side-effect: push a toast for confirmed/failed terminal events.
      const toast = toastForTrade(tradeEvent);
      if (toast) pushToast(toast);
      return;
    }
    case 'shutdown': {
      const cur = useStore.getState();
      set({ conn: { ...cur.conn, ws: 'closed' } });
      return;
    }
  }
}
