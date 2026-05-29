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

export type PaperPair = {
  mainSide: 'up' | 'down';
  mainEntryPrice: number;
  oppEntryPrice: number | null;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
  // Half-closed state after an emergency exit on main: main is sold (cash
  // credited via mainExit.proceeds). Two sub-cases:
  //  1) opp was already bought at entry (oppEntryPrice ≠ null when emergency
  //     fired). oppBuyLimit = null. The opp leg unwinds as a resting limit
  //     sell at oppSellLimit (default 0.57).
  //  2) recovery — opp was NEVER bought (oppEntryPrice = null when emergency
  //     fired). oppBuyLimit is set (default 0.47), and tryFillPendingOpp polls
  //     for it. Once that fills, oppSellLimit (default 0.52) kicks in and the
  //     opp is sold for a small offset against the main loss.
  mainExit: {
    sellPrice:    number;
    proceeds:     number;
    oppBuyLimit:  number | null;
    oppSellLimit: number;
    ts:           number;
  } | null;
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
