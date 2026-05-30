import { ClobClient } from '@polymarket/clob-client-v2';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRAT_INITIAL_BALANCE, STRAT_CFG, STRAT_META } from './config.js';
import { loadPersistedState, savePersistedState } from './persistence.js';
import { selectExecutor, type IExecutor } from './executor.js';
import { PaperExecutor } from './executor-paper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/ (tsx) and dist/ (compiled) sit one level under ts-server/, so
// `../logs` always lands at ts-server/logs.
const LOG_DIR = resolve(__dirname, '../logs');
import type { BtcMarket, Position, OpenOrder } from './models.js';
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
  realRealizedPnl: number;
  paperBalance: number;
  // Server-side rolling history mirrored on every connected client. Included
  // in every snapshot so refreshed/new clients see the full historical
  // picture immediately (charts don't reset to empty). Capped to bound
  // snapshot size; oldest entries trimmed first.
  //   marketHistory:   [ts, upMid, downMid] per book flush — drives the share-price chart
  //   marketRotations: ts of each market-rollover event — divider markers
  //   pnlHistory:      [ts, cumulativeRealizedPnl] per trade close — drives the PnL chart
  //   tradeEvents:     per-fill markers (buy / sell, side, price, label)
  marketHistory:   [number, number, number][];
  marketRotations: number[];
  pnlHistory:      [number, number][];
  tradeEvents:     Array<{ ts: number; side: 'up' | 'down'; kind: 'buy' | 'sell'; price: number; label: string }>;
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
    pair: null,
    btcAboveBandSince: 0, btcBelowBandSince: 0,
    paperRealizedPnl: 0,
    realRealizedPnl: 0,
    paperBalance: STRAT_INITIAL_BALANCE,
    lastProfitExitTs: 0,
    marketHistory:   [],
    marketRotations: [],
    pnlHistory:      [],
    tradeEvents:     [],
  };
}

// Caps for the rolling history kept in engine state. Snapshot ships all of
// these on connect, so they double as a snapshot-size bound.
const MARKET_HISTORY_CAP    = 7200;   // ~120 min of 1/s book flushes
const MARKET_ROTATIONS_CAP  = 200;    // ~16 h of 5-min windows
const PNL_HISTORY_CAP       = 2000;   // ~2000 closed trades
const TRADE_EVENTS_CAP      = 2000;

