import { BotEngine } from '../engine.js';
import { btcSlug } from '../models.js';
import { fetchMarket } from '../api.js';
import { toWireMarket } from '../wire.js';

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
    await sleep(30000, signal);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
