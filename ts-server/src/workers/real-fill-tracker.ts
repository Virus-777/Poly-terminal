import type { BotEngine } from '../engine.js';
import { WALLET_ADDR } from '../config.js';
import { fetchPositions as defaultFetchPositions } from '../api.js';
import type { Position } from '../models.js';
import { computeRealClosePnl } from '../real-pnl.js';

type Deps = {
  fetchPositions?: (addr: string) => Promise<Position[]>;
};

const POLL_MS = 500;

/**
 * Polls open orders + positions while a real pair is open. Updates
 * state.pair when legs fill or disappear. Idles when no real pair is open
 * (zero RPCs). Tracks the previous tick's open-order ID set to detect
 * disappearances.
 */
export async function workerRealFillTracker(
  engine: BotEngine,
  signal: AbortSignal,
  deps: Deps = {},
): Promise<void> {
  const fetchPositions = deps.fetchPositions ?? defaultFetchPositions;
  let prevOpenIDs: Set<string> = new Set();

  while (!signal.aborted) {
    await sleep(POLL_MS, signal);
    if (signal.aborted) return;
    const p = engine.state.pair;
    if (!p || p.mode !== 'real' || engine.clob === null) {
      prevOpenIDs = new Set();
      continue;
    }
    const market = engine.state.market;
    if (!market) continue;

    let openOrders: Array<{ id: string; asset_id: string; price: string | number; size_matched: string | number }> = [];
    try {
      const resp = await engine.clob.getOpenOrders({ market: market.conditionId });
      openOrders = (resp as any)?.data ?? (resp as any) ?? [];
    } catch (e) {
      // Soft-fail; try next tick.
      continue;
    }
    const currentIDs = new Set(openOrders.map((o) => String(o.id)));

    // For each tracked orderID that was present last tick but is gone now,
    // confirm via positions.
    let positions: Position[] = [];
    try { positions = await fetchPositions(WALLET_ADDR); }
    catch { positions = []; }

    // Race guard: if the pair was closed/rotated (e.g. by sellPair('resolution'))
    // while we awaited the RPCs above, this poll's `p` is stale. Bail so we don't
    // record PnL a second time against a pair the resolution path already closed.
    if (engine.state.pair !== p) { prevOpenIDs = new Set(); continue; }

    // Scope position counting to the current pair's market — match by token_id,
    // not by label. Otherwise, stranded positions from previous windows trigger
    // false "pair closed" detection.
    const mainToken = p.mainSide === 'up' ? market.upToken : market.downToken;
    const oppToken  = p.mainSide === 'up' ? market.downToken : market.upToken;
    const mainShares = positions.find((x) => x.asset === mainToken)?.size ?? 0;
    const oppShares  = positions.find((x) => x.asset === oppToken)?.size  ?? 0;

    const tracked: Array<['opp' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency', string | undefined]> = [
      ['opp',           p.oppOrderID],
      ['profitOpp',     p.profitOppOrderID],
      ['emergencyOpp',  p.emergencyOppOrderID],
      ['mainEmergency', p.mainEmergencyOrderID],
    ];

    for (const [intent, id] of tracked) {
      if (!id) continue;
      if (prevOpenIDs.has(id) && !currentIDs.has(id)) {
        // I2: a late opp fill after the pair is half-closed would create a
        // phantom hedge; skip opp reconciliation in that case.
        if (intent === 'opp' && p.mainExit !== null) continue;
        await handleLegFill(engine, intent, p, oppShares, mainShares);
      }
    }

    // Reconcile opp fill via position delta even if the orderID wasn't tracked.
    if (p.oppEntryPrice === null && p.mainExit === null && oppShares >= p.sizeShares - 0.5) {
      await handleLegFill(engine, 'opp', p, oppShares, mainShares);
    }

    prevOpenIDs = currentIDs;
  }
}

async function handleLegFill(
  engine: BotEngine,
  intent: 'opp' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency',
  p: NonNullable<BotEngine['state']['pair']>,
  oppShares: number,
  mainShares: number,
): Promise<void> {
  if (intent === 'opp' && p.oppEntryPrice === null) {
    p.oppEntryPrice = p.oppPostedLimit ?? 0;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'buy', p.oppEntryPrice, 'opp');
    engine.broadcastStrategyState();
    engine.log('strategy',
      `Real tracker: opp BUY filled ${oppSide.toUpperCase()} ` +
      `(orderID ${p.oppOrderID?.slice(-8) ?? '?'})`);
    // Upgrade unhedged → hedged.
    await engine.realExecutor.onOppFilled?.(p);
    return;
  }

  // A resting SELL filled → credit proceeds at its known limit price and mark
  // which leg sold (for the resolution settlement calc).
  if (intent === 'mainEmergency') {
    const price = p.mainEmergencyLimit ?? 0;
    p.restingProceeds = (p.restingProceeds ?? 0) + price * p.sizeShares;
    // Set mainExit so the I2 guard + resolution "main still held" logic agree.
    p.mainExit = { sellPrice: price, proceeds: price * p.sizeShares, oppSellLimit: p.emergencyOppLimit ?? 0, ts: Date.now() / 1000 };
    p.mainEmergencyOrderID = undefined;
    engine.broadcastTrade(p.mainSide, 'sell', price, 'emergency');
    engine.log('strategy', `Real tracker: emergency main filled @ ${price.toFixed(4)}`);
    // Unhedged emergency-main fill: the opp BUY (if still resting) must be
    // cancelled so it can't fill into an untracked, unhedged opp leg.
    if (p.oppEntryPrice === null && p.oppOrderID) {
      await engine.realExecutor.cancelOppBuy?.(p);
    }
  } else if (intent === 'emergencyOpp' || intent === 'profitOpp') {
    const price = intent === 'emergencyOpp' ? (p.emergencyOppLimit ?? 0) : (p.profitOppLimit ?? 0);
    p.restingProceeds = (p.restingProceeds ?? 0) + price * p.sizeShares;
    p.oppSold = true;
    if (intent === 'emergencyOpp') p.emergencyOppOrderID = undefined;
    else p.profitOppOrderID = undefined;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'sell', price, intent === 'emergencyOpp' ? 'opp-exit' : 'profit-opp');
    engine.log('strategy', `Real tracker: ${intent} filled @ ${price.toFixed(4)}`);
  }

  // Full close → finalize realized PnL (no settlement: nothing held).
  if (mainShares <= 0.5 && oppShares <= 0.5) {
    const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
    engine.state.realRealizedPnl += pnl;
    engine.state.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : engine.state.lastProfitExitTs;
    engine.recordPnlPoint();
    engine.state.pair = null;
    engine.broadcastStrategyState();
    engine.log('strategy',
      `Real tracker: pair closed via resting limits, pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
      `cum $${engine.state.realRealizedPnl.toFixed(2)}`);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
