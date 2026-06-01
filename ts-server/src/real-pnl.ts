import type { Pair } from './models.js';

/**
 * Realized PnL for a real-mode pair at close.
 *
 *   cost     = mainEntry·shares + (oppHeld ? oppEntry·shares : 0)
 *   proceeds = restingProceeds (sum of filled resting-SELL proceeds)
 *            + mainSettlement + oppSettlement (resolution payouts for legs
 *              still held at close, in dollars)
 *   pnl      = proceeds − cost
 *
 * No taker-fee model — real fees come out of the SDK balance directly.
 */
export function computeRealClosePnl(
  p: Pair,
  settlement: { mainSettlement: number; oppSettlement: number },
): number {
  const oppHeld = p.oppEntryPrice !== null;
  const cost =
    p.mainEntryPrice * p.sizeShares +
    (oppHeld ? (p.oppEntryPrice as number) * p.sizeShares : 0);
  const proceeds =
    (p.restingProceeds ?? 0) + settlement.mainSettlement + settlement.oppSettlement;
  return proceeds - cost;
}
