const usdFmt = new Intl.NumberFormat('en-US', {
  style:                 'currency',
  currency:              'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function fmtUSD(n: number): string {
  return usdFmt.format(n);
}

export function fmtPct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

export function fmtDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function fmtPrice3(p: number): string {
  return p.toFixed(3);
}

// Polymarket share price (0–1 dollars) rendered as cents: 0.523 → "52.3¢".
export function fmtCents(p: number): string {
  return `${(p * 100).toFixed(1)}¢`;
}

export interface SignedChange {
  text: string;
  sign: 'up' | 'down';
}

export function fmtChange(delta: number): SignedChange {
  const sign: 'up' | 'down' = delta < 0 ? 'down' : 'up';
  const symbol = delta < 0 ? '-' : '+';
  const value  = Math.abs(delta).toFixed(2);
  return { text: `${symbol}$${value}`, sign };
}
