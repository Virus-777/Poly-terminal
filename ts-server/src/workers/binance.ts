import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { BINANCE_WS_URL, BTC_PRICE_SOURCE } from '../config.js';

export async function workerBinance(engine: BotEngine, signal: AbortSignal): Promise<void> {
  const feedsStrategy = BTC_PRICE_SOURCE === 'binance';
  engine.log('binance', feedsStrategy
    ? 'Connecting… (BTC_PRICE_SOURCE=binance — feeds strategy)'
    : 'Connecting… (BTC_PRICE_SOURCE=chainlink — connection only, not feeding strategy)');

  const timestamp = {
    last: Date.now(),
  }

  await runWithReconnect({
    url: BINANCE_WS_URL,
    signal,
    onConnected: () => { engine.setSpotConnected(true); engine.log('binance', 'Connected'); },
    onDisconnected: (reason) => {
      engine.setSpotConnected(false);
      engine.log('binance', `Disconnected – ${reason}`, 'warn');
    },
    recvTimeoutMs: 30000,
    onMessage: (raw) => {
      let msg: any;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.e !== 'trade') return;
      const price = Number(msg.p);

      // console.log(`binance price: ${price} - ${Date.now() - timestamp.last}ms`);
      timestamp.last = Date.now();

      // Only drive the strategy when configured as the price source. When
      // Chainlink is the source, Binance still connects so the UI shows the
      // dot, but its ticks are dropped here.
      if (feedsStrategy && Number.isFinite(price)) engine.onSpotTick(price);
    },
  });
}
