import type { BotEngine, EngineState } from './engine.js';
import type { Action } from './strategy.js';
import type { IExecutor } from './executor.js';
import { OrderPipeline } from './order-pipeline.js';
import { OrderType } from '@polymarket/clob-client-v2';
import { STRAT_CFG } from './config.js';
import { computeRealClosePnl } from './real-pnl.js';

/**
 * Routes Actions to real SDK calls. Owns one OrderPipeline per pair lifetime
 * (cleared on pair close). Sell-side leg pre-signing runs concurrently with
 * main FAK round-trip; the opp BUY is posted within ms of the FAK response.
 *
 * No simulated latency — postOrder fires immediately once signed.
 */
export class RealExecutor implements IExecutor {
  private pipeline: OrderPipeline | null = null;

  constructor(private readonly engine: BotEngine) { }

  async applyAction(a: Action): Promise<void> {
    // C5: Warmup gate — mirrors PaperExecutor. Block trades for first
    // WARMUP_SECONDS after engine start so OB / target price can stabilize.
    if (this.engine.state.marketRotations.length === 0) {
      this.engine.log('strategy',
        `Warmup active: no market data received yet, trades blocked until first market rotation`,
        'warn');
      return;
    }

    if (this.engine.clob === null) {
      this.engine.log('strategy',
        `Real ${a.kind} skipped: clob client not available`, 'warn');
      return;
    }
    if (this.engine.inFlight.has('pair')) return;
    if (a.kind === 'BuyPair') return this.buyPair(a);
    return this.sellPair(a);
  }

  async onRotation(): Promise<void> {
    if (this.engine.state.pair === null) return;
    if (this.engine.state.pair.mode !== 'real') return;
    await this.sellPair({ kind: 'SellPair', reason: 'resolution' });
  }

