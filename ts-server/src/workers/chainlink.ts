import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { POLY_LIVE_WS, BTC_PRICE_SOURCE } from '../config.js';

export async function workerChainlink(engine: BotEngine, signal: AbortSignal): Promise<void> {
  const feedsStrategy = BTC_PRICE_SOURCE === 'chainlink';
  if (feedsStrategy) {
    engine.log('chainlink', 'BTC_PRICE_SOURCE=chainlink — Chainlink feed drives strategy');
  }
  const subscribePayload = JSON.stringify({
    action: 'subscribe',
    subscriptions: [{
      topic: 'crypto_prices_chainlink',
      type: '*',
      filters: '{"symbol":"btc/usd"}',
    }],
  });

  // const timestamp = {
  //   last: Date.now(),
  // }

  await runWithReconnect({
    url: POLY_LIVE_WS,
    signal,
    onOpen: (ws) => { ws.send(subscribePayload); },
    appPing: { intervalMs: 5000, payload: 'PING' },
    onDisconnected: (reason) => engine.log('chainlink', `live error: ${reason}`, 'warn'),
    onMessage: (raw) => {
      if (raw === 'PONG' || raw === 'PING') return;
      let msg: any;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.topic !== 'crypto_prices_chainlink') return;
      const payload = msg.payload ?? {};
      if (String(payload.symbol ?? '').toLowerCase() !== 'btc/usd') return;
      const val = payload.value;
      if (val) {
        const price = Number(val);
        if (!Number.isFinite(price)) return;
        engine.state.chainlinkPrice = price;
        engine.state.chainlinkTs = Date.now() / 1000;

        // console.log(`chainlink price: ${price} - ${Date.now() - timestamp.last}ms`);
        // timestamp.last = Date.now();

        engine.broadcast({
          type: 'chainlink',
          ts: engine.state.chainlinkTs,
          data: { price },
        });

        // Drive the strategy when Chainlink is the configured source.
        // Same call the Binance worker normally makes — updates btcPrice,
        // spotHistory, last10Prices, wakes the strategy worker, broadcasts
        // btc_tick. The chainlinkPrice/chainlinkTs above still update so the
        // secondary "resolution price" UI display stays in sync.
        if (feedsStrategy) engine.onSpotTick(price);
      }
    },
  });
}
