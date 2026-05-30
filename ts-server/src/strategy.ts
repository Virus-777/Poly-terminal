import type { BtcMarket, PaperPair } from './models.js';
import type { StratCfg } from './config.js';
export type { StratCfg };

// ── Action types (discriminated union) ───────────────────────────────────────
// Each entry signal creates a hedged pair (main leg + opposite leg). Exits
// close the pair atomically. `resolution` is dispatched from engine.onMarketRotation
// when the 5-min window closes; profit/emergency are dispatched from
// engine.checkPaperExits based on main-side best-bid thresholds.
export type Action =
  | { kind: 'BuyPair';  mainSide: 'up' | 'down'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellPair'; reason: 'profit' | 'emergency' | 'resolution' };

// State surface the pure strategy reads. EngineState extends/satisfies this.
export type EngineStateForStrategy = {
  btcPrice: number;
  targetPrice: number;
  last10Prices: number[];
  upAsks:   Map<number, number>;
  upBids:   Map<number, number>;
  downAsks: Map<number, number>;
  downBids: Map<number, number>;
  paperPair: PaperPair | null;
  btcAboveBandSince: number;
  btcBelowBandSince: number;
  market: BtcMarket | null;
  // Unix seconds of the most recent profit exit; 0 = none yet. Used by the
  // post-profit cooldown gate in computeActions to block new entries for
  // STRAT_CFG.profitCooldownSeconds after a winning sell.
  lastProfitExitTs: number;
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
 * Returns ONLY `BuyPair` actions (Strategy A and B entries).
 * Exits (`SellPair`) are dispatched from `engine.checkPaperExits` so they
 * react on order-book updates instead of waiting for the next BTC tick.
 */
// Virus Checked
export function computeActions(state: EngineStateForStrategy, cfg: StratCfg, now: number): Action[] {
  if (state.market === null) return [];
  if (state.paperPair !== null) return [];      // single-pair invariant
  // Post-profit cooldown — Strategy.md line 74. After a winning sell, block
  // new entries for cfg.profitCooldownSeconds. Prevents whipsaw re-entry.
  if (state.lastProfitExitTs > 0 && now - state.lastProfitExitTs < cfg.profitCooldownSeconds) return [];

  const actions: Action[] = [];
  const tRemaining = state.market.endTs - now;
  const tFromOpen  = now - (state.market.endTs - 300);
  const btc = state.btcPrice;
  const target = state.targetPrice;
  const inDeadZone = Math.abs(btc - target) < cfg.deadZone;

  const commonGates =
    !inDeadZone
    && tRemaining > cfg.minTimeToClose
    && tFromOpen >= cfg.minTimeFromOpen
    && target > 0.0;

  // Engine keeps up to 11 prices (newest unshifted at index 0); slice(1) drops
  // the current tick so avg10 reflects the prior 10 prices only.
  const last10Prices = state.last10Prices.slice(1);
  const avg10 = last10Prices.length === 10
    ? last10Prices.reduce((s, x) => s + x, 0) / 10
    : 0;

  let pairPending = false;

  // Min/max entry-price gate applies to the MAIN leg only. The opp leg's fill
  // (in engine.tryFillPendingOpp) is intentionally unfiltered — a cheap opp is
  // exactly the hedge we want.
  const inMainBand = (ask: number) => ask >= cfg.minEntryPrice && ask <= cfg.maxEntryPrice;

  // Strategy A (UP)
  if (!pairPending && commonGates && last10Prices.length === 10 && state.upAsks.size > 0) {
    const bestAsk = minKey(state.upAsks);
    if (btc > avg10 + cfg.avgGap
        && avg10 > target + cfg.targetGapA
        && inMainBand(bestAsk)) {
      // console.log(`Strategy A UP triggered: btc=${btc} avg10=${avg10} delta=${btc - avg10} target=${target} deltaT=${avg10 - target} bestAsk=${bestAsk}`);
      actions.push({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
      pairPending = true;
    }
  }

  // Strategy A (DOWN)
  if (!pairPending && commonGates && last10Prices.length === 10 && state.downAsks.size > 0) {
    const bestAsk = minKey(state.downAsks);
    if (btc < avg10 - cfg.avgGap
        && avg10 < target - cfg.targetGapA
        && inMainBand(bestAsk)) {
      // console.log(`Strategy A DOWN triggered: btc=${btc} avg10=${avg10} delta=${avg10 - btc} target=${target} deltaT=${target - avg10} bestAsk=${bestAsk}`);
      actions.push({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_a' });
      pairPending = true;
    }
  }

  // Strategy B (UP) — sustained breakout
  if (!pairPending && commonGates && state.upAsks.size > 0
      && state.btcAboveBandSince > 0
      && now - state.btcAboveBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.upAsks);
    if (inMainBand(bestAsk)) {
      actions.push({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_b' });
      pairPending = true;
    }
  }

  // Strategy B (DOWN) — sustained breakout
  if (!pairPending && commonGates && state.downAsks.size > 0
      && state.btcBelowBandSince > 0
      && now - state.btcBelowBandSince >= cfg.bSustainSeconds) {
    const bestAsk = minKey(state.downAsks);
    if (inMainBand(bestAsk)) {
      actions.push({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
      pairPending = true;
    }
  }

  return actions;
}
