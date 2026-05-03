// Wire shapes for WebSocket events from the Python BotEngine.
// Keys are snake_case to match the server payload exactly.

export type ConnLevel = 'connecting' | 'open' | 'closed';

export interface WireMarket {
  slug:        string;
  end_ts:      number;     // unix seconds
  up_token:    string;
  down_token:  string;
  up_price:    number;
  down_price:  number;
}

export interface WirePosition {
  label:       string;     // "Up" | "Down" (matches Polymarket data API)
  size:        number;
  avg_price:   number;
  cur_price:   number;
  pnl:         number;
  pnl_pct:     number;
  created_at:  string;
}

export interface WireOpenOrder {
  order_id:       string;
  label:          string;     // "UP" | "DOWN" | "?"
  side:           string;     // "BUY" | "SELL"
  price:          number;
  original_size:  number;
  size_matched:   number;
  status:         string;
  created_at:     string;
}

export interface WireHolding {
  direction:    string;
  token:        string;
  entry_price:  number;
  shares:       number;
  ts:           string;
}

export interface WireAutoState {
  enabled:            boolean;
  size:               number;
  order_type:         'FOK' | 'GTC';
  busy:               boolean;
  signal_pending:     boolean;
  buy_count:          number;
  holding_up:         WireHolding | null;
  holding_down:       WireHolding | null;
  // Strategy v2 telemetry
  realized_pnl_today: number;
  daily_killed:       boolean;
  sigma_per_sec:      number;
  last_fair_up:       number;
  last_fair_dn:       number;
}

export interface WireEngineState {
  btc_price:           number;
  btc_prev:            number;
  target_price:        number;
  chainlink_price:     number;
  chainlink_ts:        number;
  spot_history:        [number, number][];
  pyth_connected:      boolean;
  poly_connected:      boolean;
  clob_authenticated:  boolean;
  market:              WireMarket | null;
  target_ts:           number;
  up_bids:             { [price: string]: number };  // dataclass asdict serializes dict keys as strings
  up_asks:             { [price: string]: number };
  down_bids:           { [price: string]: number };
  down_asks:           { [price: string]: number };
  balance:             number;
  portfolio_val:       number;
  positions:           WirePosition[];
  open_orders:         WireOpenOrder[];
  auto:                WireAutoState;
  // Strategy v2 paper-mode constants (set at server startup; never change at runtime)
  paper_mode:          boolean;
  paper_balance_init:  number;
}

export interface WireLogEntry {
  ts:      number;
  source:  string;
  level:   'info' | 'warn' | 'error' | 'debug';
  msg:     string;
}

export interface WireTradeEvent {
  action:    'buy' | 'sell';
  direction: 'UP' | 'DOWN';
  reason:    string;
  price:     number;
  size:      number;
  status:    'submitted' | 'confirmed' | 'failed';
  error:     string | null;
}

// Snapshot
export interface WireSnapshot {
  type: 'snapshot';
  ts:   number;
  data: { state: WireEngineState; logs: WireLogEntry[] };
}

// Incremental events
export type WireEvent =
  | WireSnapshot
  | { type: 'btc_tick';      ts: number; data: { price: number; prev: number } }
  | { type: 'chart_history'; ts: number; data: { points: [number, number][] } }
  | { type: 'target';        ts: number; data: { price: number } }
  | { type: 'connection';    ts: number; data: { pyth: boolean; poly: boolean; clob: boolean } }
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
  | { type: 'auto_state';  ts: number; data: WireAutoState }
  | { type: 'log';         ts: number; data: WireLogEntry }
  | { type: 'trade';       ts: number; data: WireTradeEvent }
  | { type: 'shutdown';    ts: number; data: Record<string, never> };

// REST request/response shapes
export interface AutoToggleResp extends WireAutoState {}
export interface AutoConfigReq  { size: number; order_type: 'FOK' | 'GTC' }
export interface ManualBuyReq   { direction: 'UP' | 'DOWN'; size_usd: number; order_type: 'FOK' | 'GTC' }
export interface ManualSellReq  { direction: 'UP' | 'DOWN'; shares: number;    order_type: 'FOK' | 'GTC' }
export interface ManualResp     { ok: boolean; error: string | null }
