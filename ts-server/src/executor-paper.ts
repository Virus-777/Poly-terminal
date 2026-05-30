import type { BotEngine } from './engine.js';
import type { Action } from './strategy.js';
import type { IExecutor } from './executor.js';
import { STRAT_CFG } from './config.js';

export class PaperExecutor implements IExecutor {
  constructor(private readonly engine: BotEngine) {}

  async applyAction(a: Action): Promise<void> {
    // Warmup gate: block every trade path for the first WARMUP_SECONDS after
    // start. Skipped when startedAt is 0 (engine never started, e.g. unit
    // tests that drive applyPaperAction directly).
    if (this.engine.startedAt > 0 && this.engine.uptimeSeconds < (this.engine.constructor as typeof BotEngine).WARMUP_SECONDS) {
      if (!this.engine.warmupLogged) {
        this.engine.warmupLogged = true;
        this.engine.log('strategy',
          `Warmup active: trades blocked for first ${(this.engine.constructor as typeof BotEngine).WARMUP_SECONDS}s ` +
          `(${this.engine.uptimeSeconds.toFixed(0)}s elapsed)`,
          'warn');
      }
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
    this.tryFillPendingOppSell();
  }

  /**
   * Polymarket taker fee: fee = shares × rate × p × (1 − p).
   * Same formula for buys and sells; the only difference is which p is used
   * (entry price on buy, exit price on sell).
   */
  private takerFee(shares: number, p: number): number {
    return shares * STRAT_CFG.feeRate * p * (1 - p);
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

  /**
   * After an emergency exit on the main leg, the opp leg unwinds as a resting
   * limit sell at hedgeEmergencyOpp (default 0.57). Poll the opp bid; when it
   * reaches the limit, fill the opp sell at the limit price and close the pair.
   * Synchronous (no latency) — mirrors the limit-order semantics of
   * tryFillPendingOpp on the buy side.
   */
  private tryFillPendingOppSell(): void {
    const p = this.engine.state.pair;
    if (p === null) return;
    if (p.mainExit === null) return;        // pair is fully open, not half-closed
    if (p.oppEntryPrice === null) return;   // defensive — shouldn't happen here

    // Same hold-to-resolution gate as checkPaperExits — once we're in the
    // final N seconds, ride out to settlement.
    if (this.engine.state.market !== null) {
      const tRemaining = this.engine.state.market.endTs - Date.now() / 1000;
      if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;
    }

    const oppBids = p.mainSide === 'up' ? this.engine.state.downBids : this.engine.state.upBids;
    if (oppBids.size === 0) return;

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const sellLimit  = p.mainExit.oppSellLimit;
    const bestOppBid = maxKey(oppBids);
    if (bestOppBid < sellLimit) return;

    // Fill opp sell at the limit price.
    const oppGross    = p.sizeShares * sellLimit;
    const oppFee      = this.takerFee(p.sizeShares, sellLimit);
    const oppProceeds = oppGross - oppFee;

    // Compute final round-trip PnL for the whole pair.
    const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
    const buyOppCost = p.sizeShares * (p.oppEntryPrice as number);
    const buyOppFee  = this.takerFee(p.sizeShares, p.oppEntryPrice as number);
    const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
    const totalProceeds = p.mainExit.proceeds + oppProceeds;
    const pnl = totalProceeds - totalCost;

    this.engine.state.paperBalance     += oppProceeds;
    this.engine.state.paperRealizedPnl += pnl;
    this.engine.recordPnlPoint();
    this.engine.state.pair = null;

    const heldFor = (Date.now() / 1000) - p.mainExit.ts;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    const sign = pnl >= 0 ? '+' : '';
    const cum = this.engine.state.paperRealizedPnl;
    const cumSign = cum >= 0 ? '+' : '';
    this.engine.log('strategy',
      `Paper opp leg sold ${oppSide.toUpperCase()} @ ${sellLimit.toFixed(4)} ` +
      `(${heldFor.toFixed(1)}s after main emergency) fee $${oppFee.toFixed(4)} ` +
      `pair PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
      `bal $${this.engine.state.paperBalance.toFixed(2)}`);
    this.engine.broadcastTrade(oppSide, 'sell', sellLimit, 'opp-exit');
    this.engine.broadcastStrategyState();
  }

  doPaperFill(a: Action): void {
    const now = Date.now() / 1000;
    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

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

      if (a.reason === 'resolution') {
        const ref = this.engine.state.chainlinkPrice > 0 ? this.engine.state.chainlinkPrice : this.engine.state.btcPrice;
        const upWon  = ref > this.engine.state.targetPrice;
        const mainWon = (p.mainSide === 'up') === upWon;
        const oppHeld = p.oppEntryPrice !== null;
        const halfClosed = p.mainExit !== null;
        // Main payout only if main was still held at resolution. If main was
        // emergency-sold earlier, its cash was already credited via mainExit.
        const mainPayout = (!halfClosed && mainWon) ? p.sizeShares : 0;
        const oppWon     = oppHeld && !mainWon;
        const oppPayout  = oppWon  ? p.sizeShares : 0;
        const settlementProceeds = mainPayout + oppPayout;

        const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
        const buyOppCost = oppHeld ? p.sizeShares * (p.oppEntryPrice as number) : 0;
        const buyOppFee  = oppHeld ? this.takerFee(p.sizeShares, (p.oppEntryPrice as number)) : 0;
        const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
        // Total proceeds = main exit (if half-closed) + resolution payouts.
        const totalProceeds = (halfClosed ? (p.mainExit as NonNullable<typeof p.mainExit>).proceeds : 0) + settlementProceeds;
        const pnl = totalProceeds - totalCost;

        this.engine.state.paperBalance     += settlementProceeds;
        this.engine.state.paperRealizedPnl += pnl;
        this.engine.recordPnlPoint();
        this.engine.state.pair = null;
        const sign = pnl >= 0 ? '+' : '';
        const cum = this.engine.state.paperRealizedPnl;
        const cumSign = cum >= 0 ? '+' : '';
        const tag = halfClosed ? 'resolution after emergency' : 'resolution';
        this.engine.log('strategy',
          `Paper SellPair [${tag}] main ${p.mainSide.toUpperCase()} ${mainWon ? 'WON' : 'LOST'} ` +
          `(ref ${ref.toFixed(2)} vs target ${this.engine.state.targetPrice.toFixed(2)}) ` +
          `proceeds $${totalProceeds.toFixed(2)} cost $${totalCost.toFixed(2)} ` +
          `PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
          `bal $${this.engine.state.paperBalance.toFixed(2)}`);
        // Settlement markers for each leg still held at resolution. Main only
        // gets a marker if it wasn't already emergency-sold (halfClosed=false).
        if (!halfClosed) {
          this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
        }
        if (oppHeld) {
          const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
          this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
        }
        this.engine.broadcastStrategyState();
        return;
      }

      if (a.reason === 'emergency') {
        // Sell main immediately at the emergency limit. Two sub-cases for the
        // opp leg:
        //   1) Opp was already bought at entry-time oppLimit → half-close the
        //      pair, set an opp-sell limit at hedgeEmergencyOpp. The opp leg
        //      unwinds via tryFillPendingOppSell.
        //   2) Opp was never bought → close the pair fully at the wider
        //      unhedgedEmergencyMain price (Strategy.md §2.2-2 — 30¢ default).
        //      No salvage opp buy: main sells, pair clears.
        const oppHeld = p.oppEntryPrice !== null;
        const mainSellPrice = oppHeld
          ? STRAT_CFG.hedgeEmergencyMain   / 100
          : STRAT_CFG.unhedgedEmergencyMain / 100;
        const mainGross     = p.sizeShares * mainSellPrice;
        const mainFee       = this.takerFee(p.sizeShares, mainSellPrice);
        const mainProceeds  = mainGross - mainFee;

        this.engine.state.paperBalance += mainProceeds;

        const oppSide = p.mainSide === 'up' ? 'DOWN' : 'UP';
        if (oppHeld) {
          const oppSellLimit = STRAT_CFG.hedgeEmergencyOpp / 100;
          this.engine.state.pair = {
            ...p,
            mainExit: {
              sellPrice:    mainSellPrice,
              proceeds:     mainProceeds,
              oppSellLimit,
              ts:           now,
            },
          };
          this.engine.log('strategy',
            `Paper SellPair [emergency] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
            `fee $${mainFee.toFixed(4)} proceeds $${mainProceeds.toFixed(2)} — ` +
            `opp ${oppSide} pending sell @ ${oppSellLimit.toFixed(4)} ` +
            `bal $${this.engine.state.paperBalance.toFixed(2)}`);
        } else {
          // No opp held → close pair fully. Realize PnL on main-only round-trip.
          const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
          const totalCost  = STRAT_CFG.sizeUsd + buyMainFee;
          const pnl        = mainProceeds - totalCost;
          this.engine.state.paperRealizedPnl += pnl;
          this.engine.recordPnlPoint();
          this.engine.state.pair = null;
          const sign = pnl >= 0 ? '+' : '';
          const cum = this.engine.state.paperRealizedPnl;
          const cumSign = cum >= 0 ? '+' : '';
          this.engine.log('strategy',
            `Paper SellPair [emergency] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
            `fee $${mainFee.toFixed(4)} (no opp) ` +
            `proceeds $${mainProceeds.toFixed(2)} PnL ${sign}$${pnl.toFixed(2)} ` +
            `cum ${cumSign}$${cum.toFixed(2)} bal $${this.engine.state.paperBalance.toFixed(2)}`);
        }
        this.engine.broadcastTrade(p.mainSide, 'sell', mainSellPrice, 'emergency');
        this.engine.broadcastStrategyState();
        return;
      }

      // profit exit — sell both legs atomically at limit prices.
      const mainSellPrice = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
      const sellMainCents = mainSellPrice * 100;
      const inverseCents  = 100 - sellMainCents;
      const sellOppCents  = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
        ? STRAT_CFG.hedgeOppFloor
        : 100 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeDeltaOpp;
      const oppSellPrice  = clamp(sellOppCents, 1, 99) / 100;

      const mainGross = p.sizeShares * mainSellPrice;
      const mainFee   = this.takerFee(p.sizeShares, mainSellPrice);
      let oppGross = 0, oppFee = 0;
      const oppHeld = p.oppEntryPrice !== null;
      if (oppHeld) {
        oppGross = p.sizeShares * oppSellPrice;
        oppFee   = this.takerFee(p.sizeShares, oppSellPrice);
      }
      const proceeds = mainGross - mainFee + oppGross - oppFee;

      const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
      const buyOppCost = oppHeld ? p.sizeShares * (p.oppEntryPrice as number) : 0;
      const buyOppFee  = oppHeld ? this.takerFee(p.sizeShares, (p.oppEntryPrice as number)) : 0;
      const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
      const pnl = proceeds - totalCost;

      this.engine.state.paperBalance     += proceeds;
      this.engine.state.paperRealizedPnl += pnl;
      this.engine.recordPnlPoint();
      // Stamp the profit-exit time so computeActions can enforce the post-
      // profit cooldown (Strategy.md line 74).
      this.engine.state.lastProfitExitTs = now;
      this.engine.state.pair = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.engine.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      const oppLogPart = oppHeld
        ? `+ opp @ ${oppSellPrice.toFixed(4)} fee $${oppFee.toFixed(4)}`
        : '(no opp)';
      this.engine.log('strategy',
        `Paper SellPair [profit] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
        `fee $${mainFee.toFixed(4)} ${oppLogPart} ` +
        `proceeds $${proceeds.toFixed(2)} PnL ${sign}$${pnl.toFixed(2)} ` +
        `cum ${cumSign}$${cum.toFixed(2)} bal $${this.engine.state.paperBalance.toFixed(2)}`);
      this.engine.broadcastTrade(p.mainSide, 'sell', mainSellPrice, 'profit');
      if (oppHeld) {
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        this.engine.broadcastTrade(oppSide, 'sell', oppSellPrice, 'profit-opp');
      }
      this.engine.broadcastStrategyState();
      return;
    }
  }
}
