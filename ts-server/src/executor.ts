import type { BotEngine } from './engine.js';
import type { Action } from './strategy.js';
import { STRAT_CFG } from './config.js';

/**
 * Execution layer abstraction. The strategy worker and engine never call
 * the SDK or do paper fills directly — they dispatch Actions through an
 * executor selected per call based on the open pair's mode (for exits)
 * or the global STRAT_CFG.paperMode (for entries).
 *
 * Both implementations (paper / real) are constructed once on engine.start()
 * and cached on the engine. selectExecutor is a pure routing function — no
 * allocations per call — because engine.flushOrderBook() invokes
 * onOrderBookFlush every 100ms.
 */
export interface IExecutor {
  /** Dispatch one strategy Action. May be async (real mode awaits SDK). */
  applyAction(a: Action): Promise<void>;

  /**
   * Called from engine.onMarketRotation AFTER common cleanup (target reset,
   * OB clear, marker push). Routes the resolution payout for any open pair
   * of this executor's mode.
   */
  onRotation(): Promise<void>;

  /**
   * Called from engine.flushOrderBook on every 100ms book flush. Paper uses
   * this for opp-fill polling; real is a no-op (fills tracked in worker).
   */
  onOrderBookFlush(): void;

  /**
   * Real mode only. Called by real-fill-tracker when the opp BUY leg fills.
   * Cancels the unhedged emergency-main order and posts the hedged trio
   * (emergency main, emergency opp, profit opp). No-op / absent in paper mode.
   */
  onOppFilled?(p: import('./models.js').Pair): Promise<void>;

  /**
   * Real mode only. Cancels any resting profit/emergency SELL limits for the
   * given pair and clears their order-ID fields. Used by the hold-final gate
   * and resolution cleanup. No-op / absent in paper mode.
   */
  cancelRestingSells?(p: import('./models.js').Pair): Promise<void>;

  /**
   * Real mode only. Cancels the resting opp BUY order (if still unfilled) and
   * clears its id. Called when an unhedged emergency-main fills so the opp BUY
   * does not later fill into an untracked, unhedged position.
   */
  cancelOppBuy?(p: import('./models.js').Pair): Promise<void>;
}

/**
 * Routing rules:
 *  - BuyPair → STRAT_CFG.paperMode (new pair follows global flag).
 *  - SellPair → engine.state.pair.mode (open pair always exits via the
 *    executor it was opened with, regardless of live toggle).
 *  - null action (rotation / book-flush idle hooks) → pair.mode when a pair
 *    is open, else STRAT_CFG.paperMode.
 *  - Real mode + engine.clob === null → fall through to paper for idle
 *    hooks so they don't crash. BuyPair gating happens one level up in
 *    workers/strategy.ts.
 */
export function selectExecutor(engine: BotEngine, a: Action | null): IExecutor {
  if (a && a.kind === 'SellPair' && engine.state.pair) {
    // C2: For real pairs, ALWAYS route to realExecutor — even when clob === null.
    // RealExecutor.applyAction checks clob === null and logs + returns safely.
    // Falling through to paperExecutor would apply paper-fill math to a real
    // position and silently corrupt pair state.
    return engine.state.pair.mode === 'real'
      ? engine.realExecutor
      : engine.paperExecutor;
  }
  if (a === null && engine.state.pair) {
    // C2: Same reasoning for null-action idle hooks (rotation / book-flush).
    // RealExecutor.onOrderBookFlush is a no-op; onRotation handles null clob.
    return engine.state.pair.mode === 'real'
      ? engine.realExecutor
      : engine.paperExecutor;
  }
  return !STRAT_CFG.paperMode && engine.clob !== null
    ? engine.realExecutor
    : engine.paperExecutor;
}
