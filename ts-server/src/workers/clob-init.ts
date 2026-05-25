import { BotEngine } from '../engine.js';
import { PRIVATE_KEY } from '../config.js';
import { authenticateClob, isTransient } from '../clob.js';

export async function workerClobInit(engine: BotEngine, signal: AbortSignal): Promise<void> {
  if (!PRIVATE_KEY) {
    engine.log('clob', 'No PRIVATE_KEY in .env → read-only', 'warn');
    return;
  }
  let delay = 3000;
  let attempt = 0;
  while (!signal.aborted) {
    attempt += 1;
    try {
      const { client } = await authenticateClob();
      engine.clob = client;
      engine.setClobAuthenticated(true);
      engine.log('clob', 'Authenticated ✓');
      return;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!isTransient(e)) {
        engine.log('clob', `Auth failed – ${msg}`, 'error');
        return;
      }
      engine.log('clob', `Auth attempt ${attempt} failed (${msg}); retrying in ${delay/1000}s`, 'warn');
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 60000);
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
