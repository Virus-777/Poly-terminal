import type { BotEngine } from './engine.js';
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

  constructor(private readonly engine: BotEngine) {}

  async applyAction(a: Action): Promise<void> {
    if (this.engine.clob === null) {
      this.engine.log('strategy',
        `Real ${a.kind} skipped: clob client not available`, 'warn');
      return;
    }
    if (this.engine.inFlight.has('pair')) return;
    if (a.kind === 'BuyPair') return this.buyPair(a);
    // SellPair branches go in Task 10
    return;
  }

  async onRotation(): Promise<void> {
    // Implemented in Task 10
  }

  onOrderBookFlush(): void {
    // Real-mode fills are observed by the worker, not on book updates.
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
      const oppToken  = a.mainSide === 'up' ? market.downToken : market.upToken;
      const sizeSharesEst = STRAT_CFG.sizeUsd / bestAsk;

      // Kick off main FAK signing AND emergencyOpp pre-sign concurrently.
      const [mainSigned, _ignored] = await Promise.all([
        this.pipeline.signMainFak({
          side: 'BUY', tokenID: mainToken,
          amount: STRAT_CFG.sizeUsd, price: bestAsk,
        }),
        this.pipeline.signLimit('emergencyOpp', {
          side: 'SELL', tokenID: oppToken,
          price: STRAT_CFG.hedgeEmergencyOpp / 100,
          size: sizeSharesEst,
        }),
      ]);

      // Post main FAK and read fill from the response.
      const fakResp = await this.engine.clob!.postOrder(mainSigned, OrderType.FAK);
      const makingAmount = Number(fakResp.makingAmount ?? 0);
      const takingAmount = Number(fakResp.takingAmount ?? 0);
      if (makingAmount <= 0) {
        this.engine.log('strategy',
          `Real BuyPair: main FAK ${a.mainSide.toUpperCase()} returned 0 fill — abort ` +
          `[${a.trigger}]`, 'warn');
        this.pipeline.clear();
        this.pipeline = null;
        return;
      }
      const sizeShares     = makingAmount;
      const mainEntryPrice = takingAmount / makingAmount;

      // Populate pair state. oppEntryPrice stays null until tracker confirms fill.
      s.pair = {
        mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
        sizeShares, entryTs: Date.now() / 1000, trigger: a.trigger,
        mainExit: null,
        mode: 'real',
        mainOrderID: String(fakResp.orderID ?? ''),
      };
      this.engine.log('strategy',
        `Real BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
        `size ${sizeShares.toFixed(2)}sh orderID ${s.pair.mainOrderID!.slice(-8)} ` +
        `[${a.trigger}]`);
      this.engine.broadcastTrade(a.mainSide, 'buy', mainEntryPrice, 'main');
      this.engine.broadcastStrategyState();

      // Concurrent sign of opp BUY + profit/emergency sell legs at the
      // actual entry price + actual size.
      const mainEntryCents = mainEntryPrice * 100;
      const oppLimitCents  = Math.max(1, Math.min(99,
        99 - mainEntryCents - STRAT_CFG.hedgeOffset));
      const oppLimit = oppLimitCents / 100;

      const sellMainCents = mainEntryCents + STRAT_CFG.hedgeDeltaMain;
      const inverseCents  = 100 - sellMainCents;
      const sellOppCents  = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
        ? STRAT_CFG.hedgeOppFloor
        : 100 - mainEntryCents - STRAT_CFG.hedgeDeltaOpp;

      const [oppSigned] = await Promise.all([
        this.pipeline.signLimit('opp', {
          side: 'BUY', tokenID: oppToken, price: oppLimit, size: sizeShares,
        }),
        this.pipeline.signLimit('profitMain', {
          side: 'SELL', tokenID: mainToken,
          price: sellMainCents / 100, size: sizeShares,
        }),
        this.pipeline.signLimit('profitOpp', {
          side: 'SELL', tokenID: oppToken,
          price: Math.max(0.01, Math.min(0.99, sellOppCents / 100)),
          size: sizeShares,
        }),
        // Re-sign emergencyOpp at the actual sizeShares now that we know it.
        this.pipeline.signLimit('emergencyOpp', {
          side: 'SELL', tokenID: oppToken,
          price: STRAT_CFG.hedgeEmergencyOpp / 100,
          size: sizeShares,
        }),
      ]);

      // Post the opp BUY immediately. Other limits stay in pipeline cache.
      const oppResp = await this.engine.clob!.postOrder(oppSigned, OrderType.GTC);
      s.pair.oppOrderID = String(oppResp.orderID ?? '');
      this.engine.log('strategy',
        `Real opp BUY ${(a.mainSide === 'up' ? 'DOWN' : 'UP')} @ ${oppLimit.toFixed(4)} ` +
        `posted (orderID ${s.pair.oppOrderID!.slice(-8)})`);
      this.engine.broadcastStrategyState();
    } finally {
      this.engine.inFlight.delete('pair');
    }
  }
}
