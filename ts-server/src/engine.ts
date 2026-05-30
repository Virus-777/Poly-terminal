import { ClobClient } from '@polymarket/clob-client-v2';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STRAT_INITIAL_BALANCE, STRAT_CFG, STRAT_META } from './config.js';
import { loadPersistedState, savePersistedState } from './persistence.js';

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
  private persistTimer: NodeJS.Timeout | null = null;
  static readonly PERSIST_INTERVAL_MS = 10_000;   // flush to disk every 10s

  async start(spawnWorkers: (engine: BotEngine, signal: AbortSignal) => Promise<void>[]): Promise<void> {
    this.startedAt = Date.now() / 1000;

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
   * If a pair is open but its opp leg never filled (oppEntryPrice === null)
   * AND main hasn't been emergency-sold (mainExit === null), check whether the
   * opp best-ask has dropped to ≤ oppLimit and fill at the limit price if so.
   * Called from flushOrderBook on every book update. Idempotent via the early-
   * return checks. Once main is emergency-sold the pair closes outright — no
   * further opp-buy attempts.
   */
  private tryFillPendingOpp(): void {
    const p = this.state.pair;
    if (p === null) return;
    if (p.oppEntryPrice !== null) return;
    if (p.mainExit !== null) return;     // pair is being closed; no more opp buys

    const oppAsks = p.mainSide === 'up' ? this.state.downAsks : this.state.upAsks;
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
    this.state.paperBalance -= (oppCost + oppFee);
    this.state.pair = { ...p, oppEntryPrice: oppLimit };

    const oppSide: 'up' | 'down' = p.mainSide === 'up' ? 'down' : 'up';
    const oppSideUpper = oppSide.toUpperCase();
    const heldFor = (Date.now() / 1000) - p.entryTs;
    this.log('strategy',
      `Paper BuyPair opp leg filled ${oppSideUpper} @ ${oppLimit.toFixed(4)} ` +
      `size ${p.sizeShares.toFixed(2)}sh fee $${oppFee.toFixed(4)} ` +
      `(${heldFor.toFixed(1)}s after main entry) bal $${this.state.paperBalance.toFixed(2)}`);
    this.broadcastTrade(oppSide, 'buy', oppLimit, 'opp');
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
    const p = this.state.pair;
    if (p === null) return;
    if (p.mainExit === null) return;        // pair is fully open, not half-closed
    if (p.oppEntryPrice === null) return;   // defensive — shouldn't happen here

    // Same hold-to-resolution gate as checkPaperExits — once we're in the
    // final N seconds, ride out to settlement.
    if (this.state.market !== null) {
      const tRemaining = this.state.market.endTs - Date.now() / 1000;
      if (tRemaining <= STRAT_CFG.holdFinalSeconds) return;
    }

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
    const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
    const totalProceeds = p.mainExit.proceeds + oppProceeds;
    const pnl = totalProceeds - totalCost;

    this.state.paperBalance     += oppProceeds;
    this.state.paperRealizedPnl += pnl;
    this.recordPnlPoint();
    this.state.pair = null;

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
    if (s.pair === null) return;
    if (s.pair.mainExit !== null) return;   // half-closed, opp polling owns it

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

    // Direction-gate the emergency. The bid hitting 0.52 is necessary but no
    // longer sufficient — we also require that BTC has actually crossed back
    // through target in the direction opposite to our entry thesis (with a
    // configurable buffer). This prevents bailing on transient bid noise when
    // the underlying call is still right. Skipped when target isn't known yet.
    const btc = s.btcPrice;
    const target = s.targetPrice;
    const buffer = STRAT_CFG.emergencyReversalBuffer;
    const thesisReversed = target > 0 && (
      (p.mainSide === 'up'   && btc < target - buffer) ||
      (p.mainSide === 'down' && btc > target + buffer)
    );

    // Emergency threshold depends on whether the pair is hedged. Hedged pairs
    // bail at 52¢ (recoverable via opp leg). Unhedged pairs use the wider 30¢
    // safety net per Strategy.md §2.2-2 — normal volatility holds through to
    // profit or resolution; only a catastrophic drop trips the limit.
    const oppHeld = p.oppEntryPrice !== null;
    const emergencyThreshold = oppHeld
      ? emergencyMain
      : STRAT_CFG.unhedgedEmergencyMain / 100;

    if (bestMainBid >= sellMainLimit) {
      this.applyPaperAction({ kind: 'SellPair', reason: 'profit' });
    } else if (bestMainBid <= emergencyThreshold && thesisReversed) {
      this.applyPaperAction({ kind: 'SellPair', reason: 'emergency' });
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
  private broadcastTrade(side: 'up' | 'down', kind: 'buy' | 'sell', price: number, label: string): void {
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
  private recordPnlPoint(): void {
    const last = this.state.pnlHistory[this.state.pnlHistory.length - 1];
    if (last && last[1] === this.state.paperRealizedPnl) return;
    this.state.pnlHistory.push([Date.now() / 1000, this.state.paperRealizedPnl]);
    if (this.state.pnlHistory.length > PNL_HISTORY_CAP) {
      this.state.pnlHistory.splice(0, this.state.pnlHistory.length - PNL_HISTORY_CAP);
    }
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
      // Worst-case bound: two legs at STRAT_CFG.sizeUsd notional each + fees.
      // takerFee = shares × rate × p × (1−p) ≤ shares × rate × 0.25 ≤
      // (size/p) × rate × 0.25, which is capped by size × rate at p=0.5.
      // Use 2 × size × (1 + rate) as a conservative bound.
      const maxEntryCost = STRAT_CFG.sizeUsd * 2 * (1 + STRAT_CFG.feeRate);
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
    }, STRAT_CFG.latencyMs);
  }

  /**
   * Polymarket taker fee: fee = shares × rate × p × (1 − p).
   * Same formula for buys and sells; the only difference is which p is used
   * (entry price on buy, exit price on sell).
   */
  private takerFee(shares: number, p: number): number {
    return shares * STRAT_CFG.feeRate * p * (1 - p);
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
          `(${STRAT_CFG.latencyMs.toFixed(0)}ms after signal) [${a.trigger}]`,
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
      const sizeShares     = STRAT_CFG.sizeUsd / mainEntryPrice;
      const mainFee        = this.takerFee(sizeShares, mainEntryPrice);

      // Opp leg starts pending. The book hasn't reacted to our main entry yet,
      // so opp best-ask is still near its natural inverse and a limit at
      // 99 − main − offset cents will never fill on this tick. tryFillPendingOpp
      // (called from flushOrderBook on every book update) handles the fill once
      // the market moves and opp ask drops to ≤ oppLimit.
      this.state.paperBalance -= (STRAT_CFG.sizeUsd + mainFee);
      this.state.pair = {
        mainSide: a.mainSide, mainEntryPrice, oppEntryPrice: null,
        sizeShares, entryTs: now, trigger: a.trigger,
        mainExit: null,
        mode: 'paper',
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
      const p = this.state.pair;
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
        const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
        // Total proceeds = main exit (if half-closed) + resolution payouts.
        const totalProceeds = (halfClosed ? (p.mainExit as NonNullable<typeof p.mainExit>).proceeds : 0) + settlementProceeds;
        const pnl = totalProceeds - totalCost;

        this.state.paperBalance     += settlementProceeds;
        this.state.paperRealizedPnl += pnl;
        this.recordPnlPoint();
        this.state.pair = null;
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

        this.state.paperBalance += mainProceeds;

        const oppSide = p.mainSide === 'up' ? 'DOWN' : 'UP';
        if (oppHeld) {
          const oppSellLimit = STRAT_CFG.hedgeEmergencyOpp / 100;
          this.state.pair = {
            ...p,
            mainExit: {
              sellPrice:    mainSellPrice,
              proceeds:     mainProceeds,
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
          // No opp held → close pair fully. Realize PnL on main-only round-trip.
          const buyMainFee = this.takerFee(p.sizeShares, p.mainEntryPrice);
          const totalCost  = STRAT_CFG.sizeUsd + buyMainFee;
          const pnl        = mainProceeds - totalCost;
          this.state.paperRealizedPnl += pnl;
          this.recordPnlPoint();
          this.state.pair = null;
          const sign = pnl >= 0 ? '+' : '';
          const cum = this.state.paperRealizedPnl;
          const cumSign = cum >= 0 ? '+' : '';
          this.log('strategy',
            `Paper SellPair [emergency] main ${p.mainSide.toUpperCase()} @ ${mainSellPrice.toFixed(4)} ` +
            `fee $${mainFee.toFixed(4)} (no opp) ` +
            `proceeds $${mainProceeds.toFixed(2)} PnL ${sign}$${pnl.toFixed(2)} ` +
            `cum ${cumSign}$${cum.toFixed(2)} bal $${this.state.paperBalance.toFixed(2)}`);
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
      const totalCost  = STRAT_CFG.sizeUsd + buyMainFee + buyOppCost + buyOppFee;
      const pnl = proceeds - totalCost;

      this.state.paperBalance     += proceeds;
      this.state.paperRealizedPnl += pnl;
      this.recordPnlPoint();
      // Stamp the profit-exit time so computeActions can enforce the post-
      // profit cooldown (Strategy.md line 74).
      this.state.lastProfitExitTs = now;
      this.state.pair = null;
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
    if (this.state.pair !== null) {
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