// Mirror of the frontend's computeMids one-sided helper. (bid+ask)/2 if both;
// else whichever side has liquidity; else 0. Caller handles complement fallback.
function oneSidedMid(bid: number, ask: number): number {
  if (bid > 0 && ask > 0) return (bid + ask) / 2;
  if (ask > 0) return ask;
  if (bid > 0) return bid;
  return 0;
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

  /** public for executor access */
  paperExecutor: PaperExecutor = new PaperExecutor(this);
  // RealExecutor is wired in start() via dynamic import to avoid circular-import
  // at module-init time. Tests override this directly.
  /** public for executor access */
  realExecutor: IExecutor = this.paperExecutor;

  private readonly subscribers: SubscriberQueue<WireEvent>[] = [];
  private readonly logBuffer: WireLogEntry[] = [];
  public startedAt = 0;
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
  public warmupLogged = false;

  // I3: Once-only warning flag — logs once when checkExits is blocked because
  // a real pair is open but clob is not authenticated.
  private checkExitsClobWarned = false;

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
  private persistTimer: NodeJS.Timeout | null = null;
  static readonly PERSIST_INTERVAL_MS = 10_000;   // flush to disk every 10s

  async start(spawnWorkers: (engine: BotEngine, signal: AbortSignal) => Promise<void>[]): Promise<void> {
    this.startedAt = Date.now() / 1000;

    // Construct executors here so the file doesn't depend on executor-real
    // at module-init time (avoids circular import vs RealExecutor → BotEngine).
    const { RealExecutor } = await import('./executor-real.js');
    this.paperExecutor = new PaperExecutor(this);
    this.realExecutor  = new RealExecutor(this);

    // Restore persisted histories + cumulative paper state so a bot restart
    // doesn't reset the charts or the running balance. Only the rolling
    // histories and cumulative PnL/balance are restored — pair, market,
    // order book, target etc. start fresh and re-populate from live events.
    const persisted = loadPersistedState();
    if (persisted) {
      this.state.marketHistory   = persisted.marketHistory;
      this.state.marketRotations = persisted.marketRotations;
      this.state.pnlHistory      = persisted.pnlHistory;
      this.state.tradeEvents     = persisted.tradeEvents;
      this.state.paperBalance    = persisted.paperBalance;
      this.state.paperRealizedPnl = persisted.paperRealizedPnl;
      this.state.lastProfitExitTs  = persisted.lastProfitExitTs ?? 0;
      this.state.realRealizedPnl   = persisted.realRealizedPnl ?? 0;
      const ageSec = Date.now() / 1000 - persisted.savedAt;
      this.log('engine',
        `Restored persisted state (saved ${ageSec.toFixed(0)}s ago): ` +
        `marketHistory=${persisted.marketHistory.length} ` +
        `marketRotations=${persisted.marketRotations.length} ` +
        `pnlHistory=${persisted.pnlHistory.length} ` +
        `tradeEvents=${persisted.tradeEvents.length} ` +
        `bal=$${persisted.paperBalance.toFixed(2)} pnl=$${persisted.paperRealizedPnl.toFixed(2)} ` +
        `realRealizedPnl=$${persisted.realRealizedPnl.toFixed(2)}`);
    }

    this.workerPromises = spawnWorkers(this, this.aborter.signal);

    // Periodic persistence — debounced auto-save. Crash between saves loses
    // up to PERSIST_INTERVAL_MS of history.
    this.persistTimer = setInterval(() => this.persistNow(), BotEngine.PERSIST_INTERVAL_MS);

    this.log('engine', `BotEngine started at ${this.startedAt}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.aborter.abort();
    if (this.obTimer) { clearTimeout(this.obTimer); this.obTimer = null; }
    if (this.persistTimer) { clearInterval(this.persistTimer); this.persistTimer = null; }
    // Final synchronous save so a graceful shutdown loses no history.
    this.persistNow();
    const settled = Promise.allSettled(this.workerPromises);
    const timeout = new Promise<void>((res) => setTimeout(res, 5000));
    await Promise.race([settled, timeout]);
    this.broadcast({ type: 'shutdown', ts: Date.now() / 1000, data: {} });
    this.log('engine', 'BotEngine stopped');
    // No log-stream to close — appendFileSync handles its own fd lifecycle.
  }

  private persistNow(): void {
    savePersistedState({
      marketHistory:    this.state.marketHistory,
      marketRotations:  this.state.marketRotations,
      pnlHistory:       this.state.pnlHistory,
      tradeEvents:      this.state.tradeEvents,
      paperBalance:     this.state.paperBalance,
      paperRealizedPnl: this.state.paperRealizedPnl,
      lastProfitExitTs: this.state.lastProfitExitTs,
      realRealizedPnl:  this.state.realRealizedPnl,
    });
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
      enabled: STRAT_CFG.enabled,
      size_usd: STRAT_CFG.sizeUsd,
      latency_ms: STRAT_CFG.latencyMs,
      mode: STRAT_CFG.paperMode ? 'paper' : 'real',
      paper_mode: STRAT_CFG.paperMode,
      paper_balance: s.paperBalance,
      paper_realized_pnl: s.paperRealizedPnl,
      real_balance: s.balance < 0 ? 0 : s.balance,
      real_realized_pnl: s.realRealizedPnl,
      pair: s.pair === null ? null : {
        main_side: s.pair.mainSide,
        main_entry_price: s.pair.mainEntryPrice,
        opp_entry_price: s.pair.oppEntryPrice,
        size_shares: s.pair.sizeShares,
        entry_ts: s.pair.entryTs,
        trigger: s.pair.trigger,
        main_exit: s.pair.mainExit === null ? null : {
          sell_price:     s.pair.mainExit.sellPrice,
          proceeds:       s.pair.mainExit.proceeds,
          opp_sell_limit: s.pair.mainExit.oppSellLimit,
          ts:             s.pair.mainExit.ts,
        },
        mode: s.pair.mode,
        main_order_id: s.pair.mainOrderID,
        opp_order_id: s.pair.oppOrderID,
        profit_main_order_id: s.pair.profitMainOrderID,
        profit_opp_order_id: s.pair.profitOppOrderID,
        emergency_opp_order_id: s.pair.emergencyOppOrderID,
        opp_posted_limit: s.pair.oppPostedLimit,
      },
    };
    return {
      type: 'snapshot',
      ts: Date.now() / 1000,
      data: {
        state: wireState,
        logs: [...this.logBuffer],
        strategy,
        strat_cfg:  { ...STRAT_CFG },
        strat_meta: STRAT_META as unknown as Record<string, unknown>,
        // Rolling histories — let refreshed clients restore charts/markers
        // without waiting for live events. Shallow-cloned so subsequent
        // server-side mutations don't leak into the snapshot.
        market_history:   this.state.marketHistory.slice(),
        market_rotations: this.state.marketRotations.slice(),
        pnl_history:      this.state.pnlHistory.slice(),
        trade_events:     this.state.tradeEvents.slice(),
      },
    };
  }

  /**
   * Broadcast a `strat_cfg` event after a live config mutation. Carries the
   * full new STRAT_CFG plus the list of keys that actually changed (frontend
   * can flash those rows in the modal).
   */
  broadcastStratCfg(changed: string[]): void {
    this.broadcast({
      type: 'strat_cfg',
      ts: Date.now() / 1000,
      data: { cfg: { ...STRAT_CFG }, changed },
    });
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

    const upBuy   = minKey(s.upAsks);
    const upSell  = maxKey(s.upBids);
    const downBuy = minKey(s.downAsks);
    const downSell = maxKey(s.downBids);
    this.broadcast({
      type: 'orderbook',
      ts: Date.now() / 1000,
      data: {
        up_bids:   mapToEntries(s.upBids),
        up_asks:   mapToEntries(s.upAsks),
        down_bids: mapToEntries(s.downBids),
        down_asks: mapToEntries(s.downAsks),
        up_buy:   upBuy,
        up_sell:  upSell,
        down_buy: downBuy,
        down_sell: downSell,
      },
    });

    // Server-side mirror of the share-price chart data. Same one-sided /
    // complement-fallback logic used in the frontend's computeMids so snapshot
    // and live-event streams produce identical points.
    const upMid   = oneSidedMid(upSell,   upBuy);
    const downMidA = oneSidedMid(downSell, downBuy);
    let upMidFinal   = upMid;
    let downMidFinal = downMidA;
    if (upMidFinal === 0 && downMidFinal > 0) upMidFinal = 1 - downMidFinal;
    if (downMidFinal === 0 && upMidFinal > 0) downMidFinal = 1 - upMidFinal;
    if (upMidFinal > 0 || downMidFinal > 0) {
      s.marketHistory.push([Date.now() / 1000, upMidFinal, downMidFinal]);
      if (s.marketHistory.length > MARKET_HISTORY_CAP) {
        s.marketHistory.splice(0, s.marketHistory.length - MARKET_HISTORY_CAP);
      }
    }

    selectExecutor(this, null).onOrderBookFlush();
    this.checkExits();  // mode-agnostic; full impl restored in Task 13
  }

  private checkExits(): void {
    const s = this.state;
    if (s.market === null) return;
    if (s.pair === null) return;
    if (s.pair.mainExit !== null) return;   // half-closed, opp polling owns it

    // I3: Real pair open but CLOB not authenticated — block exits, log once.
    if (s.pair.mode === 'real' && this.clob === null) {
      if (!this.checkExitsClobWarned) {
        this.checkExitsClobWarned = true;
        this.log('strategy',
          'Real pair open but CLOB not authenticated — blocking exits until clob is available.',
          'warn');
      }
      return;
    }
    // Reset warning flag once clob is available again.
    if (s.pair.mode !== 'real' || this.clob !== null) this.checkExitsClobWarned = false;

    // Hold-to-resolution gate: inside the last N seconds of the window, don't
    // sell anything — just let resolution decide. Settlement at rotation
    // collects $1/sh from the winning leg(s) without paying taker fees.
    const tRemaining = s.market.endTs - Date.now() / 1000;
    if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;

    const maxKey = (m: Map<number, number>) => {
      let r = -Infinity; for (const k of m.keys()) if (k > r) r = k; return r;
    };

    const p = s.pair;
    const mainBids = p.mainSide === 'up' ? s.upBids : s.downBids;
    if (mainBids.size === 0) return;

    const bestMainBid   = maxKey(mainBids);
    const sellMainLimit = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
    const emergencyMain = STRAT_CFG.hedgeEmergencyMain / 100;

    // Direction-gate the emergency. The bid hitting the emergency threshold is
    // necessary but not sufficient — we also require that BTC has actually
    // crossed back through target in the direction opposite to our entry thesis.
    // This prevents bailing on transient bid noise when the underlying call is
    // still right. Skipped when target is not known yet.
    const btc = s.btcPrice;
    const target = s.targetPrice;
    const buffer = STRAT_CFG.emergencyReversalBuffer;
    const thesisReversed = target > 0 && (
      (p.mainSide === 'up'   && btc < target - buffer) ||
      (p.mainSide === 'down' && btc > target + buffer)
    );

    // Emergency threshold depends on whether the pair is hedged. Hedged pairs
    // bail at hedgeEmergencyMain (recoverable via opp leg). Unhedged pairs use
    // the wider unhedgedEmergencyMain safety net — normal volatility holds
    // through to profit or resolution; only a catastrophic drop trips it.
    const oppHeld = p.oppEntryPrice !== null;
    const emergencyThreshold = oppHeld
      ? emergencyMain
      : STRAT_CFG.unhedgedEmergencyMain / 100;

    if (bestMainBid >= sellMainLimit) {
      void this.applyAction({ kind: 'SellPair', reason: 'profit' });
    } else if (bestMainBid <= emergencyThreshold && thesisReversed) {
      void this.applyAction({ kind: 'SellPair', reason: 'emergency' });
    }
  }

  broadcastStrategyState(): void {
    const s = this.state;
    const p = s.pair;
    const strategy: WireStrategy = {
      enabled: STRAT_CFG.enabled,
      size_usd: STRAT_CFG.sizeUsd,
      latency_ms: STRAT_CFG.latencyMs,
      mode: STRAT_CFG.paperMode ? 'paper' : 'real',
      paper_mode: STRAT_CFG.paperMode,
      paper_balance: s.paperBalance,
      paper_realized_pnl: s.paperRealizedPnl,
      real_balance: s.balance < 0 ? 0 : s.balance,
      real_realized_pnl: s.realRealizedPnl,
      pair: p === null ? null : {
        main_side: p.mainSide,
        main_entry_price: p.mainEntryPrice,
        opp_entry_price: p.oppEntryPrice,
        size_shares: p.sizeShares,
        entry_ts: p.entryTs,
        trigger: p.trigger,
        main_exit: p.mainExit === null ? null : {
          sell_price:     p.mainExit.sellPrice,
          proceeds:       p.mainExit.proceeds,
          opp_sell_limit: p.mainExit.oppSellLimit,
          ts:             p.mainExit.ts,
        },
        mode: p.mode,
        main_order_id: p.mainOrderID,
        opp_order_id: p.oppOrderID,
        profit_main_order_id: p.profitMainOrderID,
        profit_opp_order_id: p.profitOppOrderID,
        emergency_opp_order_id: p.emergencyOppOrderID,
        opp_posted_limit: p.oppPostedLimit,
      },
    };
    this.broadcast({
      type: 'strategy',
      ts: Date.now() / 1000,
      data: strategy,
    });
  }

  /**
   * Per-fill trade marker. Distinct from `log` and `strategy` events: this is
   * a point-in-time record of one leg's fill (or settlement payout) and gets
   * rendered as a chart marker on the frontend.
   */
  /** public for executor access */
  broadcastTrade(side: 'up' | 'down', kind: 'buy' | 'sell', price: number, label: string): void {
    const ts = Date.now() / 1000;
    const t: WireTrade = { side, kind, price, label };
    this.broadcast({ type: 'trade', ts, data: t });
    this.state.tradeEvents.push({ ts, side, kind, price, label });
    if (this.state.tradeEvents.length > TRADE_EVENTS_CAP) {
      this.state.tradeEvents.splice(0, this.state.tradeEvents.length - TRADE_EVENTS_CAP);
    }
  }

  /**
   * Append a `[ts, paperRealizedPnl]` point whenever the cumulative PnL
   * actually moves. Call from each site that mutates paperRealizedPnl.
   */
  /** public for executor access */
  recordPnlPoint(): void {
    const last = this.state.pnlHistory[this.state.pnlHistory.length - 1];
    if (last && last[1] === this.state.paperRealizedPnl) return;
    this.state.pnlHistory.push([Date.now() / 1000, this.state.paperRealizedPnl]);
    if (this.state.pnlHistory.length > PNL_HISTORY_CAP) {
      this.state.pnlHistory.splice(0, this.state.pnlHistory.length - PNL_HISTORY_CAP);
    }
  }

  /** Public for tests + worker. Delegates to the routed executor. */
  applyAction(a: Action): Promise<void> {
    return selectExecutor(this, a).applyAction(a);
  }

  async onMarketRotation(market: BtcMarket): Promise<void> {
    // Record the rotation timestamp so refreshed clients still see the
    // divider markers on the share-price chart. Only push if the slug has
    // actually changed (avoids duplicate markers if rotation fires twice).
    const prevSlug = this.state.market?.slug;
    if (prevSlug !== market.slug) {
      this.state.marketRotations.push(Date.now() / 1000);
      if (this.state.marketRotations.length > MARKET_ROTATIONS_CAP) {
        this.state.marketRotations.splice(0, this.state.marketRotations.length - MARKET_ROTATIONS_CAP);
      }
    }

    // Flush held paper positions at the current best bid (held-to-resolution
    // simulation). Sync — no latency wait — because by rotation time the
    // market has already resolved.
    await selectExecutor(this, null).onRotation();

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
