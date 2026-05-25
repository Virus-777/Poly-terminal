import type { BtcMarket, PaperPosition } from './models.js';
import type { StratCfg } from './config.js';
export type { StratCfg };

// ── Action types (discriminated union — replaces Python's frozen dataclasses) ─
export type Action =
  | { kind: 'BuyUp';   trigger: 'strat_a' | 'strat_b' }
  | { kind: 'BuyDown'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellUp';   reason: 'take_profit' | 'flush_loser' | 'resolution' }
  | { kind: 'SellDown'; reason: 'take_profit' | 'flush_loser' | 'resolution' };

// State surface the pure strategy reads. EngineState extends/satisfies this.
export type EngineStateForStrategy = {
  btcPrice: number;
  targetPrice: number;
  last10Prices: number[];
  upAsks:   Map<number, number>;
  upBids:   Map<number, number>;
  downAsks: Map<number, number>;
  downBids: Map<number, number>;
  paperUp:   PaperPosition | null;
  paperDown: PaperPosition | null;
  btcAboveBandSince: number;
  btcBelowBandSince: number;
  market: BtcMarket | null;
};

function minKey(m: Map<number, number>): number {
  let r = Infinity;
  for (const k of m.keys()) if (k < r) r = k;
  return r;
}

function maxKey(m: Map<number, number>): number {
  let r = -Infinity;
  for (const k of m.keys()) if (k > r) r = k;
  return r;
}

/** Pure function: read state, return action list. No I/O, no mutation. */
export function computeActions(state: EngineStateForStrategy, cfg: StratCfg, now: number): Action[] {
  if (state.market === null) return [];

  const actions: Action[] = [];
  const tRemaining = state.market.endTs - now;
  const btc = state.btcPrice;
  const target = state.targetPrice;
  const inDeadZone = Math.abs(btc - target) < cfg.deadZone;

  let upPending = state.paperUp !== null;
  let downPending = state.paperDown !== null;

  const commonGates =
    !inDeadZone
    && tRemaining > cfg.minTimeToClose
    && target > 0.0;

  // Strategy A (UP)
  if (!upPending && commonGates && state.last10Prices.length === 10 && state.upAsks.size > 0) {
    const avg = state.last10Prices.reduce((s, x) => s + x, 0) / state.last10Prices.length;
    const bestAsk = minKey(state.upAsks);
    if (btc > avg + cfg.avgGap
        && avg > target + cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyUp', trigger: 'strat_a' });
      upPending = true;
    }
  }

  // Strategy A (DOWN)
  if (!downPending && commonGates && state.last10Prices.length === 10 && state.downAsks.size > 0) {
    const avg = state.last10Prices.reduce((s, x) => s + x, 0) / state.last10Prices.length;
    const bestAsk = minKey(state.downAsks);
    if (btc < avg - cfg.avgGap
        && avg < target - cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyDown', trigger: 'strat_a' });
      downPending = true;
    }
  }

  // Strategy B (UP) — sustained breakout
  if (!upPending && commonGates && state.upAsks.size > 0
      && state.btcAboveBandSince > 0
      && now - state.btcAboveBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.upAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyUp', trigger: 'strat_b' });
      upPending = true;
    }
  }

  // Strategy B (DOWN) — sustained breakout
  if (!downPending && commonGates && state.downAsks.size > 0
      && state.btcBelowBandSince > 0
      && now - state.btcBelowBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.downAsks);
    if (bestAsk <= cfg.maxEntryPrice) {
      actions.push({ kind: 'BuyDown', trigger: 'strat_b' });
      downPending = true;
    }
  }

  // Exit: take profit (UP)
  if (state.paperUp !== null && state.upBids.size > 0) {
    const bestBid = maxKey(state.upBids);
    if (bestBid >= state.paperUp.entryPrice + cfg.takeProfit) {
      actions.push({ kind: 'SellUp', reason: 'take_profit' });
    }
  }

  // Exit: take profit (DOWN)
  if (state.paperDown !== null && state.downBids.size > 0) {
    const bestBid = maxKey(state.downBids);
    if (bestBid >= state.paperDown.entryPrice + cfg.takeProfit) {
      actions.push({ kind: 'SellDown', reason: 'take_profit' });
    }
  }

  // Exit: flush losers UP
  if (state.paperUp !== null && state.upBids.size > 0 && tRemaining <= cfg.flushWindowS) {
    const bestBid = maxKey(state.upBids);
    if (bestBid < state.paperUp.entryPrice) {
      actions.push({ kind: 'SellUp', reason: 'flush_loser' });
    }
  }

  // Exit: flush losers DOWN
  if (state.paperDown !== null && state.downBids.size > 0 && tRemaining <= cfg.flushWindowS) {
    const bestBid = maxKey(state.downBids);
    if (bestBid < state.paperDown.entryPrice) {
      actions.push({ kind: 'SellDown', reason: 'flush_loser' });
    }
  }

  return actions;
}
