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

    // Race guard: if the pair was closed/rotated (e.g. by sellPair('resolution'))
    // while we awaited the RPCs above, this poll's `p` is stale. Bail so we don't
    // record PnL a second time against a pair the resolution path already closed.
    if (engine.state.pair !== p) { prevOpenIDs = new Set(); continue; }

    // Scope position counting to the current pair's market — match by token_id,
    // not by label. Otherwise, stranded positions from previous windows trigger
    // false "pair closed" detection.
    const oppToken  = p.mainSide === 'up' ? market.downToken : market.upToken;
    const oppShares  = positions.find((x) => x.asset === oppToken)?.size  ?? 0;

    // The only resting order the tracker observes is the opp BUY. When it fills
    // the pair becomes hedged (→ checkExits holds it to resolution). Main stop /
    // settlement close the pair directly in the executor, not here.
    if (p.oppEntryPrice === null && p.mainExit === null) {
      const oppFilledByID = p.oppOrderID && prevOpenIDs.has(p.oppOrderID) && !currentIDs.has(p.oppOrderID);
      const oppFilledByDelta = oppShares >= p.sizeShares - 0.5;
      if (oppFilledByID || oppFilledByDelta) {
        p.oppEntryPrice = p.oppPostedLimit ?? 0;
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        engine.broadcastTrade(oppSide, 'buy', p.oppEntryPrice, 'opp');
        engine.broadcastStrategyState();
        engine.log('strategy',
          `Real tracker: opp BUY filled ${oppSide.toUpperCase()} — hedged, holding to resolution ` +
          `(orderID ${p.oppOrderID?.slice(-8) ?? '?'})`);
      }
    }

    prevOpenIDs = currentIDs;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    if (signal.aborted) return res();
    const t = setTimeout(res, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
  });
}
