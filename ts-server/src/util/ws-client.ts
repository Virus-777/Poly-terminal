import { WebSocket } from 'ws';

export type WsOpts = {
  url: string;
  signal: AbortSignal;
  onOpen?: (ws: WebSocket) => void | Promise<void>;
  onMessage: (raw: string, ws: WebSocket) => void | Promise<void>;
  recvTimeoutMs?: number;
  appPing?: { intervalMs: number; payload: string };
  onConnected?: () => void;
  onDisconnected?: (reason: string) => void;
  pingIntervalMs?: number;
};

export async function runWithReconnect(opts: WsOpts): Promise<void> {
  let retryDelay = 3000;
  while (!opts.signal.aborted) {
    try {
      await runOnce(opts);
      retryDelay = 3000;
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      opts.onDisconnected?.(reason);
      if (opts.signal.aborted) return;
      await sleep(retryDelay, opts.signal);
      retryDelay = Math.min(retryDelay * 2, 60000);
    }
  }
}

async function runOnce(opts: WsOpts): Promise<void> {
  const ws = new WebSocket(opts.url, { handshakeTimeout: 10000 });

  let lastMessageAt = Date.now();
  let recvTimer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;

  const cleanup = () => {
    if (recvTimer) { clearInterval(recvTimer); recvTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    try { ws.terminate(); } catch { /* swallow */ }
  };

  const onAbort = () => cleanup();
  opts.signal.addEventListener('abort', onAbort, { once: true });

  try {
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });

    if (opts.onOpen) await opts.onOpen(ws);
    opts.onConnected?.();

    if (opts.appPing) {
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(opts.appPing!.payload);
      }, opts.appPing.intervalMs);
    }

    if (opts.recvTimeoutMs && opts.recvTimeoutMs > 0) {
      recvTimer = setInterval(() => {
        if (Date.now() - lastMessageAt > opts.recvTimeoutMs!) {
          ws.terminate();
        }
      }, 1000);
    }

    await new Promise<void>((res, rej) => {
      ws.on('message', (data) => {
        lastMessageAt = Date.now();
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        Promise.resolve(opts.onMessage(raw, ws)).catch(rej);
      });
      ws.on('close', () => rej(new Error('socket closed')));
      ws.on('error', rej);
    });
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
    cleanup();
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
