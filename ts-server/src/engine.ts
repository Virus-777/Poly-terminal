import { ClobClient } from '@polymarket/clob-client-v2';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
  STRAT_CFG,
} from './config.js';
import type { BtcMarket, Position, OpenOrder, PaperPosition } from './models.js';
import type { EngineStateForStrategy, Action } from './strategy.js';
import { SubscriberQueue } from './util/pubsub.js';
import { makeDeferred, type Deferred } from './util/deferred.js';
import {
  toWireMarket, toWirePosition, toWireOpenOrder, mapToObj, mapToEntries,
  type WireEvent, type WireLogEntry, type WireEngineState, type WireStrategy,
} from './wire.js';

// ── EngineState ──────────────────────────────────────────────────────────────
export type EngineState = EngineStateForStrategy & {
  btcPrev: number;
  chainlinkPrice: number;
  chainlinkTs: number;
  spotHistory: Array<[number, number]>;
  spotConnected: boolean;
  polyConnected: boolean;
  clobAuthenticated: boolean;
  targetTs: number;
  balance: number;
  portfolioVal: number;
  positions: Position[];
  openOrders: OpenOrder[];
  paperRealizedPnl: number;
  paperBalance: number;
};

function freshState(): EngineState {
  return {
    btcPrice: 0, btcPrev: 0,
    targetPrice: 0,
    chainlinkPrice: 0, chainlinkTs: 0,
    spotHistory: [],
    spotConnected: false, polyConnected: false, clobAuthenticated: false,
    market: null, targetTs: 0,
    upBids: new Map(), upAsks: new Map(),
    downBids: new Map(), downAsks: new Map(),
    balance: -1, portfolioVal: 0,
    positions: [], openOrders: [],
    last10Prices: [],
    paperUp: null, paperDown: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    paperRealizedPnl: 0,
    paperBalance: STRAT_INITIAL_BALANCE,
  };
}

// ── TickSignal ──────────────────────────────────────────────────────────────
class TickSignal {
  private deferred = makeDeferred<void>();
  private signaled = false;
  /** Mirrors asyncio.Event.wait + clear: returns immediately if signaled, else suspends. */
  async wait(): Promise<void> {
    if (this.signaled) {
      this.signaled = false;
      return;
    }
    await this.deferred.promise;
    this.signaled = false;
    this.deferred = makeDeferred<void>();
  }
  /** Mirrors asyncio.Event.set: idempotent; latches until consumed. */
  set(): void {
    if (this.signaled) return;
    this.signaled = true;
    this.deferred.resolve();
  }
}

// ── BotEngine ───────────────────────────────────────────────────────────────
export class BotEngine {
  static readonly LOG_BUFFER_SIZE = 500;

  readonly state: EngineState = freshState();
  readonly tickSignal = new TickSignal();

  /** Public for worker access. Set after clob-init succeeds. */
  clob: ClobClient | null = null;

  private readonly subscribers: SubscriberQueue<WireEvent>[] = [];
  private readonly logBuffer: WireLogEntry[] = [];
  private startedAt = 0;
  private stopped = false;
  private workerPromises: Promise<void>[] = [];
  private aborter = new AbortController();

  // Order-book coalescer
  private obDirty = false;
  private obTimer: NodeJS.Timeout | null = null;

  // Paper-fill latency dispatch dedupe (per side)
  readonly inFlight: Map<'up' | 'down', Action> = new Map();

  get signal(): AbortSignal { return this.aborter.signal; }
  get isStopped(): boolean { return this.stopped; }
  get uptimeSeconds(): number {
    return this.startedAt ? (Date.now() / 1000) - this.startedAt : 0;
  }

  // ── Logging ────────────────────────────────────────────────────────────────
  log(source: string, msg: string, level: 'info' | 'warn' | 'error' | 'debug' = 'info'): void {
    const ts = Date.now() / 1000;
    const entry: WireLogEntry = { ts, source, level, msg };
    this.logBuffer.push(entry);
    if (this.logBuffer.length > BotEngine.LOG_BUFFER_SIZE) this.logBuffer.shift();
    const hh = String(new Date(ts * 1000).getHours()).padStart(2, '0');
    const mm = String(new Date(ts * 1000).getMinutes()).padStart(2, '0');
    const ss = String(new Date(ts * 1000).getSeconds()).padStart(2, '0');
    process.stdout.write(`[${hh}:${mm}:${ss}] ${source.padStart(9)}  ${msg}\n`);
    this.broadcast({ type: 'log', ts, data: entry });
  }

  recentLogs(): WireLogEntry[] {
    return [...this.logBuffer];
  }

  // ── Pub/sub ────────────────────────────────────────────────────────────────
  subscribe(): SubscriberQueue<WireEvent> {
    const q = new SubscriberQueue<WireEvent>(256);
    this.subscribers.push(q);
    return q;
  }

