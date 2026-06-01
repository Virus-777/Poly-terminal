import { BotEngine } from '../engine.js';
import { btcSlug } from '../models.js';
import { fetchMarket } from '../api.js';
import { toWireMarket } from '../wire.js';

const WINDOW_MS         = 300_000;   // 5-minute market window
const BOUNDARY_GRACE_MS = 250;       // wake this far past the boundary
const FAST_RETRY_MS     = 1_000;     // when Gamma briefly 404s the new slug
const STEADY_POLL_MS    = 30_000;    // mid-window refresh cap

export async function workerMarketLoop(engine: BotEngine, signal: AbortSignal): Promise<void> {
  let lastSlug = '';
  while (!signal.aborted) {
    const slug = btcSlug();
    const market = await fetchMarket(slug);
    if (market) {
      if (slug !== lastSlug) {
        engine.log('market', slug);
        lastSlug = slug;
        await engine.onMarketRotation(market);
      }
      engine.state.market = market;
      engine.broadcast({
        type: 'market',
        ts: Date.now() / 1000,
        data: toWireMarket(market),
      });
    } else {
      engine.log('market', `Not found: ${slug}`, 'warn');
    }

    // Wake at the next 5-min boundary (+grace) instead of a flat 30s sleep, so
    // window rotation is detected within <1s instead of up to 30s. Capped at
    // STEADY_POLL_MS for mid-window refresh, floored at FAST_RETRY_MS so we
    // never busy-loop. On a fetch miss (brand-new slug not on Gamma yet,
    // transient network), short-circuit to FAST_RETRY_MS.
    let sleepMs: number;
    if (!market) {
      sleepMs = FAST_RETRY_MS;
    } else {
      const nowMs = Date.now();
      const untilBoundary = (Math.floor(nowMs / WINDOW_MS) + 1) * WINDOW_MS - nowMs + BOUNDARY_GRACE_MS;
      sleepMs = Math.min(STEADY_POLL_MS, Math.max(FAST_RETRY_MS, untilBoundary));
    }
    await sleep(sleepMs, signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
