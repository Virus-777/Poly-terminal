import type { BotEngine, EngineState } from './engine.js';
import type { Action } from './strategy.js';
import type { IExecutor } from './executor.js';
import { OrderPipeline } from './order-pipeline.js';
import { OrderType } from '@polymarket/clob-client-v2';
import { STRAT_CFG } from './config.js';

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

  private async sellPair(
    a: Extract<Action, { kind: 'SellPair' }>,
  ): Promise<void> {
    const s = this.engine.state;
    const p = s.pair;
    if (p === null) return;

    if (a.reason === 'resolution') {
      const ref = s.chainlinkPrice > 0 ? s.chainlinkPrice : s.btcPrice;
      const upWon = ref > s.targetPrice;
      const mainWon = (p.mainSide === 'up') === upWon;
      const oppHeld = p.oppEntryPrice !== null;
      const halfClosed = p.mainExit !== null;
      const mainPayout = (!halfClosed && mainWon) ? p.sizeShares : 0;
      const oppWon = oppHeld && !mainWon;
      const oppPayout = oppWon ? p.sizeShares : 0;
      const settlementProceeds = mainPayout + oppPayout;
      // Real-mode PnL recomputed against the actual main fill; no taker fee
      // model here (real fees come out of SDK balance directly).
      const totalCost = p.mainEntryPrice * p.sizeShares + (oppHeld
        ? (p.oppEntryPrice as number) * p.sizeShares : 0);
      const totalProceeds = (halfClosed ? (p.mainExit as NonNullable<typeof p.mainExit>).proceeds : 0) + settlementProceeds;
      const pnl = totalProceeds - totalCost;
      s.realRealizedPnl += pnl;
      s.lastProfitExitTs = pnl > 0 ? Date.now() / 1000 : s.lastProfitExitTs;
      this.engine.recordPnlPoint();
      this.engine.log('strategy',
        `Real resolution: main ${mainWon ? 'WON' : 'LOST'} ref ${ref.toFixed(2)} vs ` +
        `target ${s.targetPrice.toFixed(2)} pnl ${(pnl >= 0 ? '+' : '')}$${pnl.toFixed(2)} ` +
        `cum $${s.realRealizedPnl.toFixed(2)}`);
      if (!halfClosed) {
        this.engine.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
      }
      if (oppHeld) {
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        this.engine.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
      }
      s.pair = null;
      if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
      this.engine.broadcastStrategyState();
      return;
    }

    if (a.reason === 'profit') {
      // Idempotent: if we already have a live profit order, don't repost.
      // The CLOB has the shares locked in the existing orders; subsequent
      // posts would be rejected with "not enough balance" and spam the API.
      const alreadyPosted =
        (p.profitMainOrderID && p.profitMainOrderID.length > 0) ||
        (p.profitOppOrderID && p.profitOppOrderID.length > 0);
      if (alreadyPosted) {
        if (!p.profitExitLoggedSkip) {
          this.engine.log('strategy',
            `Real profit exit: already posted (main=${p.profitMainOrderID?.slice(-8) ?? '-'} ` +
            `opp=${p.profitOppOrderID?.slice(-8) ?? '-'}); waiting for tracker`);
          p.profitExitLoggedSkip = true;
        }
        return;
      }
      if (this.pipeline === null) {
        this.engine.log('strategy', 'Real profit exit: pipeline empty — pair was not real-entered', 'warn');
        return;
      }
      const profitOpp = this.pipeline.getSigned('profitOpp');
      const oppHeld = p.oppEntryPrice !== null;
      
      this.engine.inFlight.set('pair', a);
      try {
        const batch = [{ order: profitOpp, orderType: OrderType.GTC }];
        try {
          const resp = await this.engine.clob!.postOrders(batch as any);
          this.engine.log('strategy',
            `Real profit exit posted: ${oppHeld ? 'main+opp' : 'main only'} ` +
            `(resp ${JSON.stringify(resp).slice(0, 300)})`);
          // Capture orderIDs so real-fill-tracker can observe these limits.
          this.captureProfitOrderIDs(p, resp, oppHeld);
          // pair state stays until real-fill-tracker observes the fills.
        } catch (e) {
          this.engine.log('strategy',
            `Real profit exit FAILED: ${e instanceof Error ? e.message : String(e)}. ` +
            `Position still held; checkExits will retry on next book flush.`, 'error');
          // Don't clear pipeline — the next attempt reuses the same pre-signed orders.
        }
      } finally {
        this.engine.inFlight.delete('pair');
      }
      return;
    }

    if (a.reason === 'emergency') {
      this.engine.inFlight.set('pair', a);
      try {
        const oppHeld = p.oppEntryPrice !== null;
        const mainSellCents = oppHeld
          ? STRAT_CFG.hedgeEmergencyMain
          : STRAT_CFG.unhedgedEmergencyMain;
        const mainSellPrice = mainSellCents / 100;
        const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
        let bestBid = 0;
        for (const k of mainBids.keys()) if (k > bestBid) bestBid = k;
        // FAK SELL: price is the MINIMUM acceptable price (lower = more permissive).
        // We want fills from mainSellPrice down to bestBid - 0.02, so use Math.min (C4 fix).
        const sellCap = Math.min(mainSellPrice, bestBid > 0 ? bestBid - 0.02 : mainSellPrice);
        const mainToken = p.mainSide === 'up' ? s.market!.upToken : s.market!.downToken;

        const preEmergencyMain = oppHeld && this.pipeline
          ? this.pipeline.getSigned('emergencyMain')
          : null;
        let mainResp: any;
        try {
          if (preEmergencyMain) {
            mainResp = await this.engine.clob!.postOrder(preEmergencyMain, OrderType.FAK);
          } else {
            const freshMain = await this.engine.clob!.createMarketOrder({
              tokenID: mainToken, price: sellCap, amount: p.sizeShares, side: 'SELL' as any,
              orderType: OrderType.FAK,
            } as any);
            mainResp = await this.engine.clob!.postOrder(freshMain, OrderType.FAK);
          }
        } catch (e) {
          this.engine.log('strategy',
            `Real emergency main FAK FAILED: ${e instanceof Error ? e.message : String(e)}. ` +
            `Pair untouched; will retry on next signal.`, 'error');
          return;
        }

        const filledShares = Number(mainResp.makingAmount ?? 0);
        const proceeds = Number(mainResp.takingAmount ?? 0);

        // C3: If FAK returned 0 fill, do NOT corrupt pair state. Leave it
        // untouched so the next emergency signal can retry.
        if (filledShares <= 0) {
          this.engine.log('strategy',
            `Real emergency main ${p.mainSide.toUpperCase()} FAK returned 0 fill ` +
            `(cap ${sellCap.toFixed(4)}); pair untouched, will retry on next signal`,
            'warn');
          return;
        }

        const actualSellPrice = proceeds / filledShares;
        p.mainExit = {
          sellPrice: actualSellPrice,
          proceeds,
          oppSellLimit: STRAT_CFG.hedgeEmergencyOpp / 100,
          ts: Date.now() / 1000,
        };
        p.mainEmergencyOrderID = String(mainResp.orderID ?? '');
        this.engine.log('strategy',
          `Real emergency main ${p.mainSide.toUpperCase()} sold ${filledShares.toFixed(2)}sh ` +
          `@ ${actualSellPrice.toFixed(4)} proceeds $${proceeds.toFixed(2)} ` +
          `orderID ${p.mainEmergencyOrderID.slice(-8)}`);
        this.engine.broadcastTrade(p.mainSide, 'sell', actualSellPrice, 'emergency');

        if (oppHeld && this.pipeline) {
          const emergencyOpp = this.pipeline.getSigned('emergencyOpp');
          if (emergencyOpp) {
            try {
              const oppResp = await this.engine.clob!.postOrder(emergencyOpp, OrderType.GTC);
              p.emergencyOppOrderID = String(oppResp.orderID ?? '');
            } catch (e) {
              this.engine.log('strategy',
                `Real emergency opp post FAILED: ${e instanceof Error ? e.message : String(e)}. ` +
                `Main already sold; opp leg unhedged.`, 'error');
            }
          }
        } else if (!oppHeld) {
          // No opp held — pair closes outright, realize PnL.
          const cost = p.mainEntryPrice * p.sizeShares;
          const pnl = proceeds - cost;
          s.realRealizedPnl += pnl;
          this.engine.recordPnlPoint();
          s.pair = null;
          if (this.pipeline) { this.pipeline.clear(); this.pipeline = null; }
        }
        this.engine.broadcastStrategyState();
      } finally {
        this.engine.inFlight.delete('pair');
      }
      return;
    }
  }

  onOrderBookFlush(): void {
    // Real-mode fills are observed by the worker, not on book updates.
  }

  private captureProfitOrderIDs(
    p: NonNullable<EngineState['pair']>,
    resp: any,
    oppHeldAtPost: boolean,
  ): void {
    try {
      const items: any[] = Array.isArray(resp)
        ? resp
        : Array.isArray(resp?.orderIDs)
          ? resp.orderIDs.map((id: string) => ({ orderID: id, errorMsg: '' }))
          : Array.isArray(resp?.orders)
            ? resp.orders
            : [];
      if (items.length === 0) {
        this.engine.log('strategy',
          `Real profit exit: orderID extraction got empty/unknown response shape ` +
          `${JSON.stringify(resp).slice(0, 200)}`, 'warn');
        return;
      }

      const capture = (key: 'profitMainOrderID' | 'profitOppOrderID', item: any) => {
        const oid = String(item?.orderID ?? '').trim();
        const err = String(item?.errorMsg ?? '').trim();
        if (err !== '') {
          this.engine.log('strategy',
            `Real profit exit: ${key} REJECTED: ${err}`, 'warn');
          return;
        }
        if (oid === '') return;        // no orderID and no error — skip
        if (p[key] && p[key]!.length > 0) return;  // already captured; don't overwrite
        p[key] = oid;
      };

      capture('profitMainOrderID', items[0]);
      if (oppHeldAtPost && items[1]) capture('profitOppOrderID', items[1]);
    } catch (e) {
      this.engine.log('strategy',
        `Real profit exit orderID extraction threw: ${e instanceof Error ? e.message : String(e)}`,
        'warn');
    }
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
