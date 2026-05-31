import type { BotEngine } from '../engine.js';
import { WALLET_ADDR } from '../config.js';
import { fetchPositions as defaultFetchPositions } from '../api.js';
import type { Position } from '../models.js';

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

    // Scope position counting to the current pair's market — match by token_id,
    // not by label. Otherwise, stranded positions from previous windows trigger
    // false "pair closed" detection.
    const mainToken = p.mainSide === 'up' ? market.upToken : market.downToken;
    const oppToken  = p.mainSide === 'up' ? market.downToken : market.upToken;
    const mainShares = positions.find((x) => x.asset === mainToken)?.size ?? 0;
    const oppShares  = positions.find((x) => x.asset === oppToken)?.size  ?? 0;

    const tracked: Array<['opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency', string | undefined]> = [
      ['opp',           p.oppOrderID],
      ['profitMain',    p.profitMainOrderID],
      ['profitOpp',     p.profitOppOrderID],
      ['emergencyOpp',  p.emergencyOppOrderID],
      ['mainEmergency', p.mainEmergencyOrderID],
    ];

    for (const [intent, id] of tracked) {
      if (!id) continue;
      if (prevOpenIDs.has(id) && !currentIDs.has(id)) {
        // I2: Skip opp reconciliation if pair is half-closed (emergency main
        // already sold). A late-filling opp BUY after emergency would create a
        // phantom hedge with no planned unwind.
        if (intent === 'opp' && p.mainExit !== null) continue;
        handleLegFill(engine, intent, p, oppShares, mainShares);
      }
    }

    // Reconcile opp fill via position delta even if orderID wasn't tracked.
    // I2: Same guard — skip if pair is already half-closed.
    if (p.oppEntryPrice === null && p.mainExit === null && oppShares >= p.sizeShares - 0.5) {
      handleLegFill(engine, 'opp', p, oppShares, mainShares);
    }

    prevOpenIDs = currentIDs;
  }
}

function handleLegFill(
  engine: BotEngine,
  intent: 'opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp' | 'mainEmergency',
  p: NonNullable<BotEngine['state']['pair']>,
  oppShares: number,
  mainShares: number,
): void {
  if (intent === 'opp' && p.oppEntryPrice === null) {
    // C1: Use the posted limit price as a proxy fill price (stored on pair at
    // BuyPair time). Falls back to 0 only if somehow not set.
    p.oppEntryPrice = p.oppPostedLimit ?? 0;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    engine.broadcastTrade(oppSide, 'buy', p.oppEntryPrice, 'opp');
    engine.broadcastStrategyState();
    engine.log('strategy',
      `Real tracker: opp BUY filled ${oppSide.toUpperCase()} ` +
      `(orderID ${p.oppOrderID?.slice(-8) ?? '?'})`);
  }
  if (intent === 'profitMain' || intent === 'profitOpp' || intent === 'emergencyOpp' || intent === 'mainEmergency') {
    // Detect pair close when main shares + opp shares = 0
    if (mainShares <= 0.5 && oppShares <= 0.5) {
      engine.state.pair = null;
      engine.broadcastStrategyState();
      engine.log('strategy', `Real tracker: pair closed (${intent} filled)`);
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
