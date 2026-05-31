// Snake-case wire-shape types matching the existing `web/src/types.ts`,
// plus serializers from internal camelCase shapes to wire-bound objects.
//
// The frontend reads these keys exactly — every renaming here is load-bearing.

import type {
  BtcMarket, Position, OpenOrder,
} from './models.js';
import { positionPnl, positionPnlPct } from './models.js';

// ── Wire-side types (mirror web/src/types.ts) ───────────────────────────────
export type WireMarket = {
  slug: string;
  condition_id: string;
  end_ts: number;
  up_token: string;
  down_token: string;
  up_price: number;
  down_price: number;
};

export type WirePosition = {
  asset?: string;      // token_id; optional for backwards compat with older saves
  label: string;
  size: number;
  avg_price: number;
  cur_price: number;
  pnl: number;
  pnl_pct: number;
  created_at: string;
};

export type WireOpenOrder = {
  order_id: string;
  label: string;
  side: string;
  price: number;
  original_size: number;
  size_matched: number;
  status: string;
  created_at: string;
};

export type WireLogEntry = {
  ts: number;
  source: string;
  level: 'info' | 'warn' | 'error' | 'debug';
  msg: string;
};

export type WirePair = {
  main_side: 'up' | 'down';
  main_entry_price: number;
  opp_entry_price: number | null;
  size_shares: number;
  entry_ts: number;
  trigger: 'strat_a' | 'strat_b';
  // Set when main has been emergency-sold and the pair is half-closed. The
  // frontend uses this to render "sold X → hold Y" instead of "hold X + Y".
  main_exit: {
    sell_price:    number;
    proceeds:      number;
    opp_sell_limit: number;
    ts:            number;
  } | null;
  mode: 'paper' | 'real';
  main_order_id?: string;
  opp_order_id?: string;
  profit_main_order_id?: string;
  profit_opp_order_id?: string;
  emergency_opp_order_id?: string;
  opp_posted_limit?: number;
};


export type WireStrategy = {
  enabled: boolean;
  size_usd: number;
  latency_ms: number;
  mode: 'paper' | 'real';
  paper_mode: boolean;
  paper_balance: number;
  paper_realized_pnl: number;
  real_balance: number;
  real_realized_pnl: number;
  pair: WirePair | null;
};

export type WireEngineState = {
  btc_price: number;
  btc_prev: number;
  target_price: number;
  chainlink_price: number;
  chainlink_ts: number;
  spot_history: [number, number][];
  spot_connected: boolean;
  poly_connected: boolean;
  clob_authenticated: boolean;
  market: WireMarket | null;
  target_ts: number;
  up_bids:   { [price: string]: number };
  up_asks:   { [price: string]: number };
  down_bids: { [price: string]: number };
  down_asks: { [price: string]: number };
  balance: number;
  portfolio_val: number;
  positions: WirePosition[];
  open_orders: WireOpenOrder[];
};

export type WireEvent =
  | { type: 'snapshot';  ts: number; data: {
      state: WireEngineState;
      logs: WireLogEntry[];
      strategy: WireStrategy;
      strat_cfg: Record<string, unknown>;
      strat_meta: Record<string, unknown>;
      market_history:   [number, number, number][];
      market_rotations: number[];
      pnl_history:      [number, number][];
      trade_events:     Array<{ ts: number; side: 'up' | 'down'; kind: 'buy' | 'sell'; price: number; label: string }>;
    } }
  | { type: 'btc_tick';  ts: number; data: { price: number; prev: number } }
  | { type: 'target';    ts: number; data: { price: number } }
  | { type: 'connection'; ts: number; data: { spot: boolean; poly: boolean; clob: boolean } }
  | { type: 'market';    ts: number; data: WireMarket }
  | { type: 'orderbook'; ts: number; data: {
      up_bids:   [number, number][]; up_asks:   [number, number][];
      down_bids: [number, number][]; down_asks: [number, number][];
      up_buy:   number; up_sell:   number;
      down_buy: number; down_sell: number;
    } }
  | { type: 'chainlink'; ts: number; data: { price: number } }
  | { type: 'balance';   ts: number; data: { balance: number; portfolio_val: number } }
  | { type: 'positions'; ts: number; data: { positions: WirePosition[] } }
  | { type: 'orders';    ts: number; data: { orders: WireOpenOrder[] } }
  | { type: 'log';       ts: number; data: WireLogEntry }
  | { type: 'strategy';  ts: number; data: WireStrategy }
  | { type: 'trade';     ts: number; data: WireTrade }
  | { type: 'strat_cfg'; ts: number; data: { cfg: Record<string, unknown>; changed: string[] } }
  | { type: 'shutdown';  ts: number; data: Record<string, never> };

// Per-fill trade marker emitted by the engine at each buy/sell. The frontend
// renders these as point markers on the share-price chart. Distinct from
// `log` (human-readable) and `strategy` (paper-pair state snapshot).
export type WireTrade = {
  side:  'up' | 'down';        // which series the marker belongs on
  kind:  'buy' | 'sell';
  price: number;                // fill price in 0..1
  label: string;                // short tag for the marker — 'main', 'opp',
                                // 'emergency', 'profit', 'recovery-buy',
                                // 'recovery-sell', 'resolution'
  mode?: 'paper' | 'real';
};

// ── Serializers ─────────────────────────────────────────────────────────────
export function toWireMarket(m: BtcMarket): WireMarket {
  return {
    slug: m.slug,
    condition_id: m.conditionId,
    end_ts: m.endTs,
    up_token: m.upToken,
    down_token: m.downToken,
    up_price: m.upPrice,
    down_price: m.downPrice,
  };
}

export function toWirePosition(p: Position): WirePosition {
  return {
    asset: p.asset || undefined,
    label: p.label,
    size: p.size,
    avg_price: p.avgPrice,
    cur_price: p.curPrice,
    pnl: positionPnl(p),
    pnl_pct: positionPnlPct(p),
    created_at: p.createdAt,
  };
}

export function toWireOpenOrder(o: OpenOrder): WireOpenOrder {
  return {
    order_id: o.orderId,
    label: o.label,
    side: o.side,
    price: o.price,
    original_size: o.originalSize,
    size_matched: o.sizeMatched,
    status: o.status,
    created_at: o.createdAt,
  };
}

export function mapToObj(m: Map<number, number>): { [price: string]: number } {
  const out: { [price: string]: number } = {};
  for (const [k, v] of m) out[String(k)] = v;
  return out;
}

export function mapToEntries(m: Map<number, number>): [number, number][] {
  return Array.from(m.entries());
}
