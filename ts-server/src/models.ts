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

export type PaperPosition = {
  side: 'up' | 'down';
  entryPrice: number;
  sizeShares: number;
  entryTs: number;
  trigger: 'strat_a' | 'strat_b';
};

// ── Computed helpers (mirror Python @property pnl / pnl_pct) ─────────────────
export function positionPnl(p: Position): number {
  return p.size * (p.curPrice - p.avgPrice);
}

export function positionPnlPct(p: Position): number {
  return p.avgPrice ? ((p.curPrice / p.avgPrice) - 1) * 100 : 0;
}

// ── Slug helpers ─────────────────────────────────────────────────────────────
export function windowTs(nowSec: number = Date.now() / 1000): number {
  return Math.floor(nowSec / 300) * 300;
}

export function btcSlug(ts?: number): string {
  return `btc-updown-5m-${ts ?? windowTs()}`;
}

// ── Formatting ───────────────────────────────────────────────────────────────
const USD = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function fmtUsd(v: number): string {
  return USD.format(v);
}
