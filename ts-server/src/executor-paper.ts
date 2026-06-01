import type { BotEngine } from './engine.js';
import type { Action } from './strategy.js';
import type { IExecutor } from './executor.js';
import { STRAT_CFG } from './config.js';

export class PaperExecutor implements IExecutor {
  constructor(private readonly engine: BotEngine) {}

  async applyAction(a: Action): Promise<void> {
    if (this.engine.state.marketRotations.length === 0) {
      this.engine.log('strategy',
        `Warmup active: no market data received yet, trades blocked until first market rotation`,
        'warn');
      return;
    }

    // Single-pair invariant: at most one BuyPair OR SellPair in flight.
    if (this.engine.inFlight.has('pair')) return;

    if (a.kind === 'BuyPair') {
      const maxEntryCost = STRAT_CFG.sizeUsd * 2 * (1 + STRAT_CFG.feeRate);
      if (this.engine.state.paperBalance < maxEntryCost) {
        this.engine.log('strategy',
          `Paper BuyPair skipped: balance $${this.engine.state.paperBalance.toFixed(2)} < ` +
          `bound $${maxEntryCost.toFixed(2)} [${a.trigger}]`,
          'warn');
        return;
      }
    }

    this.engine.inFlight.set('pair', a);
    setTimeout(() => {
      try {
        if (this.engine.isStopped) return;
        this.doPaperFill(a);
      } finally {
        this.engine.inFlight.delete('pair');
      }
    }, STRAT_CFG.latencyMs);
  }

  async onRotation(): Promise<void> {
    // Flush held paper position at the simulated resolution payout.
    if (this.engine.state.pair !== null && this.engine.state.pair.mode === 'paper') {
      this.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    }
  }

  onOrderBookFlush(): void {
    this.tryFillPendingOpp();
    this.tryFillEmergencyOppTakeProfit();
  }

  /**
   * Polymarket taker fee: fee = shares × rate × p × (1 − p).
   * Same formula for buys and sells; the only difference is which p is used
   * (entry price on buy, exit price on sell).
   */
  private takerFee(shares: number, p: number): number {
    return shares * STRAT_CFG.feeRate * p * (1 - p);
  }

  /** Net proceeds of selling `shares` at `price`, after taker fee. */
  private netProceeds(shares: number, price: number): number {
    return shares * price - this.takerFee(shares, price);
  }

  /** Total entry cost (incl. fees) of the pair. */
  private paperTotalCost(p: NonNullable<typeof this.engine.state.pair>): number {
    const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
    const oppHeld = p.oppEntryPrice !== null;
    const buyOppCost = oppHeld ? p.sizeShares * (p.oppEntryPrice as number) : 0;
    const buyOppFee = oppHeld ? this.takerFee(p.sizeShares, p.oppEntryPrice as number) : 0;
    return STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
  }

