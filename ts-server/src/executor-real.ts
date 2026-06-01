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
   * Opp BUY filled → upgrade from unhedged to hedged. Cancels the unhedged
   * emergency-main resting order and posts the hedged trio. Idempotent.
   */
  async onOppFilled(p: NonNullable<EngineState['pair']>): Promise<void> {
    if (p.mode !== 'real') return;
    if (this.engine.clob === null || this.pipeline === null) return;
    if (p.hedgedUpgraded) return;
    p.hedgedUpgraded = true;   // set first so a re-entrant call no-ops

    const s = this.engine.state;
    if (s.market === null) return;
    const mainToken = p.mainSide === 'up' ? s.market.upToken : s.market.downToken;
    const oppToken = p.mainSide === 'up' ? s.market.downToken : s.market.upToken;

    // 1) Cancel the unhedged emergency-main resting order.
    if (p.mainEmergencyOrderID && p.mainEmergencyOrderID.length > 0) {
      try {
        await this.engine.clob.cancelOrders([p.mainEmergencyOrderID]);
        this.engine.log('strategy',
          `Real hedge upgrade: cancelled unhedged emergency main ` +
          `(orderID ${p.mainEmergencyOrderID.slice(-8)})`);
      } catch (e) {
        this.engine.log('strategy',
          `Real hedge upgrade: cancel unhedged emergency main FAILED: ` +
          `${e instanceof Error ? e.message : String(e)}`, 'warn');
      }
      p.mainEmergencyOrderID = undefined;
    }

    // 2) Repost emergency main at the hedged price.
    const hedgedMainPrice = STRAT_CFG.hedgeEmergencyMain / 100;
    const emergencyOppPrice = STRAT_CFG.hedgeEmergencyOpp / 100;
    const sellOppCents = 5;   // profit-opp price (preserved from prior buyPair logic)
    const profitOppPrice = Math.max(0.01, Math.min(0.99, sellOppCents / 100));

    try {
      const mainSigned = await this.pipeline.signLimit('emergencyMain', {
        side: 'SELL', tokenID: mainToken, price: hedgedMainPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(mainSigned, OrderType.GTC);
      p.mainEmergencyOrderID = String(resp.orderID ?? '');
      p.mainEmergencyLimit = hedgedMainPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: repost emergency main FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    // 3) Post emergency opp.
    try {
      const oppSigned = await this.pipeline.signLimit('emergencyOpp', {
        side: 'SELL', tokenID: oppToken, price: emergencyOppPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(oppSigned, OrderType.GTC);
      p.emergencyOppOrderID = String(resp.orderID ?? '');
      p.emergencyOppLimit = emergencyOppPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: post emergency opp FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    // 4) Post profit opp.
    try {
      const profitSigned = await this.pipeline.signLimit('profitOpp', {
        side: 'SELL', tokenID: oppToken, price: profitOppPrice, size: p.sizeShares,
      });
      const resp = await this.engine.clob.postOrder(profitSigned, OrderType.GTC);
      p.profitOppOrderID = String(resp.orderID ?? '');
      p.profitOppLimit = profitOppPrice;
    } catch (e) {
      this.engine.log('strategy',
        `Real hedge upgrade: post profit opp FAILED: ` +
        `${e instanceof Error ? e.message : String(e)}`, 'error');
    }

    this.engine.log('strategy',
      `Real hedge upgrade complete: emergency main @ ${hedgedMainPrice.toFixed(4)}, ` +
      `emergency opp @ ${emergencyOppPrice.toFixed(4)}, profit opp @ ${profitOppPrice.toFixed(4)}`);
    this.engine.broadcastStrategyState();
  }

  private async sellPair(
    a: Extract<Action, { kind: 'SellPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;
    // Real pairs only ever receive 'resolution' now (rotation-driven). Reactive
    // profit/emergency exits are resting limit orders observed by the tracker.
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
    const ids = [p.mainEmergencyOrderID, p.emergencyOppOrderID, p.profitOppOrderID]
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (ids.length === 0) return;
    try {
      await this.engine.clob.cancelOrders(ids);
      this.engine.log('strategy',
        `Real: cancelled ${ids.length} resting sell order(s) [${ids.map(i => i.slice(-8)).join(',')}]`);
    } catch (e) {
      this.engine.log('strategy',
        `Real: cancelRestingSells FAILED: ${e instanceof Error ? e.message : String(e)}`, 'warn');
    }
    p.mainEmergencyOrderID = undefined;
    p.emergencyOppOrderID = undefined;
    p.profitOppOrderID = undefined;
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

      // Concurrent sign of opp BUY + the unhedged emergency-main SELL at the
      // actual entry price + actual size. Both are postable now: the opp BUY
      // needs USDC (held), the emergency main is a SELL on main shares (held
      // from the FAK fill). profit-opp / emergency-opp are SELLs on opp shares
      // we do not own yet — they post in onOppFilled once the opp BUY fills.
      try {
        const mainEntryCents = mainEntryPrice * 100;
        const oppLimitCents = Math.max(1, Math.min(99, 99 - mainEntryCents - STRAT_CFG.hedgeOffset));
        const oppLimit = oppLimitCents / 100;
        s.pair.oppPostedLimit = oppLimit;

        const emergencyMainPrice = STRAT_CFG.unhedgedEmergencyMain / 100;
        s.pair.mainEmergencyLimit = emergencyMainPrice;
        s.pair.restingProceeds = 0;

        const [oppSigned, emergencyMainSigned] = await Promise.all([
          this.pipeline!.signLimit('opp', {
            side: 'BUY', tokenID: oppToken, price: oppLimit, size: sizeShares,
          }),
          this.pipeline!.signLimit('emergencyMain', {
            side: 'SELL', tokenID: mainToken, price: emergencyMainPrice, size: sizeShares,
          }),
        ]);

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

        // Post the unhedged emergency-main resting SELL.
        try {
          const emResp = await this.engine.clob!.postOrder(emergencyMainSigned, OrderType.GTC);
          s.pair.mainEmergencyOrderID = String(emResp.orderID ?? '');
          this.engine.log('strategy',
            `Real emergency main ${a.mainSide.toUpperCase()} resting SELL @ ` +
            `${emergencyMainPrice.toFixed(4)} (unhedged) posted ` +
            `(orderID ${s.pair.mainEmergencyOrderID!.slice(-8)})`);
        } catch (e) {
          this.engine.log('strategy',
            `Real emergency main resting SELL post FAILED: ` +
            `${e instanceof Error ? e.message : String(e)}`, 'error');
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
