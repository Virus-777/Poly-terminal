import { BotEngine } from '../engine.js';
import { runWithReconnect } from '../util/ws-client.js';
import { BINANCE_WS_URL } from '../config.js';

export async function workerBinance(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.log('binance', 'Connecting…');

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

      if (Number.isFinite(price)) engine.onSpotTick(price);
    },
  });
}