  unsubscribe(q: SubscriberQueue<WireEvent>): void {
    const i = this.subscribers.indexOf(q);
    if (i >= 0) this.subscribers.splice(i, 1);
    q.close();
  }

  broadcast(event: WireEvent): void {
    for (const q of this.subscribers) q.push(event);
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────
  async start(spawnWorkers: (engine: BotEngine, signal: AbortSignal) => Promise<void>[]): Promise<void> {
    this.startedAt = Date.now() / 1000;
    this.workerPromises = spawnWorkers(this, this.aborter.signal);
    this.log('engine', 'BotEngine started');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.aborter.abort();
    if (this.obTimer) { clearTimeout(this.obTimer); this.obTimer = null; }
    const settled = Promise.allSettled(this.workerPromises);
    const timeout = new Promise<void>((res) => setTimeout(res, 5000));
    await Promise.race([settled, timeout]);
    this.broadcast({ type: 'shutdown', ts: Date.now() / 1000, data: {} });
    this.log('engine', 'BotEngine stopped');
  }

  // ── Snapshot ───────────────────────────────────────────────────────────────
  snapshot(): WireEvent {
    const s = this.state;
    const wireState: WireEngineState = {
      btc_price: s.btcPrice, btc_prev: s.btcPrev,
      target_price: s.targetPrice,
      chainlink_price: s.chainlinkPrice, chainlink_ts: s.chainlinkTs,
      spot_history: [...s.spotHistory],
      spot_connected: s.spotConnected,
      poly_connected: s.polyConnected,
      clob_authenticated: s.clobAuthenticated,
      market: s.market ? toWireMarket(s.market) : null,
      target_ts: s.targetTs,
      up_bids:   mapToObj(s.upBids),
      up_asks:   mapToObj(s.upAsks),
      down_bids: mapToObj(s.downBids),
      down_asks: mapToObj(s.downAsks),
      balance: s.balance, portfolio_val: s.portfolioVal,
      positions: s.positions.map(toWirePosition),
      open_orders: s.openOrders.map(toWireOpenOrder),
    };
    const strategy: WireStrategy = {
      enabled: STRAT_ENABLED,
      size_usd: STRAT_SIZE_USD,
      latency_ms: STRAT_LATENCY_MS,
      balance: s.paperBalance,
      realized_pnl: s.paperRealizedPnl,
      has_paper_up:   s.paperUp   !== null,
      has_paper_down: s.paperDown !== null,
    };
    return {
      type: 'snapshot',
      ts: Date.now() / 1000,
      data: { state: wireState, logs: [...this.logBuffer], strategy },
    };
  }

  // ── Connection flags + broadcast helper ────────────────────────────────────
  setSpotConnected(ok: boolean): void {
    if (this.state.spotConnected === ok) return;
    this.state.spotConnected = ok;
    this.broadcastConnection();
  }

  setPolyConnected(ok: boolean): void {
    if (this.state.polyConnected === ok) return;
    this.state.polyConnected = ok;
    this.broadcastConnection();
  }

  setClobAuthenticated(ok: boolean): void {
    if (this.state.clobAuthenticated === ok) return;
    this.state.clobAuthenticated = ok;
    this.broadcastConnection();
  }

  private broadcastConnection(): void {
    this.broadcast({
      type: 'connection',
      ts: Date.now() / 1000,
      data: {
        spot: this.state.spotConnected,
        poly: this.state.polyConnected,
        clob: this.state.clobAuthenticated,
      },
    });
  }

  // Stubs filled in later tasks
  // Virus Checked
  onSpotTick(price: number): void {
    const prev = this.state.btcPrice || price;
    this.state.btcPrev = prev;
    this.state.btcPrice = price;

    const now = Date.now() / 1000;
    this.state.spotHistory.push([now, price]);
    const cutoff = now - 310;
    while (this.state.spotHistory.length && this.state.spotHistory[0][0] < cutoff) {
      this.state.spotHistory.shift();
    }

    // Cold-start / late-rotation fallback: lock in target_price if we've
    // crossed the boundary but didn't capture during rotation.
    if (this.state.targetPrice === 0
        && this.state.targetTs > 0
        && now >= this.state.targetTs) {
      this.capturetargetFromHistory();
    }

    // Strategy v4 state maintenance
    this.state.last10Prices.unshift(price);
    if (this.state.last10Prices.length > 11) this.state.last10Prices.pop();

    if (this.state.market !== null && this.state.targetPrice > 0) {
      const tp = this.state.targetPrice;
      const gapB = STRAT_CFG.targetGapB;
      if (price >= tp + gapB) {     // above $50 than target price
        if (this.state.btcAboveBandSince === 0) this.state.btcAboveBandSince = now;
      } else {
        this.state.btcAboveBandSince = 0;
      }

      if (price <= tp - gapB) {     // below $50 than target price
        if (this.state.btcBelowBandSince === 0) this.state.btcBelowBandSince = now;
      } else {
        this.state.btcBelowBandSince = 0;
      }
    }
    this.tickSignal.set();

    this.broadcast({
      type: 'btc_tick',
      ts: now,
      data: { price, prev },
    });
  }

  capturetargetFromHistory(): void {
    const targetTs = this.state.targetTs;
    if (!targetTs || this.state.spotHistory.length === 0) return;
    let bestP: number | null = null;
    let bestDelta = Infinity;
    for (const [ts, p] of this.state.spotHistory) {
      const d = Math.abs(ts - targetTs);
      if (d < bestDelta) { bestDelta = d; bestP = p; }
    }
    if (bestP === null) return;
    this.state.targetPrice = bestP;
    const formatted = new Intl.NumberFormat('en-US', {
      style: 'currency', currency: 'USD',
      minimumFractionDigits: 2, maximumFractionDigits: 2,
    }).format(bestP);
    this.log('market', `Target ${formatted} (Binance @ window open, delta ${bestDelta.toFixed(1)}s)`);
    this.broadcast({
      type: 'target',
      ts: Date.now() / 1000,
      data: { price: bestP },
    });
  }
  markOrderBookDirty(): void {
    this.obDirty = true;
    if (this.obTimer === null) {
      this.obTimer = setTimeout(() => this.flushOrderBook(), 100);
    }
  }

  private flushOrderBook(): void {
    this.obTimer = null;
    if (!this.obDirty) return;
    this.obDirty = false;
    const s = this.state;
    const minKey = (m: Map<number, number>) => {
      let r = 0, found = false;
      for (const k of m.keys()) { if (!found || k < r) { r = k; found = true; } }
      return found ? r : 0;
    };
    const maxKey = (m: Map<number, number>) => {
      let r = 0, found = false;
      for (const k of m.keys()) { if (!found || k > r) { r = k; found = true; } }
      return found ? r : 0;
    };

    this.broadcast({
      type: 'orderbook',
      ts: Date.now() / 1000,
      data: {
        up_bids:   mapToEntries(s.upBids),
        up_asks:   mapToEntries(s.upAsks),
        down_bids: mapToEntries(s.downBids),
        down_asks: mapToEntries(s.downAsks),
        up_buy:    minKey(s.upAsks),
        up_sell:   maxKey(s.upBids),
        down_buy:  minKey(s.downAsks),
        down_sell: maxKey(s.downBids),
      },
    });

    // Exits react to book updates here rather than waiting for the next BTC
    // tick to wake the strategy worker — more responsive when the OB moves
    // faster than the spot feed. Dedupe via inFlight prevents repeat dispatch.
    this.checkPaperExits();
  }

  /**
   * Dispatch take-profit / flush-loser exits when the order book triggers them.
   * Mirrors the take_profit and flush_loser sections of the Python strategy.
   * Take-profit and flush-loser are mutually exclusive per side (bestBid can't
   * be both >= entry+tp AND < entry), so they're checked as if/else-if.
   */
  private checkPaperExits(): void {
    const s = this.state;
    if (s.market === null) return;
    if (s.paperUp === null && s.paperDown === null) return;

    const tp = STRAT_CFG.takeProfit;
    const flushWindow = STRAT_CFG.flushWindowS;
    const tRemaining = s.market.endTs - (Date.now() / 1000);

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    if (s.paperUp !== null && s.upBids.size > 0) {
      const bestBid = maxKey(s.upBids);
      if (bestBid >= s.paperUp.entryPrice + tp) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'take_profit' });
      } else if (tRemaining <= flushWindow && bestBid < s.paperUp.entryPrice) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'flush_loser' });
      }
    }

    if (s.paperDown !== null && s.downBids.size > 0) {
      const bestBid = maxKey(s.downBids);
      if (bestBid >= s.paperDown.entryPrice + tp) {
        this.applyPaperAction({ kind: 'SellDown', reason: 'take_profit' });
      } else if (tRemaining <= flushWindow && bestBid < s.paperDown.entryPrice) {
        this.applyPaperAction({ kind: 'SellDown', reason: 'flush_loser' });
      }
    }
  }

  broadcastStrategyState(): void {
    this.broadcast({
      type: 'strategy',
      ts: Date.now() / 1000,
      data: {
        enabled: STRAT_ENABLED,
        size_usd: STRAT_SIZE_USD,
        latency_ms: STRAT_LATENCY_MS,
        balance: this.state.paperBalance,
        realized_pnl: this.state.paperRealizedPnl,
        has_paper_up:   this.state.paperUp   !== null,
        has_paper_down: this.state.paperDown !== null,
      },
    });
  }

  applyPaperAction(a: Action): void {
    const side: 'up' | 'down' =
      (a.kind === 'BuyUp' || a.kind === 'SellUp') ? 'up' : 'down';
    if (this.inFlight.has(side)) return;
    if (a.kind === 'BuyUp' || a.kind === 'BuyDown') {
      if (this.state.paperBalance < STRAT_SIZE_USD) {
        const tag = a.trigger;
        this.log('strategy',
          `Paper ${a.kind} skipped: balance $${this.state.paperBalance.toFixed(2)} < ` +
          `entry $${STRAT_SIZE_USD.toFixed(2)} [${tag}]`,
          'warn');
        return;
      }
    }
    this.logSignal(a);
    this.inFlight.set(side, a);
    setTimeout(() => {
      try {
        if (this.stopped) return;
        this.doPaperFill(a);
      } finally {
        this.inFlight.delete(side);
      }
    }, STRAT_LATENCY_MS);
  }

  private logSignal(a: Action): void {
    if (a.kind === 'BuyUp')         this.log('strategy', `Signal: BUY UP [${a.trigger}]`);
    else if (a.kind === 'BuyDown')  this.log('strategy', `Signal: BUY DOWN [${a.trigger}]`);
    else if (a.kind === 'SellUp')   this.log('strategy', `Signal: SELL UP [${a.reason}]`);
    else if (a.kind === 'SellDown') this.log('strategy', `Signal: SELL DOWN [${a.reason}]`);
  }

  doPaperFill(a: Action): void {
    const now = Date.now() / 1000;
    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    if (a.kind === 'BuyUp') {
      if (this.state.upAsks.size === 0) {
        this.log('strategy',
          `Paper BUY UP rejected: no UP asks (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAsk = minKey(this.state.upAsks);
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      this.state.paperUp = {
        side: 'up', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= STRAT_SIZE_USD;
      this.log('strategy',
        `Paper BUY UP @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)}) [${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'BuyDown') {
      if (this.state.downAsks.size === 0) {
        this.log('strategy',
          `Paper BUY DOWN rejected: no DOWN asks (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAsk = minKey(this.state.downAsks);
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      this.state.paperDown = {
        side: 'down', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= STRAT_SIZE_USD;
      this.log('strategy',
        `Paper BUY DOWN @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)}) [${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellUp') {
      const pos = this.state.paperUp;
      if (pos === null || this.state.upBids.size === 0) {
        if (pos !== null) {
          this.log('strategy',
            `Paper SELL UP rejected: no UP bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
            'warn');
        }
        return;
      }
      const bestBid = maxKey(this.state.upBids);
      const proceeds = bestBid * pos.sizeShares;
      const pnl = proceeds - STRAT_SIZE_USD;
      this.state.paperBalance += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperUp = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL UP @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellDown') {
      const pos = this.state.paperDown;
      if (pos === null || this.state.downBids.size === 0) {
        if (pos !== null) {
          this.log('strategy',
            `Paper SELL DOWN rejected: no DOWN bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
            'warn');
        }
        return;
      }
      const bestBid = maxKey(this.state.downBids);
      const proceeds = bestBid * pos.sizeShares;
      const pnl = proceeds - STRAT_SIZE_USD;
      this.state.paperBalance += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperDown = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL DOWN @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }
  }

  async onMarketRotation(market: BtcMarket): Promise<void> {
    // Flush held paper positions at the current best bid (held-to-resolution
    // simulation). Sync — no latency wait — because by rotation time the
    // market has already resolved.
    if (this.state.paperUp !== null) {
      this.doPaperFill({ kind: 'SellUp', reason: 'resolution' });
    }
    if (this.state.paperDown !== null) {
      this.doPaperFill({ kind: 'SellDown', reason: 'resolution' });
    }

    // No async mutex needed: JS event loop is single-threaded — the WS
    // workers' next handler runs only after this method's microtasks settle.
    this.state.upBids.clear();
    this.state.upAsks.clear();
    this.state.downBids.clear();
    this.state.downAsks.clear();
    this.state.targetPrice = 0;
    this.state.targetTs = market.endTs - 300;
    // spotHistory intentionally NOT cleared (chart continuity + target lookup).
    this.state.btcAboveBandSince = 0;
    this.state.btcBelowBandSince = 0;
    this.capturetargetFromHistory();
    // NOTE: Python pre-warms the SDK's per-token cache via get_clob_market_info here.
    // @polymarket/clob-client-v2 has no such method — the next getOpenOrders pays one
    // extra HTTP on rotation. Cost is negligible; skipped intentionally.
  }

  // Exposed for tests
  get _obDirty() { return this.obDirty; }
}
