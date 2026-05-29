import { ClobClient } from '@polymarket/clob-client-v2';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
  STRAT_CFG, STRAT_FEE_RATE,
} from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/ (tsx) and dist/ (compiled) sit one level under ts-server/, so
// `../logs` always lands at ts-server/logs.
const LOG_DIR = resolve(__dirname, '../logs');
import type { BtcMarket, Position, OpenOrder, PaperPair } from './models.js';
import type { EngineStateForStrategy, Action } from './strategy.js';
import { SubscriberQueue } from './util/pubsub.js';
import { makeDeferred, type Deferred } from './util/deferred.js';
import {
  toWireMarket, toWirePosition, toWireOpenOrder, mapToObj, mapToEntries,
  type WireEvent, type WireLogEntry, type WireEngineState, type WireStrategy,
  type WireTrade,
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
    paperPair: null,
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

  // Paper-fill latency dispatch dedupe (single-pair invariant)
  readonly inFlight: Map<'pair', Action> = new Map();

  // Warmup gate: bot won't trade for the first WARMUP_SECONDS after start.
  // Lets the order book, target price, and price history populate first.
  // The log fires once per warmup period so we don't spam every blocked signal.
  static readonly WARMUP_SECONDS = 300;
  private warmupLogged = false;

  // Daily log file rollover. We track the path of the file we're currently
  // appending to and re-resolve it when the local-date string flips.
  private logFilePath: string | null = null;
  private logFileDate = '';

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
    const d = new Date(ts * 1000);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    const line = `[${hh}:${mm}:${ss}] ${source.padStart(9)}  ${msg}\n`;
    process.stdout.write(line);
    this.writeLogLine(d, line);
    this.broadcast({ type: 'log', ts, data: entry });
  }

  /**
   * Append a line to the per-date log file under ts-server/logs/. Rolls over
   * to a new file at local-midnight (next log after midnight opens YYYY-MM-DD.log
   * for the new day). Uses appendFileSync so writes hit disk immediately —
   * matters because WriteStream's 16KB buffer would otherwise hold low-rate
   * log output for minutes, breaking `tail -f` and crash-recovery.
   *
   * All filesystem errors are swallowed so a failed write never crashes the
   * engine — stdout is the source of truth either way. Disabled under vitest
   * so unit tests don't pollute the logs directory.
   */
  private writeLogLine(d: Date, line: string): void {
    if (process.env.VITEST) return;
    const dateStr =
      `${d.getFullYear()}-` +
      `${String(d.getMonth() + 1).padStart(2, '0')}-` +
      `${String(d.getDate()).padStart(2, '0')}`;
    if (dateStr !== this.logFileDate) {
      try {
        if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });
        this.logFilePath = resolve(LOG_DIR, `${dateStr}.log`);
        this.logFileDate = dateStr;
      } catch {
        this.logFilePath = null;
        return;
      }
    }
    if (this.logFilePath) {
      try { appendFileSync(this.logFilePath, line); } catch { /* swallow */ }
    }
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
    this.log('engine', `BotEngine started at ${this.startedAt}`);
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
    // No log-stream to close — appendFileSync handles its own fd lifecycle.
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
      paper_pair: s.paperPair === null ? null : {
        main_side: s.paperPair.mainSide,
        main_entry_price: s.paperPair.mainEntryPrice,
        opp_entry_price: s.paperPair.oppEntryPrice,
        size_shares: s.paperPair.sizeShares,
        entry_ts: s.paperPair.entryTs,
        trigger: s.paperPair.trigger,
        main_exit: s.paperPair.mainExit === null ? null : {
          sell_price:     s.paperPair.mainExit.sellPrice,
          proceeds:       s.paperPair.mainExit.proceeds,
          opp_buy_limit:  s.paperPair.mainExit.oppBuyLimit,
          opp_sell_limit: s.paperPair.mainExit.oppSellLimit,
          ts:             s.paperPair.mainExit.ts,
        },
      },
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
    if (price !== prev) {
      this.state.last10Prices.unshift(price);
      if (this.state.last10Prices.length > 11) this.state.last10Prices.pop();
    }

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

    // Try to fill the opp leg first — opp ask only drops to oppLimit AFTER
    // the market has reacted to the main entry, so it almost never fills at
    // the moment of BuyPair dispatch. Polling here on every book update lets
    // a resting opp limit fire whenever the book offers it. Filling before
    // checkPaperExits means a fresh hedge is in place if an emergency or
    // profit exit fires on the same tick.
    this.tryFillPendingOpp();

    // After an emergency exit on main, the opp leg unwinds as a resting limit
    // sell at hedgeEmergencyOpp. Poll the opp bid here.
    this.tryFillPendingOppSell();

    // Exits react to book updates here rather than waiting for the next BTC
    // tick to wake the strategy worker — more responsive when the OB moves
    // faster than the spot feed. Dedupe via inFlight prevents repeat dispatch.
    this.checkPaperExits();
  }

  /**
   * If a pair is open but its opp leg never filled (oppEntryPrice === null),
   * check whether the opp best-ask has dropped to ≤ oppLimit and fill at the
   * limit price if so. Called from flushOrderBook on every book update. Idempotent
   * via the early-return check on oppEntryPrice.
   */
  private tryFillPendingOpp(): void {
    const p = this.state.paperPair;
    if (p === null) return;
    if (p.oppEntryPrice !== null) return;

    const oppAsks = p.mainSide === 'up' ? this.state.downAsks : this.state.upAsks;
    if (oppAsks.size === 0) return;

    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    // Pick the active opp-buy limit. Before emergency: cheap entry-time limit
    // derived from hedgeOffset. After emergency (recovery): mainExit.oppBuyLimit.
    let oppLimit: number;
    let isRecovery = false;
    if (p.mainExit !== null) {
      if (p.mainExit.oppBuyLimit === null) return;   // opp was already bought; nothing to do
      oppLimit  = p.mainExit.oppBuyLimit;
      isRecovery = true;
    } else {
      const oppLimitCents = 99 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeOffset;
      oppLimit = clamp(oppLimitCents, 1, 99) / 100;
    }

    const bestAskOpp = minKey(oppAsks);
    if (bestAskOpp > oppLimit) return;

    const oppCost = p.sizeShares * oppLimit;
    const oppFee  = this.takerFee(p.sizeShares, oppLimit);
    this.state.paperBalance -= (oppCost + oppFee);
    this.state.paperPair = { ...p, oppEntryPrice: oppLimit };

    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    const oppSideUpper = oppSide.toUpperCase();
    if (isRecovery) {
      const heldFor = (Date.now() / 1000) - (p.mainExit as NonNullable<typeof p.mainExit>).ts;
      this.log('strategy',
        `Paper opp recovery buy ${oppSideUpper} @ ${oppLimit.toFixed(4)} ` +
        `size ${p.sizeShares.toFixed(2)}sh fee $${oppFee.toFixed(4)} ` +
        `(${heldFor.toFixed(1)}s after main emergency) bal $${this.state.paperBalance.toFixed(2)}`);
    } else {
      const heldFor = (Date.now() / 1000) - p.entryTs;
      this.log('strategy',
        `Paper BuyPair opp leg filled ${oppSideUpper} @ ${oppLimit.toFixed(4)} ` +
        `size ${p.sizeShares.toFixed(2)}sh fee $${oppFee.toFixed(4)} ` +
        `(${heldFor.toFixed(1)}s after main entry) bal $${this.state.paperBalance.toFixed(2)}`);
    }
    this.broadcastTrade(oppSide, 'buy', oppLimit, isRecovery ? 'recovery-buy' : 'opp');
    this.broadcastStrategyState();
  }

  /**
   * After an emergency exit on the main leg, the opp leg unwinds as a resting
   * limit sell at hedgeEmergencyOpp (default 0.57). Poll the opp bid; when it
   * reaches the limit, fill the opp sell at the limit price and close the pair.
   * Synchronous (no latency) — mirrors the limit-order semantics of
   * tryFillPendingOpp on the buy side.
   */
  private tryFillPendingOppSell(): void {
    const p = this.state.paperPair;
    if (p === null) return;
    if (p.mainExit === null) return;        // pair is fully open, not half-closed
    if (p.oppEntryPrice === null) return;   // defensive — shouldn't happen here

    const oppBids = p.mainSide === 'up' ? this.state.downBids : this.state.upBids;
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
    const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
    const totalProceeds = p.mainExit.proceeds + oppProceeds;
    const pnl = totalProceeds - totalCost;

    this.state.paperBalance     += oppProceeds;
    this.state.paperRealizedPnl += pnl;
    this.state.paperPair = null;

    const heldFor = (Date.now() / 1000) - p.mainExit.ts;
    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    const sign = pnl >= 0 ? '+' : '';
    const cum = this.state.paperRealizedPnl;
    const cumSign = cum >= 0 ? '+' : '';
    this.log('strategy',
      `Paper opp leg sold ${oppSide.toUpperCase()} @ ${sellLimit.toFixed(4)} ` +
      `(${heldFor.toFixed(1)}s after main emergency) fee $${oppFee.toFixed(4)} ` +
      `pair PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
      `bal $${this.state.paperBalance.toFixed(2)}`);
    this.broadcastTrade(oppSide, 'sell', sellLimit, 'opp-exit');
    this.broadcastStrategyState();
  }

  /**
   * Dispatch profit-exit or emergency-exit when the main-side best-bid crosses
   * the configured thresholds. Triggered from flushOrderBook so exits react on
   * order-book updates instead of waiting for the next BTC tick. Resolution
   * payouts are dispatched separately from onMarketRotation. Skipped when the
   * pair is already half-closed (main was emergency-sold; opp polling handles
   * the rest).
   */
  private checkPaperExits(): void {
    const s = this.state;
    if (s.market === null) return;
    if (s.paperPair === null) return;
    if (s.paperPair.mainExit !== null) return;   // half-closed, opp polling owns it

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const p = s.paperPair;
    const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
    if (mainBids.size === 0) return;

    const bestMainBid   = maxKey(mainBids);
    const sellMainLimit = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
    const emergencyMain = STRAT_CFG.hedgeEmergencyMain / 100;

    if (bestMainBid >= sellMainLimit) {
      this.applyPaperAction({ kind: 'SellPair', reason: 'profit' });
    } else if (bestMainBid <= emergencyMain) {
      this.applyPaperAction({ kind: 'SellPair', reason: 'emergency' });
    }
  }

  broadcastStrategyState(): void {
    const p = this.state.paperPair;
    this.broadcast({
      type: 'strategy',
      ts: Date.now() / 1000,
      data: {
        enabled: STRAT_ENABLED,
        size_usd: STRAT_SIZE_USD,
        latency_ms: STRAT_LATENCY_MS,
        balance: this.state.paperBalance,
        realized_pnl: this.state.paperRealizedPnl,
        paper_pair: p === null ? null : {
          main_side: p.mainSide,
          main_entry_price: p.mainEntryPrice,
          opp_entry_price: p.oppEntryPrice,
          size_shares: p.sizeShares,
          entry_ts: p.entryTs,
          trigger: p.trigger,
          main_exit: p.mainExit === null ? null : {
            sell_price:     p.mainExit.sellPrice,
            proceeds:       p.mainExit.proceeds,
            opp_buy_limit:  p.mainExit.oppBuyLimit,
            opp_sell_limit: p.mainExit.oppSellLimit,
            ts:             p.mainExit.ts,
          },
        },
      },
    });
  }

  /**
   * Per-fill trade marker. Distinct from `log` and `strategy` events: this is
   * a point-in-time record of one leg's fill (or settlement payout) and gets
   * rendered as a chart marker on the frontend.
   */
  private broadcastTrade(side: 'up' | 'down', kind: 'buy' | 'sell', price: number, label: string): void {
    const t: WireTrade = { side, kind, price, label };
    this.broadcast({ type: 'trade', ts: Date.now() / 1000, data: t });
  }

  applyPaperAction(a: Action): void {
    // Warmup gate: block every trade path for the first WARMUP_SECONDS after
    // start. Skipped when startedAt is 0 (engine never started, e.g. unit
    // tests that drive applyPaperAction directly).
    if (this.startedAt > 0 && this.uptimeSeconds < BotEngine.WARMUP_SECONDS) {
      if (!this.warmupLogged) {
        this.warmupLogged = true;
        this.log('strategy',
          `Warmup active: trades blocked for first ${BotEngine.WARMUP_SECONDS}s ` +
          `(${this.uptimeSeconds.toFixed(0)}s elapsed)`,
          'warn');
      }
      return;
    }

    // Single-pair invariant: at most one BuyPair OR SellPair in flight.
    if (this.inFlight.has('pair')) return;

    if (a.kind === 'BuyPair') {
      // Worst-case bound: two legs at STRAT_SIZE_USD notional each + fees.
      // takerFee = shares × rate × p × (1−p) ≤ shares × rate × 0.25 ≤
      // (size/p) × rate × 0.25, which is capped by size × rate at p=0.5.
      // Use 2 × size × (1 + rate) as a conservative bound.
      const maxEntryCost = STRAT_SIZE_USD * 2 * (1 + STRAT_FEE_RATE);
      if (this.state.paperBalance < maxEntryCost) {
        this.log('strategy',
          `Paper BuyPair skipped: balance $${this.state.paperBalance.toFixed(2)} < ` +
          `bound $${maxEntryCost.toFixed(2)} [${a.trigger}]`,
          'warn');
        return;
      }
    }

    this.inFlight.set('pair', a);
    setTimeout(() => {
      try {
        if (this.stopped) return;
        this.doPaperFill(a);
      } finally {
        this.inFlight.delete('pair');
      }
    }, STRAT_LATENCY_MS);
  }

  /**
   * Polymarket taker fee: fee = shares × rate × p × (1 − p).
   * Same formula for buys and sells; the only difference is which p is used
   * (entry price on buy, exit price on sell).
   */
  private takerFee(shares: number, p: number): number {
    return shares * STRAT_FEE_RATE * p * (1 - p);
  }

  doPaperFill(a: Action): void {
    const now = Date.now() / 1000;
    const minKey = (m: Map<number, number>) => {
      let r = Infinity; for (const k of m.keys()) if (k < r) r = k; return r;
    };
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    if (a.kind === 'BuyPair') {
      const mainAsks = a.mainSide === 'up' ? this.state.upAsks : this.state.downAsks;
      if (mainAsks.size === 0) {
        this.log('strategy',
          `Paper BuyPair rejected: no ${a.mainSide.toUpperCase()} asks ` +
          `(${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.trigger}]`,
          'warn');
        return;
      }
      const bestAskMain = minKey(mainAsks);
      if (bestAskMain > STRAT_CFG.maxEntryPrice) {
        this.log('strategy',
          `Paper BuyPair rejected: ${a.mainSide.toUpperCase()} ask drifted to ${bestAskMain.toFixed(4)} > ` +
          `max ${STRAT_CFG.maxEntryPrice.toFixed(2)} during latency [${a.trigger}]`,
          'warn');
        return;
      }
      const mainEntryPrice = bestAskMain;
      const sizeShares     = STRAT_SIZE_USD / mainEntryPrice;
      const mainFee        = this.takerFee(sizeShares, mainEntryPrice);

      // Opp leg starts pending. The book hasn't reacted to our main entry yet,
      // so opp best-ask is still near its natural inverse and a limit at
      // 99 − main − offset cents will never fill on this tick. tryFillPendingOpp
      // (called from flushOrderBook on every book update) handles the fill once
      // the market moves and opp ask drops to ≤ oppLimit.
      this.state.paperBalance -= (STRAT_SIZE_USD + mainFee);
      this.state.paperPair = {
        mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
        sizeShares, entryTs: now, trigger: a.trigger,
        mainExit: null,
      };
      this.log('strategy',
        `Paper BuyPair main ${a.mainSide.toUpperCase()} @ ${mainEntryPrice.toFixed(4)} ` +
        `size ${sizeShares.toFixed(2)}sh fee $${mainFee.toFixed(4)} (opp pending) ` +
        `[${a.trigger}] bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastTrade(a.mainSide, 'buy', mainEntryPrice, 'main');
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellPair') {
      const p = this.state.paperPair;
      if (p === null) return;

      if (a.reason === 'resolution') {
        const ref = this.state.chainlinkPrice > 0 ? this.state.chainlinkPrice : this.state.btcPrice;
        const upWon  = ref > this.state.targetPrice;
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
        const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
        // Total proceeds = main exit (if half-closed) + resolution payouts.
        const totalProceeds = (halfClosed ? (p.mainExit as NonNullable<typeof p.mainExit>).proceeds : 0) + settlementProceeds;
        const pnl = totalProceeds - totalCost;

        this.state.paperBalance     += settlementProceeds;
        this.state.paperRealizedPnl += pnl;
        this.state.paperPair = null;
        const sign = pnl >= 0 ? '+' : '';
        const cum = this.state.paperRealizedPnl;
        const cumSign = cum >= 0 ? '+' : '';
        const tag = halfClosed ? 'resolution after emergency' : 'resolution';
        this.log('strategy',
          `Paper SellPair [${tag}] main ${p.mainSide.toUpperCase()} ${mainWon ? 'WON' : 'LOST'} ` +
          `(ref ${ref.toFixed(2)} vs target ${this.state.targetPrice.toFixed(2)}) ` +
          `proceeds $${totalProceeds.toFixed(2)} cost $${totalCost.toFixed(2)} ` +
          `PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
          `bal $${this.state.paperBalance.toFixed(2)}`);
        // Settlement markers for each leg still held at resolution. Main only
        // gets a marker if it wasn't already emergency-sold (halfClosed=false).
        if (!halfClosed) {
          this.broadcastTrade(p.mainSide, 'sell', mainWon ? 1 : 0, 'resolution');
        }
        if (oppHeld) {
          const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
          this.broadcastTrade(oppSide, 'sell', oppWon ? 1 : 0, 'resolution');
        }
        this.broadcastStrategyState();
        return;
      }

      if (a.reason === 'emergency') {
        // Sell main immediately at the emergency limit. Two sub-cases for the
        // opp leg:
        //   1) Opp was already bought at entry-time oppLimit: half-close the
        //      pair, set an opp-sell limit at hedgeEmergencyOpp (0.57). The
        //      opp leg unwinds via tryFillPendingOppSell.
        //   2) Opp was never bought (entry-time limit at oppLimit never crossed):
        //      enter "recovery" — half-close the pair with both an opp-buy
        //      limit at hedgeRecoveryOppBuy (0.47) AND an opp-sell limit at
        //      hedgeRecoveryOppSell (0.52). tryFillPendingOpp will buy the
        //      recovery opp if the book crosses, then tryFillPendingOppSell
        //      will sell it.
        const mainSellPrice = STRAT_CFG.hedgeEmergencyMain / 100;
        const mainGross     = p.sizeShares * mainSellPrice;
        const mainFee       = this.takerFee(p.sizeShares, mainSellPrice);
        const mainProceeds  = mainGross - mainFee;

        const oppHeld = p.oppEntryPrice !== null;
        this.state.paperBalance += mainProceeds;

        const oppSide = p.mainSide === 'up' ? 'DOWN' : 'UP';
        if (oppHeld) {
          // Case 1: already-held opp → standard half-close.
          const oppSellLimit = STRAT_CFG.hedgeEmergencyOpp / 100;
          this.state.paperPair = {
            ...p,
            mainExit: {
              sellPrice:    mainSellPrice,
              proceeds:     mainProceeds,
              oppBuyLimit:  null,
              oppSellLimit,
              ts:           now,
            },
          };
          this.log('strategy',
            `Paper SellPair [emergency] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
            `fee $${mainFee.toFixed(4)} proceeds $${mainProceeds.toFixed(2)} — ` +
            `opp ${oppSide} pending sell @ ${oppSellLimit.toFixed(4)} ` +
            `bal $${this.state.paperBalance.toFixed(2)}`);
        } else {
          // Case 2: opp never bought → recovery. Set buy AND sell limits.
          const oppBuyLimit  = STRAT_CFG.hedgeRecoveryOppBuy  / 100;
          const oppSellLimit = STRAT_CFG.hedgeRecoveryOppSell / 100;
          this.state.paperPair = {
            ...p,
            mainExit: {
              sellPrice:    mainSellPrice,
              proceeds:     mainProceeds,
              oppBuyLimit,
              oppSellLimit,
              ts:           now,
            },
          };
          this.log('strategy',
            `Paper SellPair [emergency-recovery] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
            `fee $${mainFee.toFixed(4)} proceeds $${mainProceeds.toFixed(2)} — ` +
            `opp ${oppSide} pending buy @ ${oppBuyLimit.toFixed(4)} ` +
            `then sell @ ${oppSellLimit.toFixed(4)} ` +
            `bal $${this.state.paperBalance.toFixed(2)}`);
        }
        this.broadcastTrade(p.mainSide, 'sell', mainSellPrice, 'emergency');
        this.broadcastStrategyState();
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
      const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
      const pnl = proceeds - totalCost;

      this.state.paperBalance     += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperPair = null;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      const oppLogPart = oppHeld
        ? `+ opp @ ${oppSellPrice.toFixed(4)} fee $${oppFee.toFixed(4)}`
        : '(no opp)';
      this.log('strategy',
        `Paper SellPair [profit] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
        `fee $${mainFee.toFixed(4)} ${oppLogPart} ` +
        `proceeds $${proceeds.toFixed(2)} PnL ${sign}$${pnl.toFixed(2)} ` +
        `cum ${cumSign}$${cum.toFixed(2)} bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastTrade(p.mainSide, 'sell', mainSellPrice, 'profit');
      if (oppHeld) {
        const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
        this.broadcastTrade(oppSide, 'sell', oppSellPrice, 'profit-opp');
      }
      this.broadcastStrategyState();
      return;
    }
  }

  async onMarketRotation(market: BtcMarket): Promise<void> {
    // Flush held paper positions at the current best bid (held-to-resolution
    // simulation). Sync — no latency wait — because by rotation time the
    // market has already resolved.
    if (this.state.paperPair !== null) {
      this.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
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