  /**
   * Opp BUY filled → upgrade unhedged → hedged. Posts the resting emergency-opp
   * take-profit (fills when the opp bid RISES to hedgeEmergencyOpp). The main
   * stop-loss and the opp-leg stop-loss are reactive (engine.checkExits), so
   * nothing else is posted here. Idempotent.
   */
  async onOppFilled(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (p.mode !== 'real') return;
    if (this.engine.clob === null || this.pipeline === null) return;
    if (p.hedgedUpgraded) return;
    p.hedgedUpgraded = true;   // set first so a re-entrant call no-ops

    const s = this.engine.state;
    if (s.market === null) return;
    const oppToken = p.mainSide === 'up' ? s.market.downToken : s.market.upToken;
    const emergencyOppPrice = STRAT_CFG.hedgeEmergencyOpp / 100;

    try {
      const oppSigned = await this.pipeline.signLimit('emergencyOpp', {
        side: 'SELL', tokenID: oppToken, price: emergencyOppPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(oppSigned, OrderType.GTC);
      p.emergencyOppOrderID = String(resp.orderID ?? '');
      p.emergencyOppLimit = emergencyOppPrice;
      this.engine.log('strategy',
        `Real hedge upgrade: emergency-opp take-profit @ ${emergencyOppPrice.toFixed(4)} posted ` +
        `(orderID ${p.emergencyOppOrderID.slice(-8)})`);
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: post emergency opp FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }
    this.engine.broadcastStrategyState();
  }

  private async sellPair(
    a: Extract<Action, { kind: 'SellPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;
    // Reactive stop-losses dispatched from engine.checkExits.
    if (a.reason === 'emergency') return this.fireMainStop(p);
    if (a.reason === 'oppStop')  return this.fireOppStop(p);
    if (a.reason !== 'resolution') return;

    // Best-effort: clear any resting sells before the market resolves so they
    // do not orphan onto the resolved market.
    await this.cancelRestingSells(p);

    const ref = s.chainlinkPrice > 0 ? s.chainlinkPrice : s.btcPrice;
    const upWon = ref > s.targetPrice;
    const mainWon = (p.mainSide === 'up') === upWon;
    const oppHeld = p.oppEntryPrice !== null;
    const oppWon = oppHeld && !mainWon;

    // A leg settles only if it is STILL held at resolution. Main is sold iff a
    // resting emergency-main fill set mainExit; opp is sold iff oppSold is set.
    const mainStillHeld = p.mainExit === null;
    const oppStillHeld = oppHeld && !p.oppSold;
    const mainSettlement = (mainStillHeld && mainWon) ? p.sizeShares : 0;
    const oppSettlement = (oppStillHeld && oppWon) ? p.sizeShares : 0;

    const pnl = computeRealClosePnl(p, { mainSettlement, oppSettlement });
    s.realRealizedPnl += pnl;
    s.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : s.lastProfitExitTs;
    this.engine.recordPnlPoint();
    this.engine.log('strategy',
      `Real resolution: main ${mainWon ? 'WON' : 'LOST'} ref ${ref.toFixed(2)} vs ` +
      `target ${s.targetPrice.toFixed(2)} pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
      `cum $${s.realRealizedPnl.toFixed(2)}`);
    if (mainStillHeld) {
      this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
    }
    if (oppStillHeld) {
      const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
      this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
    }
    s.pair = null;
    if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
    this.engine.broadcastStrategyState();
  }

  onOrderBookFlush(): void {
    // Real-mode fills are observed by the worker, not on book updates.
  }

  /**
   * Cancel the resting profit/emergency SELL limits and clear their ids so the
   * fill-tracker does not later mistake the cancellation for a fill. Leaves the
   * opp BUY resting. Best-effort; failures are logged, not thrown.
   */
  async cancelRestingSells(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (this.engine.clob === null) return;
    // Only the emergency-opp take-profit rests now (emergency-main / profit-opp
    // are reactive FAKs, not resting orders).
    const id = p.emergencyOppOrderID;
    if (!id || id.length === 0) return;
    try {
      await this.engine.clob.cancelOrders([id]);
      this.engine.log('strategy', `Real: cancelled resting emergency-opp (orderID ${id.slice(-8)})`);
    } catch (e) {
      this.engine.log('strategy',
        `Real: cancelRestingSells FAILED: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
    p.emergencyOppOrderID = undefined;
  }

  /**
   * Main stop-loss: marketable FAK SELL of the main shares. Unhedged → cancel
   * the resting opp BUY, close + realize PnL. Hedged → set mainExit; the opp
   * leg unwinds via its take-profit / stop / resolution.
   */
  private async fireMainStop(p: NonNullable<EngineState['pair']>): Promise<void> {
    const s = this.engine.state;
    if (this.engine.clob === null || s.market === null) return;
    if (p.mainExit !== null) return;             // already stopped
    this.engine.inFlight.set('pair', { kind: 'SellPair', reason: 'emergency' });
    try {
      const mainToken = p.mainSide === 'up' ? s.market.upToken : s.market.downToken;
      const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
      let bestBid = 0; for (const k of mainBids.keys()) if (k > bestBid) bestBid = k;
      const cap = bestBid > 0 ? Math.max(0.01, bestBid - 0.02) : STRAT_CFG.unhedgedEmergencyMain / 100;
      let resp: any;
      try {
        const signed = await this.engine.clob.createMarketOrder({
          tokenID: mainToken, price: cap, amount: p.sizeShares, side: 'SELL' as any, orderType: OrderType.FAK,
        } as any);
        resp = await this.engine.clob.postOrder(signed, OrderType.FAK);
      } catch (e) {
        this.engine.log('strategy',
          `Real main stop FAK FAILED: ${e instanceof Error ? e.message : String(e)}; will retry`, 'error');
        return;
      }
      const filled = Number(resp.makingAmount ?? 0);     // SELL: makingAmount = shares sold
      const proceeds = Number(resp.takingAmount ?? 0);   // SELL: takingAmount = USDC received
      if (filled <= 0) {
        this.engine.log('strategy', `Real main stop ${p.mainSide.toUpperCase()} 0-fill; pair untouched`, 'warn');
        return;
      }
      const price = proceeds / filled;
      p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
      p.mainExit = { sellPrice: price, proceeds, oppSellLimit: p.emergencyOppLimit ?? 0, ts: Date.now() / 1000 };
      p.mainEmergencyOrderID = String(resp.orderID ?? '');
      this.engine.broadcastTrade(p.mainSide, 'sell', price, 'emergency');
      this.engine.log('strategy',
        `Real main stop ${p.mainSide.toUpperCase()} sold ${filled.toFixed(2)}sh @ ${price.toFixed(4)} ` +
        `proceeds $${proceeds.toFixed(2)}`);
      if (p.oppEntryPrice === null) {
        // Unhedged: cancel the resting opp BUY so it can't fill later, then close.
        await this.cancelOppBuy(p);
        const pnl = computeRealClosePnl(p, { mainSettlement: 0, oppSettlement: 0 });
        s.realRealizedPnl += pnl;
        s.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : s.lastProfitExitTs;
        this.engine.recordPnlPoint();
        s.pair = null;
        if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
        this.engine.log('strategy',
          `Real main stop closed unhedged pair pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
          `cum $${s.realRealizedPnl.toFixed(2)}`);
      }
      this.engine.broadcastStrategyState();
    } finally {
      this.engine.inFlight.delete('pair');
    }
  }

  /**
   * Opp stop-loss: marketable FAK SELL of the opp shares at the floor. Cancels
   * the resting emergency-opp take-profit (we just sold the opp leg).
   */
  private async fireOppStop(p: NonNullable<EngineState['pair']>): Promise<void> {
    const s = this.engine.state;
    if (this.engine.clob === null || s.market === null) return;
    if (p.oppEntryPrice === null || p.oppSold) return;
    this.engine.inFlight.set('pair', { kind: 'SellPair', reason: 'oppStop' });
    try {
      const oppToken = p.mainSide === 'up' ? s.market.downToken : s.market.upToken;
      const oppBids = p.mainSide === 'up' ? s.downBids : s.upBids;
      let bestBid = 0; for (const k of oppBids.keys()) if (k > bestBid) bestBid = k;
      const cap = bestBid > 0 ? Math.max(0.01, bestBid - 0.01) : STRAT_CFG.oppStopFloor / 100;
      let resp: any;
      try {
        const signed = await this.engine.clob.createMarketOrder({
          tokenID: oppToken, price: cap, amount: p.sizeShares, side: 'SELL' as any, orderType: OrderType.FAK,
        } as any);
        resp = await this.engine.clob.postOrder(signed, OrderType.FAK);
      } catch (e) {
        this.engine.log('strategy',
          `Real opp stop FAK FAILED: ${e instanceof Error ? e.message : String(e)}; will retry`, 'error');
        return;
      }
      const filled = Number(resp.makingAmount ?? 0);
      const proceeds = Number(resp.takingAmount ?? 0);
      if (filled <= 0) {
        this.engine.log('strategy', `Real opp stop 0-fill; pair untouched`, 'warn');
        return;
      }
      const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
      p.restingProceeds = (p.restingProceeds ?? 0) + proceeds;
      p.oppSold = true;
      // Cancel the resting emergency-opp take-profit — the opp leg is now gone.
      if (p.emergencyOppOrderID) {
        try { await this.engine.clob.cancelOrders([p.emergencyOppOrderID]); } catch { /* best-effort */ }
        p.emergencyOppOrderID = undefined;
      }
      this.engine.broadcastTrade(oppSide, 'sell', proceeds / filled, 'opp-exit');
      this.engine.log('strategy',
        `Real opp stop ${oppSide.toUpperCase()} sold ${filled.toFixed(2)}sh @ ${(proceeds / filled).toFixed(4)}`);
      this.engine.broadcastStrategyState();
    } finally {
      this.engine.inFlight.delete('pair');
    }
  }

  /**
   * Cancel the resting opp BUY (if still open) and clear its id. Used when an
   * unhedged emergency-main fills — we are closing the position out, so the opp
   * BUY must not fill into an untracked unhedged leg. Best-effort.
   */
  async cancelOppBuy(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (this.engine.clob === null) return;
    const id = p.oppOrderID;
    if (!id || id.length === 0) return;
    try {
      await this.engine.clob.cancelOrders([id]);
      this.engine.log('strategy',
        `Real: cancelled resting opp BUY (orderID ${id.slice(-8)})`);
    } catch (e) {
      this.engine.log('strategy',
        `Real: cancelOppBuy FAILED: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
    p.oppOrderID = undefined;
  }

  private async buyPair(
    a: Extract<Action, { kind: 'BuyPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const market = s.market;
    if (market === null) return;

    const mainAsks = a.mainSide === 'up' ? s.upAsks : s.downAsks;
    if (mainAsks.size === 0) {
      this.engine.log('strategy',
        `Real BuyPair rejected: no ${a.mainSide.toUpperCase()} asks [${a.trigger}]`, 'warn');
      return;
    }
    let bestAsk = Infinity;
    for (const k of mainAsks.keys()) if (k < bestAsk) bestAsk = k;
    if (bestAsk > STRAT_CFG.maxEntryPrice) {
      this.engine.log('strategy',
        `Real BuyPair rejected: ${a.mainSide.toUpperCase()} ask ${bestAsk.toFixed(4)} > max ` +
        `${STRAT_CFG.maxEntryPrice.toFixed(2)} [${a.trigger}]`, 'warn');
      return;
    }

    this.engine.inFlight.set('pair', a);
    this.pipeline = new OrderPipeline(this.engine.clob!);
    try {
      const mainToken = a.mainSide === 'up' ? market.upToken : market.downToken;
      const oppToken = a.mainSide === 'up' ? market.downToken : market.upToken;

      const mainSigned = await this.pipeline.signMainFak({
        side: 'BUY', tokenID: mainToken,
        amount: STRAT_CFG.sizeUsd, price: bestAsk,
      });

      // Post main FAK and read fill from the response.
      const fakResp = await this.engine.clob!.postOrder(mainSigned, OrderType.FAK);
      // BUY FAK response is from the maker's perspective:
      //   makingAmount = USDC paid (we offered USDC)
      //   takingAmount = shares received (we took shares)
      // (SELL is the inverse — see emergency branch.)
      const usdcPaid = Number(fakResp.makingAmount ?? 0);
      const sharesReceived = Number(fakResp.takingAmount ?? 0);
      if (sharesReceived <= 0) {
        this.engine.log('strategy',
          `Real BuyPair: main FAK ${a.mainSide.toUpperCase()} returned 0 fill — abort ` +
          `[${a.trigger}]`, 'warn');
        this.pipeline.clear();
        this.pipeline = null;
        return;
      }
      const sizeShares = sharesReceived;
      const mainEntryPrice = usdcPaid / sharesReceived;

      if (mainEntryPrice <= 0 || mainEntryPrice >= 1) {
        this.engine.log('strategy',
          `Real BuyPair: computed mainEntryPrice ${mainEntryPrice.toFixed(4)} out of (0,1) — abort. ` +
          `usdcPaid=${usdcPaid} sharesReceived=${sharesReceived} orderID=${String(fakResp.orderID ?? '?').slice(-8)}. ` +
          `Position is REAL on the CLOB; manual reconciliation required.`, 'error');
        this.pipeline.clear();
        this.pipeline = null;
        return;
      }

      // Populate pair state. oppEntryPrice stays null until tracker confirms fill.
      s.pair = {
        mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
        sizeShares, entryTs: Date.now() / 1000, trigger: a.trigger,
        mainExit: null,
        mode: 'real',
        mainOrderID: String(fakResp.orderID ?? ''),
      };
      // oppPostedLimit not yet known (computed below); will be set after opp signing.
      this.engine.log('strategy',
        `Real BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
        `size ${sizeShares.toFixed(2)}sh orderID ${s.pair.mainOrderID!.slice(-8)} ` +
        `[${a.trigger}]`);
      this.engine.broadcastTrade(a.mainSide, 'buy', mainEntryPrice, 'main');
      this.engine.broadcastStrategyState();

      // Only the opp BUY rests at entry. The emergency-main stop-loss is
      // reactive (engine.checkExits → SellPair 'emergency'). The opp-leg
      // exits (emergency-opp take-profit + profit-opp stop) are wired once the
      // opp BUY fills (onOppFilled / reactive checkExits).
      try {
        const mainEntryCents = mainEntryPrice * 100;
        const oppLimitCents = Math.max(1, Math.min(99, 99 - mainEntryCents - STRAT_CFG.hedgeOffset));
        const oppLimit = oppLimitCents / 100;
        s.pair.oppPostedLimit = oppLimit;
        s.pair.restingProceeds = 0;

        const oppSigned = await this.pipeline!.signLimit('opp', {
          side: 'BUY', tokenID: oppToken, price: oppLimit, size: sizeShares,
        });
        // Post the opp BUY. Wrapped so a post failure after the FAK fill leaves
        // the (real) main position intact for the tracker to reconcile.
        try {
          const oppResp = await this.engine.clob!.postOrder(oppSigned, OrderType.GTC);
          s.pair.oppOrderID = String(oppResp.orderID ?? '');
          this.engine.log('strategy',
            `Real opp BUY ${(a.mainSide === 'up' ? 'DOWN' : 'UP')} @ ${oppLimit.toFixed(4)} ` +
            `posted (orderID ${s.pair.oppOrderID!.slice(-8)})`);
        } catch (e) {
          this.engine.log('strategy',
            `Real opp BUY post FAILED: ${e instanceof Error ? e.message : String(e)} — ` +
            `pair remains unhedged; manual intervention may be required`, 'error');
        }
        this.engine.broadcastStrategyState();
      } catch (e) {
        this.engine.log('strategy',
          `Real BuyPair: post-FAK signing/posting FAILED: ${e instanceof Error ? e.message : String(e)}. ` +
          `Main shares (${sizeShares.toFixed(2)}) are HELD on the CLOB; pair state is partial. ` +
          `Real-fill-tracker may reconcile via positions; otherwise manual cleanup required.`, 'error');
        this.pipeline?.clear();
        this.pipeline = null;
      }
    } finally {
      this.engine.inFlight.delete('pair');
    }
  }
}
