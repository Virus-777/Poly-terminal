import { WebSocket } from 'ws';
import { BotEngine } from '../engine.js';
import { POLY_WS_URL } from '../config.js';
import { toWireMarket } from '../wire.js';

export async function workerPolyWs(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.log('poly', 'Waiting for market…');
  let currentUpToken = '';
  let retryDelay = 3000;

  while (!signal.aborted) {
    if (!engine.state.market) {
      await sleep(1000, signal);
      continue;
    }
    const market = engine.state.market;
    const upToken = market.upToken;
    const downToken = market.downToken;
    if (upToken === currentUpToken) {
      await sleep(1000, signal);
      continue;
    }
    currentUpToken = upToken;

    engine.state.upBids.clear();
    engine.state.upAsks.clear();
    engine.state.downBids.clear();
    engine.state.downAsks.clear();
    engine.log('poly', 'Subscribing…');

    try {
      await runOnce(engine, signal, [upToken, downToken], () => {
        // Continue running only while market token hasn't rotated again.
        return engine.state.market?.upToken === currentUpToken;
      });
      retryDelay = 3000;
    } catch (e) {
      engine.setPolyConnected(false);
      const msg = e instanceof Error ? e.message : String(e);
      engine.log('poly', `Error – ${msg} (retry in ${(retryDelay / 1000)}s)`, 'warn');
      await sleep(retryDelay, signal);
      retryDelay = Math.min(retryDelay * 2, 60000);
      currentUpToken = '';
    }
  }
}

async function runOnce(
  engine: BotEngine,
  signal: AbortSignal,
  tokens: string[],
  isStillCurrent: () => boolean,
): Promise<void> {
  const ws = new WebSocket(POLY_WS_URL, { handshakeTimeout: 10000 });
  const cleanup = () => { try { ws.terminate(); } catch { /* swallow */ } };
  signal.addEventListener('abort', cleanup, { once: true });

  try {
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    ws.send(JSON.stringify({
      assets_ids: tokens,
      type: 'market',
      initial_dump: true,
      level: 2,
      custom_feature_enabled: true,
    }));
    engine.setPolyConnected(true);
    engine.log('poly', 'Connected');

    let lastRecvAt = Date.now();
    const pinger = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastRecvAt > 12000) ws.send('PING');
    }, 4000);

    await new Promise<void>((res, rej) => {
      const upToken = tokens[0];
      const downToken = tokens[1];

      const tick = setInterval(() => {
        if (!isStillCurrent()) { clearInterval(tick); res(); }
      }, 500);
      ws.on('message', (data) => {
        lastRecvAt = Date.now();
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        if (raw === 'PONG') return;
        let events: any;
        try { events = JSON.parse(raw); } catch { return; }
        if (!Array.isArray(events)) events = [events];
        for (const ev of events) applyEvent(engine, ev, upToken, downToken);
      });
      ws.on('close', () => { clearInterval(tick); rej(new Error('socket closed')); });
      ws.on('error', (e) => { clearInterval(tick); rej(e); });
    });

    clearInterval(pinger);
  } finally {
    signal.removeEventListener('abort', cleanup);
    cleanup();
  }
}

function applyEvent(engine: BotEngine, ev: any, upToken: string, downToken: string): void {
  const asset = String(ev?.asset_id ?? '');
  const isUp   = asset === upToken;
  const isDown = asset === downToken;
  if (!isUp && !isDown) return;
  const etype = String(ev?.event_type ?? '');

  if (etype === 'book') {
    const bids = new Map<number, number>();
    const asks = new Map<number, number>();
    for (const b of (ev.bids ?? [])) {
      const p = Number(b.price), s = Number(b.size);
      if (s > 0) bids.set(p, s);
    }
    for (const a of (ev.asks ?? [])) {
      const p = Number(a.price), s = Number(a.size);
      if (s > 0) asks.set(p, s);
    }
    if (isUp) { engine.state.upBids = bids; engine.state.upAsks = asks; }
    else      { engine.state.downBids = bids; engine.state.downAsks = asks; }
    engine.markOrderBookDirty();

  } else if (etype === 'price_change') {
    console.log('price_change', ev)
    const price = Number(ev.price ?? 0);
    const size = Number(ev.size ?? 0);
    const side = String(ev.side ?? '');
    let book: Map<number, number>;
    if (isUp) {
      book = side === 'BUY' ? engine.state.upBids : engine.state.upAsks;
    } else {
      book = side === 'BUY' ? engine.state.downBids : engine.state.downAsks;
    }
    if (size === 0) book.delete(price);
    else book.set(price, size);
    engine.markOrderBookDirty();

  } else if (etype === 'last_trade_price') {
    const lp = Number(ev.price ?? 0);
    const m = engine.state.market;
    if (m && lp > 0) {
      if (isUp) {
        m.upPrice = lp;
        m.downPrice = Math.round((1 - lp) * 10000) / 10000;
      } else {
        m.downPrice = lp;
        m.upPrice = Math.round((1 - lp) * 10000) / 10000;
      }
      engine.broadcast({
        type: 'market',
        ts: Date.now() / 1000,
        data: toWireMarket(m),
      });
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
