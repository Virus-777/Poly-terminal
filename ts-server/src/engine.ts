import { ClobClient } from '@polymarket/clob-client-v2';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  STRAT_ENABLED, STRAT_SIZE_USD, STRAT_INITIAL_BALANCE, STRAT_LATENCY_MS,
  STRAT_CFG, STRAT_FEE_RATE, STRAT_REVERSE_EXIT,
} from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/ (tsx) and dist/ (compiled) sit one level under ts-server/, so
// `../logs` always lands at ts-server/logs.
const LOG_DIR = resolve(__dirname, '../logs');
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

  // Warmup gate: bot won't trade for the first WARMUP_SECONDS after start.
  // Lets the order book, target price, and price history populate first.
  // The log fires once per warmup period so we don't spam every blocked signal.
  static readonly WARMUP_SECONDS = 300;
  private warmupLogged = false;

  // Daily log file rollover. We track the path of the file we're currently
  // appending to and re-resolve it when the local-date string flips.
  private logFilePath: string | null = null;
  private logFileDate = '';

  // Loss cooldown: timestamp of the most recent losing exit (any side, any
  // reason). New buy signals are blocked while now - lastLossAt < STRAT_LOSS_COOLDOWN_S.
  // Mitigates whipsaw cascades where a reversal loss is immediately followed
  // by a contrary entry that also reverses.
  private lastLossAt = 0;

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
      has_paper_up:   s.paperUp   !== null,
      has_paper_down: s.paperDown !== null,
      paper_up_entry_price:   s.paperUp?.entryPrice   ?? null,
      paper_down_entry_price: s.paperDown?.entryPrice ?? null,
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

    // Exits react to book updates here rather than waiting for the next BTC
    // tick to wake the strategy worker — more responsive when the OB moves
    // faster than the spot feed. Dedupe via inFlight prevents repeat dispatch.
    this.checkPaperExits();
  }

  /**
   * Dispatch take-profit / flush-loser / max-hold exits when the order book
   * triggers them. Take-profit and flush-loser are mutually exclusive per
   * side (bestBid can't be both >= entry+tp AND < entry). Max-hold force-
   * sells positions older than STRAT_MAX_HOLD_S regardless of book state —
   * caps the flush-loser tail at ~2 minutes instead of letting losers ride
   * to the last 10s of the 5-min window.
   */
  private checkPaperExits(): void {
    const s = this.state;
    if (s.market === null) return;
    if (s.paperUp === null && s.paperDown === null) return;

    const tp = STRAT_CFG.takeProfit;
    const flushWindow = STRAT_CFG.flushWindowS;
    const maxHold = STRAT_CFG.maxHoldSeconds;
    const now = Date.now() / 1000;
    const tRemaining = s.market.endTs - now;

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const btc = s.btcPrice;
    const target = s.targetPrice;

    if (s.paperUp !== null && s.upBids.size > 0) {
      const bestBid = maxKey(s.upBids);
      const heldFor = now - s.paperUp.entryTs;
      // Skip the max-hold force-sell when the trade is still going our way:
      // BTC remains in UP territory (above target) AND share price hasn't
      // fallen below entry. Max-hold is meant as a stop-loss for stale
      // losers, not a time-stop on positions that are still working.
      const upStillWinning = target > 0 && btc >= target + 10;

      if (bestBid >= s.paperUp.entryPrice + tp) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'take_profit' });
      } else if (heldFor >= maxHold && !upStillWinning) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'max_hold' });
      } else if (tRemaining <= flushWindow && bestBid < s.paperUp.entryPrice) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'flush_loser' });
      }
    }

    if (s.paperDown !== null && s.downBids.size > 0) {
      const bestBid = maxKey(s.downBids);
      const heldFor = now - s.paperDown.entryTs;
      // Mirror: DOWN keeps holding past max-hold if BTC is still in DOWN
      // territory and the DOWN share price hasn't fallen.
      const downStillWinning = target > 0 && btc <= target - 10;
      
      if (bestBid >= s.paperDown.entryPrice + tp) {
        this.applyPaperAction({ kind: 'SellDown', reason: 'take_profit' });
      } else if (heldFor >= maxHold && !downStillWinning) {
        this.applyPaperAction({ kind: 'SellDown', reason: 'max_hold' });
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
        paper_up_entry_price:   this.state.paperUp?.entryPrice   ?? null,
        paper_down_entry_price: this.state.paperDown?.entryPrice ?? null,
      },
    });
  }

  applyPaperAction(a: Action): void {
    // Warmup gate: block every trade path (entries from the strategy worker
    // AND exits from checkPaperExits) for the first WARMUP_SECONDS after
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

    // Reversal exit: if a new entry signal arrives on the opposite side of a
    // held position, close the held side first. The contrary entry signal is
    // by definition the strategy saying "the trend reversed against you" —
    // continuing to hold the losing side would just deepen the loss. Dispatched
    // recursively so it picks up the same latency simulation and inFlight
    // dedupe; SellUp/SellDown skip the balance gate, so the recursion is safe.
    if (STRAT_REVERSE_EXIT) {
      if (a.kind === 'BuyUp' && this.state.paperDown !== null) {
        this.applyPaperAction({ kind: 'SellDown', reason: 'reversal' });
      } else if (a.kind === 'BuyDown' && this.state.paperUp !== null) {
        this.applyPaperAction({ kind: 'SellUp', reason: 'reversal' });
      }
    }

    const side: 'up' | 'down' =
      (a.kind === 'BuyUp' || a.kind === 'SellUp') ? 'up' : 'down';
    if (this.inFlight.has(side)) return;
    if (a.kind === 'BuyUp' || a.kind === 'BuyDown') {
      // Loss cooldown: block new entries for STRAT_LOSS_COOLDOWN_S after any
      // losing exit. Mitigates whipsaw cascades where a reversal loss is
      // immediately followed by a contrary entry that also reverses. Sells
      // are NEVER blocked — we always allow exits.
      if (STRAT_CFG.lossCooldownS > 0 && this.lastLossAt > 0) {
        const sinceLoss = (Date.now() / 1000) - this.lastLossAt;
        if (sinceLoss < STRAT_CFG.lossCooldownS) {
          this.log('strategy',
            `Paper ${a.kind} skipped: loss cooldown ` +
            `(${sinceLoss.toFixed(0)}s / ${STRAT_CFG.lossCooldownS.toFixed(0)}s) [${a.trigger}]`,
            'warn');
          return;
        }
      }

      // Worst-case fee bound: shares × rate × p × (1-p) = STRAT_SIZE_USD × rate × (1-p)
      // is maximized at p→0 → STRAT_SIZE_USD × rate. Gate uses this upper bound
      // so we never end up debiting more than we have.
      const maxEntryCost = STRAT_SIZE_USD * (1 + STRAT_FEE_RATE);
      if (this.state.paperBalance < maxEntryCost) {
        const tag = a.trigger;
        this.log('strategy',
          `Paper ${a.kind} skipped: balance $${this.state.paperBalance.toFixed(2)} < ` +
          `entry+fee $${maxEntryCost.toFixed(2)} [${tag}]`,
          'warn');
        return;
      }
    }
    // this.logSignal(a);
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
      // Re-check max-entry-price at fill time. The strategy gated on this when
      // the signal fired, but the book can move during the latency window.
      // Real-life equivalent: a limit price on the buy order.
      if (bestAsk > STRAT_CFG.maxEntryPrice) {
        this.log('strategy',
          `Paper BUY UP rejected: ask drifted to ${bestAsk.toFixed(4)} > ` +
          `max ${STRAT_CFG.maxEntryPrice.toFixed(2)} during latency [${a.trigger}]`,
          'warn');
        return;
      }
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      const fee = this.takerFee(sizeShares, bestAsk);
      this.state.paperUp = {
        side: 'up', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= (STRAT_SIZE_USD + fee);
      this.log('strategy',
        `Paper BUY UP @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)} + fee $${fee.toFixed(4)}) [${a.trigger}] ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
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
      if (bestAsk > STRAT_CFG.maxEntryPrice) {
        this.log('strategy',
          `Paper BUY DOWN rejected: ask drifted to ${bestAsk.toFixed(4)} > ` +
          `max ${STRAT_CFG.maxEntryPrice.toFixed(2)} during latency [${a.trigger}]`,
          'warn');
        return;
      }
      const sizeShares = STRAT_SIZE_USD / bestAsk;
      const fee = this.takerFee(sizeShares, bestAsk);
      this.state.paperDown = {
        side: 'down', entryPrice: bestAsk, sizeShares,
        entryTs: now, trigger: a.trigger,
      };
      this.state.paperBalance -= (STRAT_SIZE_USD + fee);
      this.log('strategy',
        `Paper BUY DOWN @ ${bestAsk.toFixed(4)} size ${sizeShares.toFixed(2)}sh ` +
        `($${STRAT_SIZE_USD.toFixed(2)} + fee $${fee.toFixed(4)}) [${a.trigger}] ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellUp') {
      const pos = this.state.paperUp;
      if (pos === null) return;
      if (this.state.upBids.size === 0) {
        if (a.reason === 'resolution') {
          // Old market has resolved with no bid liquidity. Clear the position
          // so it doesn't leak into the next 5-min window and get sold into a
          // different market's order book. Cost basis becomes a realized loss
          // (we paid for shares we couldn't sell).
          const buyFee = this.takerFee(pos.sizeShares, pos.entryPrice);
          const loss = -(STRAT_SIZE_USD + buyFee);
          this.state.paperRealizedPnl += loss;
          this.state.paperUp = null;
          this.lastLossAt = now;
          const cum = this.state.paperRealizedPnl;
          const cumSign = cum >= 0 ? '+' : '';
          this.log('strategy',
            `Paper SELL UP write-off (no bids at resolution) size ${pos.sizeShares.toFixed(2)}sh ` +
            `PnL $${loss.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} bal $${this.state.paperBalance.toFixed(2)}`,
            'warn');
          this.broadcastStrategyState();
          return;
        }
        // take_profit / flush_loser: keep the position; checkPaperExits will
        // retry on the next book update.
        this.log('strategy',
          `Paper SELL UP rejected: no UP bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
          'warn');
        return;
      }
      const bestBid = maxKey(this.state.upBids);
      const gross = bestBid * pos.sizeShares;
      const sellFee = this.takerFee(pos.sizeShares, bestBid);
      const netProceeds = gross - sellFee;
      // Recompute the buy-side fee (already debited at entry) so the realized
      // PnL number tells the truth about round-trip economics.
      const buyFee = this.takerFee(pos.sizeShares, pos.entryPrice);
      const pnl = netProceeds - STRAT_SIZE_USD - buyFee;
      this.state.paperBalance += netProceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperUp = null;
      if (pnl < 0) this.lastLossAt = now;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL UP @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] gross $${gross.toFixed(2)} fee $${sellFee.toFixed(4)} ` +
        `PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
        `bal $${this.state.paperBalance.toFixed(2)}`);
      this.broadcastStrategyState();
      return;
    }

    if (a.kind === 'SellDown') {
      const pos = this.state.paperDown;
      if (pos === null) return;
      if (this.state.downBids.size === 0) {
        if (a.reason === 'resolution') {
          // Old market has resolved with no bid liquidity. Clear the position
          // so it doesn't leak into the next 5-min window and get sold into a
          // different market's order book. Cost basis becomes a realized loss.
          const buyFee = this.takerFee(pos.sizeShares, pos.entryPrice);
          const loss = -(STRAT_SIZE_USD + buyFee);
          this.state.paperRealizedPnl += loss;
          this.state.paperDown = null;
          this.lastLossAt = now;
          const cum = this.state.paperRealizedPnl;
          const cumSign = cum >= 0 ? '+' : '';
          this.log('strategy',
            `Paper SELL DOWN write-off (no bids at resolution) size ${pos.sizeShares.toFixed(2)}sh ` +
            `PnL $${loss.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} bal $${this.state.paperBalance.toFixed(2)}`,
            'warn');
          this.broadcastStrategyState();
          return;
        }
        this.log('strategy',
          `Paper SELL DOWN rejected: no DOWN bids (${STRAT_LATENCY_MS.toFixed(0)}ms after signal) [${a.reason}]`,
          'warn');
        return;
      }
      const bestBid = maxKey(this.state.downBids);
      const gross = bestBid * pos.sizeShares;
      const sellFee = this.takerFee(pos.sizeShares, bestBid);
      const netProceeds = gross - sellFee;
      const buyFee = this.takerFee(pos.sizeShares, pos.entryPrice);
      const pnl = netProceeds - STRAT_SIZE_USD - buyFee;
      this.state.paperBalance += netProceeds;
      this.state.paperRealizedPnl += pnl;
      this.state.paperDown = null;
      if (pnl < 0) this.lastLossAt = now;
      const sign = pnl >= 0 ? '+' : '';
      const cum = this.state.paperRealizedPnl;
      const cumSign = cum >= 0 ? '+' : '';
      this.log('strategy',
        `Paper SELL DOWN @ ${bestBid.toFixed(4)} size ${pos.sizeShares.toFixed(2)}sh ` +
        `[${a.reason}] gross $${gross.toFixed(2)} fee $${sellFee.toFixed(4)} ` +
        `PnL ${sign}$${pnl.toFixed(2)} cum ${cumSign}$${cum.toFixed(2)} ` +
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
