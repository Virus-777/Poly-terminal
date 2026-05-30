import { BotEngine } from '../engine.js';
import { computeActions } from '../strategy.js';
import { STRAT_CFG } from '../config.js';

export async function workerStrategy(engine: BotEngine, signal: AbortSignal): Promise<void> {
  engine.log(
    'strategy',
    `${STRAT_CFG.paperMode ? 'PAPER' : 'REAL'} mode — paperBalance $${engine.state.paperBalance.toFixed(2)}, ` +
    `realBalance $${(engine.state.balance < 0 ? 0 : engine.state.balance).toFixed(2)}, ` +
    `enabled=${STRAT_CFG.enabled ? 1 : 0} ` +
    `size $${STRAT_CFG.sizeUsd.toFixed(2)}, latency ${STRAT_CFG.latencyMs.toFixed(0)}ms, ` +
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
    `opp_floor=${STRAT_CFG.hedgeOppFloor}c@${STRAT_CFG.hedgeOppFloorTrigger}c ` +
    `emerg_reversal_buf=$${STRAT_CFG.emergencyReversalBuffer.toFixed(0)} ` +
    `hold_final=${STRAT_CFG.holdFinalSeconds.toFixed(0)}s`,
  );
  engine.broadcastStrategyState();

  // Check enabled per-tick so it can be toggled live from the dashboard.
  let warnedNoClob = false;
  while (!signal.aborted) {
    await engine.tickSignal.wait();
    if (signal.aborted) return;
    if (!STRAT_CFG.enabled) continue;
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
