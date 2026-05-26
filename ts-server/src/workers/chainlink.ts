import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { POLY_LIVE_WS } from '../config.js';

export async function workerChainlink(engine: BotEngine, signal: AbortSignal): Promise<void> {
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
      }
    },
  });
}
