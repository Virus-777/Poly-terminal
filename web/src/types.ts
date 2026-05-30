// Wire shapes for WebSocket events from the Python BotEngine.
// Keys are snake_case to match the server payload exactly.

export type ConnLevel = 'connecting' | 'open' | 'closed';

export interface WireMarket {
  slug:        string;
  end_ts:      number;
  up_token:    string;
  down_token:  string;
  up_price:    number;
  down_price:  number;
}

export interface WirePosition {
  label:       string;
  size:        number;
  avg_price:   number;
  cur_price:   number;
  pnl:         number;
  pnl_pct:     number;
  created_at:  string;
}

export interface WireOpenOrder {
  order_id:       string;
  label:          string;
  side:           string;
  price:          number;
  original_size:  number;
  size_matched:   number;
  status:         string;
  created_at:     string;
}

export interface WireEngineState {
  btc_price:           number;
  btc_prev:            number;
  target_price:        number;
  chainlink_price:     number;
  chainlink_ts:        number;
  spot_history:        [number, number][];
  spot_connected:      boolean;
  poly_connected:      boolean;
  clob_authenticated:  boolean;
  market:              WireMarket | null;
  target_ts:           number;
  up_bids:             { [price: string]: number };
  up_asks:             { [price: string]: number };
  down_bids:           { [price: string]: number };
  down_asks:           { [price: string]: number };
  balance:             number;
  portfolio_val:       number;
  positions:           WirePosition[];
  open_orders:         WireOpenOrder[];
}

export interface WireStrategy {
  enabled:            boolean;
  size_usd:           number;
  latency_ms:         number;
  mode:               'paper' | 'real';
  paper_mode:         boolean;
  paper_balance:      number;
  paper_realized_pnl: number;
  real_balance:       number;
  real_realized_pnl:  number;
  pair: {
    main_side: 'up' | 'down';
    main_entry_price: number;
    opp_entry_price: number | null;
    size_shares: number;
    entry_ts: number;
    trigger: 'strat_a' | 'strat_b';
    main_exit: {
      sell_price:     number;
      proceeds:       number;
      opp_sell_limit: number;
      ts:             number;
    } | null;
    mode: 'paper' | 'real';
    main_order_id?: string;
    opp_order_id?: string;
    profit_main_order_id?: string;
    profit_opp_order_id?: string;
    emergency_opp_order_id?: string;
    opp_posted_limit?: number;
  } | null;
}

export interface WireLogEntry {
  ts:      number;
  source:  string;
  level:   'info' | 'warn' | 'error' | 'debug';
  msg:     string;
}

export interface WireTrade {
  side:  'up' | 'down';
  kind:  'buy' | 'sell';
  price: number;
  label: string;
  mode?: 'paper' | 'real';
}

export interface WireStratFieldMeta {
  label:       string;
  section:     string;
  unit:        string;
  kind:        'bool' | 'number';
  description: string;
}
export type WireStratCfg  = Record<string, number | boolean>;
export type WireStratMeta = Record<string, WireStratFieldMeta>;

export interface WireSnapshot {
  type: 'snapshot';
  ts:   number;
  data: {
    state:            WireEngineState;
    logs:             WireLogEntry[];
    strategy?:        WireStrategy;
    strat_cfg?:       WireStratCfg;
    strat_meta?:      WireStratMeta;
    // Server-side rolling histories — let refreshed clients restore charts
    // without waiting for live events.
    market_history?:   [number, number, number][];
    market_rotations?: number[];
    pnl_history?:      [number, number][];
    trade_events?:     Array<{ ts: number } & WireTrade>;
  };
}

export type WireEvent =
  | WireSnapshot
  | { type: 'btc_tick';      ts: number; data: { price: number; prev: number } }
  | { type: 'target';        ts: number; data: { price: number } }
  | { type: 'connection';    ts: number; data: { spot: boolean; poly: boolean; clob: boolean } }
  | { type: 'market';        ts: number; data: WireMarket }
  | { type: 'orderbook';     ts: number; data: {
      up_bids:   [number, number][];
      up_asks:   [number, number][];
      down_bids: [number, number][];
      down_asks: [number, number][];
      up_buy:    number;
      up_sell:   number;
      down_buy:  number;
      down_sell: number;
    } }
  | { type: 'chainlink';   ts: number; data: { price: number } }
  | { type: 'balance';     ts: number; data: { balance: number; portfolio_val: number } }
  | { type: 'positions';   ts: number; data: { positions: WirePosition[] } }
  | { type: 'orders';      ts: number; data: { orders: WireOpenOrder[] } }
  | { type: 'log';         ts: number; data: WireLogEntry }
  | { type: 'strategy';    ts: number; data: WireStrategy }
  | { type: 'trade';       ts: number; data: WireTrade }
  | { type: 'strat_cfg';   ts: number; data: { cfg: WireStratCfg; changed: string[] } }
  | { type: 'shutdown';    ts: number; data: Record<string, never> };
