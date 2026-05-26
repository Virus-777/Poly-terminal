import type { BtcMarket, PaperPosition } from './models.js';
import type { StratCfg } from './config.js';
export type { StratCfg };

// ── Action types (discriminated union — replaces Python's frozen dataclasses) ─
// 'reversal' is dispatched by engine.applyPaperAction (NOT by computeActions)
// when an entry signal fires on the opposite side of a held position — the
// model itself saying "the trend reversed against your current position".
// 'max_hold' is dispatched by engine.checkPaperExits when a position has been
// held longer than STRAT_MAX_HOLD_S — caps the flush-loser tail.
export type Action =
  | { kind: 'BuyUp';   trigger: 'strat_a' | 'strat_b' }
  | { kind: 'BuyDown'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellUp';   reason: 'take_profit' | 'flush_loser' | 'resolution' | 'reversal' | 'max_hold' }
  | { kind: 'SellDown'; reason: 'take_profit' | 'flush_loser' | 'resolution' | 'reversal' | 'max_hold' };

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

/**
 * Pure function: read state, return entry-action list. No I/O, no mutation.
 *
 * Returns ONLY `BuyUp` / `BuyDown` actions (Strategy A and B entries).
 * Exits (`SellUp` / `SellDown` for take-profit and flush-loser) are dispatched
 * from `engine.flushOrderBook` so they react on order-book updates instead of
 * waiting for the next BTC tick.
 */
// Virus Checked
export function computeActions(state: EngineStateForStrategy, cfg: StratCfg, now: number): Action[] {
  if (state.market === null) return [];

  const actions: Action[] = [];
  const tRemaining = state.market.endTs - now;
  const tFromOpen  = now - (state.market.endTs - 300);   // window length is 300s
  const btc = state.btcPrice;
  const target = state.targetPrice;
  const inDeadZone = Math.abs(btc - target) < cfg.deadZone;

  let upPending = state.paperUp !== null;
  let downPending = state.paperDown !== null;

  const commonGates =
    !inDeadZone
    && tRemaining > cfg.minTimeToClose
    && tFromOpen >= cfg.minTimeFromOpen
    && target > 0.0;

  const last10Prices = state.last10Prices.slice(1);
  const avg10 = last10Prices.length === 10
    ? last10Prices.reduce((s, x) => s + x, 0) / 10
    : 0;

  // console.log(`computeActions: btc=${btc} avg10=${avg10} delta=${btc - avg10}`);

  // Strategy A (UP)
  if (!upPending && commonGates && last10Prices.length === 10 && state.upAsks.size > 0) {
    const bestAsk = minKey(state.upAsks);
    if (btc > avg10 + cfg.avgGap        // BTC price is above 10-period average by avgGap (e.g. $20)
        && avg10 > target + cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      console.log(`Strategy A UP triggered: btc=${btc} avg10=${avg10} delta=${btc - avg10} target=${target} deltaT=${avg10 - target} bestAsk=${bestAsk}`);
      actions.push({ kind: 'BuyUp', trigger: 'strat_a' });
      upPending = true;
    }
  }

  // Strategy A (DOWN)
  if (!downPending && commonGates && last10Prices.length === 10 && state.downAsks.size > 0) {
    const bestAsk = minKey(state.downAsks);
    if (btc < avg10 - cfg.avgGap
        && avg10 < target - cfg.targetGapA
        && bestAsk <= cfg.maxEntryPrice) {
      console.log(`Strategy A DOWN triggered: btc=${btc} avg10=${avg10} delta=${avg10 - btc} target=${target} deltaT=${target - avg10} bestAsk=${bestAsk}`);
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

  // Exits live in engine.checkPaperExits — see flushOrderBook.

  return actions;
}
