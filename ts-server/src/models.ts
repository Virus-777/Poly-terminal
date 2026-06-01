// ── Wire-side data types (snake_case keys serialized by wire.ts) ──────────────
// Internal types kept here use camelCase; conversion to snake_case happens in
// wire.ts at broadcast time.

export type BtcMarket = {
  slug: string;
  conditionId: string;
  upToken: string;
  downToken: string;
  endTs: number;
  upPrice: number;
  downPrice: number;
};

export type Position = {
  asset: string;       // token_id (conditional token contract address)
  label: string;
  size: number;
  avgPrice: number;
  curPrice: number;
  createdAt: string;
};

export type OpenOrder = {
  orderId: string;
  label: string;
  side: string;
  price: number;
  originalSize: number;
  sizeMatched: number;
  status: string;
  createdAt: string;
};

export type Pair = {
  mainSide: 'up' | 'down';
  mainEntryPrice: number;
  oppEntryPrice: number | null;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
  // Half-closed state after an emergency exit on main: main is sold (cash
  // credited via mainExit.proceeds) and the opp leg is now unwinding as a
  // resting limit sell at mainExit.oppSellLimit. Only set when opp was held
  // at emergency time (oppEntryPrice ≠ null); unhedged pairs close fully at
  // emergency and never enter this state.
  mainExit: {
    sellPrice:    number;
    proceeds:     number;
    oppSellLimit: number;
    ts:           number;
  } | null;
  // Frozen at BuyPair time. Determines which executor handles exits even
  // after the live STRAT_CFG.paperMode toggle has flipped.
  mode: 'paper' | 'real';
  // Real-mode SDK tracking. Populated by RealExecutor / real-fill-tracker.
  // All undefined in paper mode.
  mainOrderID?: string;
  oppOrderID?: string;
  profitMainOrderID?: string;
  profitOppOrderID?: string;
  emergencyOppOrderID?: string;
  mainEmergencyOrderID?: string;
  // The limit price posted for the opp BUY order. Set once at BuyPair time so
  // the fill-tracker can use it as a proxy fill price instead of the 0 sentinel.
  oppPostedLimit?: number;
  // Set to true after the first "already posted" skip-log fires, to prevent
  // repeated spam when checkExits keeps firing while waiting for the tracker.
  profitExitLoggedSkip?: boolean;
  // ── Resting-limit hedge model (real mode) ──────────────────────────────────
  // Known limit prices for the resting SELL orders, so the fill-tracker can
  // attribute proceeds at the price we posted when it observes a fill.
  mainEmergencyLimit?: number;   // price of the resting emergency-main SELL
  emergencyOppLimit?: number;    // price of the resting emergency-opp SELL
  profitOppLimit?: number;       // price of the resting profit-opp SELL
  // True once an opp-sell leg (emergency opp or profit opp) has filled, so the
  // resolution path stops crediting a settlement payout for an opp leg we no
  // longer hold.
  oppSold?: boolean;
  // Running sum of proceeds from resting SELLs that have filled this pair's
  // lifetime. Used to finalize realized PnL on full close. Always real mode.
  restingProceeds?: number;
  // Idempotency: set once onOppFilled has upgraded the pair to hedged.
  hedgedUpgraded?: boolean;
  // Idempotency: set once the hold-final resting-sell cancellation has run.
  holdFinalCancelled?: boolean;
};


// ── Computed helpers (mirror Python @property pnl / pnl_pct) ─────────────────
export const positionPnl = (p: Position): number => p.size * (p.curPrice - p.avgPrice);
export const positionPnlPct = (p: Position): number => p.avgPrice ? ((p.curPrice / p.avgPrice) - 1) * 100 : 0;

// ── Slug helpers ─────────────────────────────────────────────────────────────
export const windowTs = (nowSec: number = Date.now() / 1000): number => Math.floor(nowSec / 300) * 300;
export const btcSlug = (ts?: number): string => `btc-updown-5m-${ts ?? windowTs()}`;

// ── Formatting ───────────────────────────────────────────────────────────────
const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export const fmtUsd = (v: number): string => USD.format(v);
