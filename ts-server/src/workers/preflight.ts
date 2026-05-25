import { BotEngine } from '../engine.js';
import { preflight } from '../clob.js';

export async function workerPreflight(engine: BotEngine, signal: AbortSignal): Promise<void> {
  for (let i = 0; i < 60 && !signal.aborted; i++) {
    if (engine.clob) break;
    await sleep(1000, signal);
  }
  if (!engine.clob) {
    engine.log('preflight', 'CLOB never authenticated — skipping', 'warn');
    return;
  }
  try {
    const srvTime = await preflight();
    engine.log('preflight', `CLOB reachable ✓ (server_time=${srvTime.trim()})`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    engine.log('preflight', `CLOB unreachable: ${msg}`, 'error');
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
