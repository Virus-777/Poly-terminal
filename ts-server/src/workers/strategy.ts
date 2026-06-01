import { BotEngine } from '../engine.js';
import { computeActions } from '../strategy.js';
import { STRAT_CFG } from '../config.js';

export async function workerStrategy(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.broadcastStrategyState();

  // Check enabled per-tick so it can be toggled live from the dashboard.
  let warnedNoClob = false;
  while (!signal.aborted) {
    await engine.tickSignal.wait();
    if (signal.aborted) return;
    if (engine.state.market === null) continue;
    if (!STRAT_CFG.paperMode && engine.clob === null) {
      if (!warnedNoClob) {
        engine.log('strategy',
          'Real mode requested but CLOB client not authenticated — ' +
          'blocking trades until clob is available.', 'warn');
        warnedNoClob = true;
      }
      continue;
    }
    if (STRAT_CFG.paperMode || engine.clob !== null) warnedNoClob = false;
    const actions = computeActions(engine.state, STRAT_CFG, Date.now() / 1000);
    for (const a of actions) await engine.applyAction(a);
  }
}
