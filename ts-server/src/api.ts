import { GAMMA_HOST, DATA_HOST } from './config.js';
import type { BtcMarket, Position } from './models.js';

/**
 * Fetch a market by slug from Polymarket Gamma API.
 *
 * Gamma quirk: `clobTokenIds` and `outcomePrices` come back as JSON-encoded
 * strings inside the JSON response. Parse them with JSON.parse if string.
 */
export async function fetchMarket(slug: string): Promise<BtcMarket | null> {
  try {
    const resp = await fetch(`${GAMMA_HOST}/markets/slug/${slug}`, {
      signal: AbortSignal.timeout(6000),
    });
    if (resp.status !== 200) return null;
    const m: any = await resp.json();

    const idsRaw    = m.clobTokenIds  ?? '[]';
    const pricesRaw = m.outcomePrices ?? '["0.5","0.5"]';
    const ids: any[]    = typeof idsRaw    === 'string' ? JSON.parse(idsRaw)    : idsRaw;
    const prices: any[] = typeof pricesRaw === 'string' ? JSON.parse(pricesRaw) : pricesRaw;
    if (ids.length < 2) return null;

    const endTs = Date.parse(m.endDate) / 1000;
    return {
      slug,
      conditionId: m.conditionId,
      upToken:   String(ids[0]),
      downToken: String(ids[1]),
      endTs,
      upPrice:   Number(prices[0]),
      downPrice: Number(prices[1]),
    };
  } catch {
    return null;
  }
}

/**
 * Fetch a user's open positions from Polymarket Data API.
 *
 * Filters to slugs containing 'btc-updown-5m' and size > 0. Computes
 * curPrice from currentValue/size. Formats createdAt as 'MM-DD HH:MM'.
 */
export async function fetchPositions(address: string): Promise<Position[]> {
  if (!address) return [];
  try {
    const url = new URL(`${DATA_HOST}/positions`);
    url.searchParams.set('user', address);
    const resp = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (resp.status !== 200) return [];
    const raw = (await resp.json()) as any[];

    const out: Position[] = [];
    for (const p of raw) {
      if (!String(p.slug ?? '').includes('btc-updown-5m')) continue;
      const size = Number(p.size ?? 0);
      if (size <= 0) continue;
      const avg = Number(p.avgPrice ?? 0);
      const curVal = Number(p.currentValue ?? 0);
      const curPrice = size > 0 ? curVal / size : avg;

      const rawTs = p.startDate ?? p.createdAt ?? p.startTime ?? '';
      let createdAt = '';
      if (rawTs) {
        const ms = typeof rawTs === 'number' || /^\d+$/.test(String(rawTs))
          ? Number(rawTs)
          : Date.parse(String(rawTs).replace('Z', '+00:00'));
        if (Number.isFinite(ms) && ms > 0) {
          createdAt = formatMMDDHHMM(new Date(ms));
        } else {
          createdAt = String(rawTs).slice(0, 16);
        }
      }
      out.push({
        asset:     String(p.asset ?? ''),
        label:     String(p.outcome ?? '?'),
        size, avgPrice: avg, curPrice, createdAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** "MM-DD HH:MM" in UTC, matching Python's strftime output. */
export function formatMMDDHHMM(d: Date): string {
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const HH = String(d.getUTCHours()).padStart(2, '0');
  const MM = String(d.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${HH}:${MM}`;
}
