import { BotEngine } from '../engine.js';
import { computeActions } from '../strategy.js';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_LATENCY_MS, STRAT_CFG,
} from '../config.js';

export async function workerStrategy(engine: BotEngine, signal: AbortSignal): Promise<void> {
  if (!STRAT_ENABLED) {
    engine.log('strategy', 'STRAT_ENABLED=0 — strategy disabled');
    engine.broadcastStrategyState();
    return;
  }
  engine.log(
    'strategy',
    `Paper mode, balance $${engine.state.paperBalance.toFixed(2)}, ` +
    `size $${STRAT_SIZE_USD.toFixed(2)}, latency ${STRAT_LATENCY_MS.toFixed(0)}ms, ` +
    `avg_gap=$${STRAT_CFG.avgGap.toFixed(1)} ` +
    `target_gap_a=$${STRAT_CFG.targetGapA.toFixed(1)} ` +
    `target_gap_b=$${STRAT_CFG.targetGapB.toFixed(1)} ` +
    `sustain=${STRAT_CFG.bSustainSeconds.toFixed(0)}s ` +
    `entry_band=[${STRAT_CFG.minEntryPrice.toFixed(2)},${STRAT_CFG.maxEntryPrice.toFixed(2)}] ` +
    `min_t=${STRAT_CFG.minTimeToClose.toFixed(0)}s ` +
    `dead_zone=$${STRAT_CFG.deadZone.toFixed(1)} ` +
    `hedge_offset=${STRAT_CFG.hedgeOffset}c ` +
    `delta_main=${STRAT_CFG.hedgeDeltaMain}c ` +
    `delta_opp=${STRAT_CFG.hedgeDeltaOpp}c ` +
    `emerg_main=${STRAT_CFG.hedgeEmergencyMain}c ` +
    `emerg_opp=${STRAT_CFG.hedgeEmergencyOpp}c ` +
    `opp_floor=${STRAT_CFG.hedgeOppFloor}c@${STRAT_CFG.hedgeOppFloorTrigger}c`,
  );
  engine.broadcastStrategyState();

  while (!signal.aborted) {
    await engine.tickSignal.wait();
    if (signal.aborted) return;
    if (engine.state.market === null) continue;
    const actions = computeActions(engine.state, STRAT_CFG, Date.now() / 1000);
    for (const a of actions) engine.applyPaperAction(a);
  }
}