  /** Finalize a closed pair: pnl = restingProceeds + settlements − cost. */
  private realizePaperClose(p: NonNullable<typeof this.engine.state.pair>, mainSettlement: number, oppSettlement: number): void {
    const totalCost = this.paperTotalCost(p);
    const pnl = (p.restingProceeds ?? 0) + mainSettlement + oppSettlement - totalCost;
    this.engine.state.paperBalance += mainSettlement + oppSettlement;
    this.engine.state.paperRealizedPnl += pnl;
    if (pnl > 0) this.engine.state.lastProfitExitTs = Date.now() / 1000;
    this.engine.recordPnlPoint();
    this.engine.state.pair = null;
    const cum = this.engine.state.paperRealizedPnl;
    this.engine.log('strategy',
      `Paper pair closed pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
      `cum ${(cum >= 0 ? '+' : '')}$${cum.toFixed(2)} bal $${this.engine.state.paperBalance.toFixed(2)}`);
    this.engine.broadcastStrategyState();
  }

  /** Sell the MAIN leg at sellPrice (net of fee). Closes if opp not held / already sold. */
  private sellMainLeg(p: NonNullable<typeof this.engine.state.pair>, sellPrice: number, label: string): void {
    const proceeds = this.netProceeds(p.sizeShares, sellPrice);
    this.engine.state.paperBalance += proceeds;
    p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
    p.mainExit = { sellPrice, proceeds, oppSellLimit: STRAT_CFG.hedgeEmergencyOpp / 100, ts: Date.now() / 1000 };
    this.engine.broadcastTrade(p.mainSide, 'sell', sellPrice, label);
    this.engine.log('strategy', `Paper main ${p.mainSide.toUpperCase()} sold @ ${sellPrice.toFixed(4)} [${label}]`);
    const oppHeld = p.oppEntryPrice !== null;
    if (!oppHeld || p.oppSold) this.realizePaperClose(p, 0, 0);
    else this.engine.broadcastStrategyState();
  }

  /** Sell the OPP leg at sellPrice (net of fee). Closes if main already sold. */
  private sellOppLeg(p: NonNullable<typeof this.engine.state.pair>, sellPrice: number, label: string): void {
    const proceeds = this.netProceeds(p.sizeShares, sellPrice);
    this.engine.state.paperBalance += proceeds;
    p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
    p.oppSold = true;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    this.engine.broadcastTrade(oppSide, 'sell', sellPrice, label);
    this.engine.log('strategy', `Paper opp ${oppSide.toUpperCase()} sold @ ${sellPrice.toFixed(4)} [${label}]`);
    if (p.mainExit !== null) this.realizePaperClose(p, 0, 0);
    else this.engine.broadcastStrategyState();
  }

  /** emergency-opp take-profit: opp bid RISES to hedgeEmergencyOpp → sell opp. */
  private tryFillEmergencyOppTakeProfit(): void {
    const p = this.engine.state.pair;
    if (p === null || p.mode !== 'paper') return;
    if (p.oppEntryPrice === null || p.oppSold) return;   // need a held, unsold opp leg
    if (this.engine.state.market !== null) {
      const tRemaining = this.engine.state.market.endTs - Date.now() / 1000;
      if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;   // hold-to-resolution
    }
    const oppBids = p.mainSide === 'up' ? this.engine.state.downBids : this.engine.state.upBids;
    if (oppBids.size === 0) return;
    let bestOppBid = -Infinity; for (const k of oppBids.keys()) if (k > bestOppBid) bestOppBid = k;
    const sellLimit = STRAT_CFG.hedgeEmergencyOpp / 100;
    if (bestOppBid < sellLimit) return;   // fills only when opp bid has RISEN to the limit
    this.sellOppLeg(p, sellLimit, 'opp-exit');
  }

  /**
   * If a pair is open but its opp leg never filled (oppEntryPrice === null)
   * AND main hasn't been emergency-sold (mainExit === null), check whether the
   * opp best-ask has dropped to ≤ oppLimit and fill at the limit price if so.
   * Called from flushOrderBook on every book update. Idempotent via the early-
   * return checks. Once main is emergency-sold the pair closes outright — no
   * further opp-buy attempts.
   */
  private tryFillPendingOpp(): void {
    const p = this.engine.state.pair;
    if (p === null) return;
    if (p.oppEntryPrice !== null) return;
    if (p.mainExit !== null) return;     // pair is being closed; no more opp buys

    const oppAsks = p.mainSide === 'up' ? this.engine.state.downAsks : this.engine.state.upAsks;
    if (oppAsks.size === 0) return;

    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    const oppLimitCents = 99 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeOffset;
    const oppLimit      = clamp(oppLimitCents, 1, 99) / 100;

    const bestAskOpp = minKey(oppAsks);
    if (bestAskOpp > oppLimit) return;

    const oppCost = p.sizeShares * oppLimit;
    const oppFee  = this.takerFee(p.sizeShares, oppLimit);
    this.engine.state.paperBalance -= (oppCost + oppFee);
    this.engine.state.pair = { ...p, oppEntryPrice: oppLimit };

    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    const oppSideUpper = oppSide.toUpperCase();
    const heldFor = (Date.now() / 1000) - p.entryTs;
    this.engine.log('strategy',
      `Paper BuyPair opp leg filled ${oppSideUpper} @ ${oppLimit.toFixed(4)} ` +
      `size ${p.sizeShares.toFixed(2)}sh fee $${oppFee.toFixed(4)} ` +
      `(${heldFor.toFixed(1)}s after main entry) bal $${this.engine.state.paperBalance.toFixed(2)}`);
    this.engine.broadcastTrade(oppSide, 'buy', oppLimit, 'opp');
    this.engine.broadcastStrategyState();
  }

  doPaperFill(a: Action): void {
    const now = Date.now() / 1000;
    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };

    if (a.kind === 'BuyPair') {
      const mainAsks = a.mainSide === 'up' ? this.engine.state.upAsks : this.engine.state.downAsks;
      if (mainAsks.size === 0) {
        this.engine.log('strategy',
          `Paper BuyPair rejected: no ${a.mainSide.toUpperCase()} asks ` +
          `(${STRAT_CFG.latencyMs.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAskMain = minKey(mainAsks);
      if (bestAskMain > STRAT_CFG.maxEntryPrice) {
        this.engine.log('strategy',
          `Paper BuyPair rejected: ${a.mainSide.toUpperCase()} ask drifted to ${bestAskMain.toFixed(4)} > ` +
          `max ${STRAT_CFG.maxEntryPrice.toFixed(2)} during latency [${a.trigger}]`,
          'warn');
        return;
      }
      const mainEntryPrice = bestAskMain;
      const sizeShares     = STRAT_CFG.sizeUsd / mainEntryPrice;
      const mainFee        = this.takerFee(sizeShares, mainEntryPrice);

      // Opp leg starts pending. The book hasn't reacted to our main entry yet,
      // so opp best-ask is still near its natural inverse and a limit at
      // 99 − main − offset cents will never fill on this tick. tryFillPendingOpp
      // (called from flushOrderBook on every book update) handles the fill once
      // the market moves and opp ask drops to ≤ oppLimit.
      this.engine.state.paperBalance -= (STRAT_CFG.sizeUsd + mainFee);
      this.engine.state.pair = {
        mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
        sizeShares, entryTs: now, trigger: a.trigger,
        mainExit: null,
        mode: 'paper',
        restingProceeds: 0,
      };
      this.engine.log('strategy',
        `Paper BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
        `size ${sizeShares.toFixed(2)}sh fee $${mainFee.toFixed(4)} (opp pending) ` +
        `[${a.trigger}] bal $${this.engine.state.paperBalance.toFixed(2)}`);
      this.engine.broadcastTrade(a.mainSide, 'buy', mainEntryPrice, 'main');
      this.engine.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellPair') {
      const p = this.engine.state.pair;
      if (p === null) return;
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
      const maxKey = (m: Map<number, number>) => { let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r; };

      if (a.reason === 'emergency') {
        if (p.mainExit !== null) return;   // already stopped
        const mainBids = p.mainSide === 'up' ? this.engine.state.upBids : this.engine.state.downBids;
        const bestBid = mainBids.size > 0 ? maxKey(mainBids) : (STRAT_CFG.unhedgedEmergencyMain / 100);
        const sellPrice = clamp(bestBid, 0.01, 0.99);
        this.sellMainLeg(p, sellPrice, 'emergency');
        return;
      }

      if (a.reason === 'oppStop') {
        if (p.oppEntryPrice === null || p.oppSold) return;
        const oppBids = p.mainSide === 'up' ? this.engine.state.downBids : this.engine.state.upBids;
        const bestBid = oppBids.size > 0 ? maxKey(oppBids) : (STRAT_CFG.oppStopFloor / 100);
        const sellPrice = clamp(bestBid, 0.01, 0.99);
        this.sellOppLeg(p, sellPrice, 'opp-exit');
        return;
      }

      // resolution — settle whichever legs are still held.
      const ref = this.engine.state.chainlinkPrice > 0 ? this.engine.state.chainlinkPrice : this.engine.state.btcPrice;
      const upWon = ref > this.engine.state.targetPrice;
      const mainWon = (p.mainSide === 'up') === upWon;
      const oppHeld = p.oppEntryPrice !== null;
      const oppWon = oppHeld && !mainWon;
      const mainStillHeld = p.mainExit === null;
      const oppStillHeld = oppHeld && !p.oppSold;
      const mainSettlement = (mainStillHeld && mainWon) ? p.sizeShares : 0;
      const oppSettlement = (oppStillHeld && oppWon) ? p.sizeShares : 0;
      if (mainStillHeld) this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
      if (oppStillHeld) {
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
      }
      this.realizePaperClose(p, mainSettlement, oppSettlement);
      return;
    }
  }
}
