import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { BotEngine } from '../src/engine.js';
import type { PaperPair } from '../src/models.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function setMarket(eng: BotEngine, endTs: number): void {
  eng.state.market = {
    slug: 'btc-updown-5m-test',
    conditionId: '0xc',
    upToken: '0xup',
    downToken: '0xdown',
    endTs,
    upPrice: 0.5, downPrice: 0.5,
  };
}

function existingPair(opts: {
  mainSide: 'up' | 'down';
  mainEntryPrice: number;
  oppEntryPrice: number | null;
  sizeShares: number;
  mainExit?: PaperPair['mainExit'];
}): PaperPair {
  return {
    mainSide: opts.mainSide,
    mainEntryPrice: opts.mainEntryPrice,
    oppEntryPrice: opts.oppEntryPrice,
    sizeShares: opts.sizeShares,
    entryTs: 1_000_000_000 - 30,
    trigger: 'strat_a',
    mainExit: opts.mainExit ?? null,
  };
}

// ── BuyPair fills ─────────────────────────────────────────────────────────────
// All entry-price examples use 0.50 (well under maxEntryPrice) so the
// ask-drift guard never interferes. sizeShares = 5/0.50 = 10.
// oppLimit = (99 − 50 − 3)/100 = 0.46 cents
describe('doPaperFill(BuyPair)', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('fills main only on entry; opp leg starts pending (null)', () => {
    // doPaperFill no longer attempts opp on entry — opp fills later via
    // tryFillPendingOpp (polled from flushOrderBook).
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);  // would have fit oppLimit=0.46
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.paperPair!;
    expect(p).not.toBeNull();
    expect(p.mainSide).toBe('up');
    expect(p.mainEntryPrice).toBeCloseTo(0.50, 6);
    expect(p.oppEntryPrice).toBeNull();
    expect(p.sizeShares).toBeCloseTo(10.0, 6);
    // Only main cost + main fee debited at entry.
    // mainFee = 10 * 0.07 * 0.50 * 0.50 = 0.175
    // balance = 50 − 5 − 0.175 = 44.825
    expect(eng.state.paperBalance).toBeCloseTo(44.825, 4);
  });

  it('rejected when main ask is empty', () => {
    eng.state.upAsks = new Map();
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('rejected when main ask > max entry price', () => {
    eng.state.upAsks   = new Map([[0.90, 100]]);   // > STRAT_MAX_ENTRY_PRICE (0.85 from .env)
    eng.state.downAsks = new Map([[0.10, 100]]);
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('mirror: BuyPair mainSide=down — main fills, opp pending', () => {
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.state.upAsks   = new Map([[0.40, 100]]);
    eng.doPaperFill({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
    const p = eng.state.paperPair!;
    expect(p.mainSide).toBe('down');
    expect(p.mainEntryPrice).toBeCloseTo(0.50, 6);
    expect(p.oppEntryPrice).toBeNull();
    expect(p.trigger).toBe('strat_b');
  });
});

// ── Opp-leg polling fill via flushOrderBook ───────────────────────────────────
// After main entry, opp leg fills on the next book update where the opposite
// best-ask drops to ≤ oppLimit. Idempotent: once filled, further book updates
// don't re-fill.
describe('tryFillPendingOpp via flushOrderBook', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000_000_000));
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  function flush(): void {
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
  }

  it('fills opp at oppLimit on the next flush when opp ask ≤ oppLimit', () => {
    // Pair already entered: main UP @ 0.50, oppEntryPrice=null. oppLimit = 0.46.
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5 - 0.175;  // post-main-entry
    eng.state.downAsks = new Map([[0.40, 100]]);  // 0.40 ≤ 0.46 → fills at 0.46
    flush();
    const p = eng.state.paperPair!;
    expect(p.oppEntryPrice).toBeCloseTo(0.46, 6);
    // oppCost = 10 * 0.46 = 4.6; oppFee = 10 * 0.07 * 0.46 * 0.54 = 0.17388
    // balance = 44.825 − 4.6 − 0.17388 = 40.05112
    expect(eng.state.paperBalance).toBeCloseTo(40.05112, 4);
  });

  it('does NOT fill opp when ask is above oppLimit; stays pending', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;
    eng.state.downAsks = new Map([[0.48, 100]]);  // 0.48 > 0.46 → skip
    flush();
    expect(eng.state.paperPair!.oppEntryPrice).toBeNull();
    expect(eng.state.paperBalance).toBe(44.825);
  });

  it('idempotent: once opp is filled, subsequent flushes do not re-fill', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 40.05112;
    eng.state.downAsks = new Map([[0.20, 100]]);  // even cheaper — must NOT re-fill
    flush();
    expect(eng.state.paperPair!.oppEntryPrice).toBeCloseTo(0.46, 6);
    expect(eng.state.paperBalance).toBe(40.05112);
  });

  it('fills later when opp ask drops to oppLimit after initial misses', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;

    // First flush: ask too high, no fill
    eng.state.downAsks = new Map([[0.49, 100]]);
    flush();
    expect(eng.state.paperPair!.oppEntryPrice).toBeNull();

    // Second flush: ask drops to oppLimit, fill
    eng.state.downAsks = new Map([[0.46, 100]]);
    flush();
    expect(eng.state.paperPair!.oppEntryPrice).toBeCloseTo(0.46, 6);
  });

  it('mirror DOWN: fills opp UP at oppLimit', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;
    eng.state.upAsks = new Map([[0.40, 100]]);
    flush();
    expect(eng.state.paperPair!.oppEntryPrice).toBeCloseTo(0.46, 6);
  });

  it('no pair: no-op', () => {
    eng.state.paperPair = null;
    eng.state.downAsks = new Map([[0.10, 100]]);
    flush();
    expect(eng.state.paperBalance).toBe(50.0);
  });
});

// ── SellPair profit exit ──────────────────────────────────────────────────────
// Worked example: entry main @ 0.50, opp @ 0.46, sizeShares = 10
// totalCost = 9.94888 (see BuyPair suite above)
// profit sell: mainSell = 0.50 + 0.15 = 0.65; sellMainCents=65, inverse=35 >=8
//   sellOppCents = 100 − 50 − 8 = 42 → sellOpp = 0.42
// mainGross = 10 * 0.65 = 6.5;  mainFee = 10 * 0.07 * 0.65 * 0.35 = 0.15925
// oppGross  = 10 * 0.42 = 4.2;  oppFee  = 10 * 0.07 * 0.42 * 0.58 = 0.17052
// proceeds  = 6.5 − 0.15925 + 4.2 − 0.17052 = 10.37023
// pnl       = 10.37023 − 9.94888 = 0.42135
describe('doPaperFill(SellPair) — profit exit', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('worked example: main UP @ 0.50, opp @ 0.46 → sells main @ 0.65, opp @ 0.42', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.42135, 4);
    expect(eng.state.paperBalance).toBeCloseTo((50 - 9.94888) + 10.37023, 3);
  });

  it('floor branch: main UP @ 0.90 → sellMain 1.05 (clamped to 0.99), inverse < 8 → oppFloor=10c', () => {
    // sellMainCents = 95 (clamp: 0.90 + 0.15 = 1.05 → clamped to 0.99 → cents = 99)
    // Actually: clamp(oppLimitCents,1,99)/100 applies to OPP; mainSellPrice = entry + delta unclamped
    // With main @ 0.80 (within 0.75 env max NOT — use artificial pair at 0.80):
    // Construct a pair directly (no fill guard) to test exit path
    // mainSell = 0.80 + 0.15 = 0.95; inverseCents = 100 − 95 = 5 < 8 → floor = 10c
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: 0.16, sizeShares: 6.25,
    });
    eng.state.paperBalance = 50 - 6.1288;
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    // mainGross = 6.25*0.95=5.9375; mainFee=6.25*0.07*0.95*0.05=0.020781
    // oppGross  = 6.25*0.10=0.625;  oppFee =6.25*0.07*0.10*0.90=0.039375
    // proceeds  = 5.9375 − 0.020781 + 0.625 − 0.039375 = 6.502344
    // totalCost = 5 + 6.25*0.07*0.80*0.20 + 6.25*0.16 + 6.25*0.07*0.16*0.84
    //           = 5 + 0.07 + 1.0 + 0.0588 = 6.1288
    // pnl       = 6.502344 − 6.1288 = 0.373544
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.3735, 4);
  });

  it('profit exit with no opp leg: only main contributes to proceeds', () => {
    // Use artificially created pair at entry 0.80 (above env maxEntryPrice but
    // existingPair bypasses the fill guard)
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.80, oppEntryPrice: null, sizeShares: 6.25,
    });
    // totalCost = STRAT_SIZE_USD + mainFee = 5 + 6.25*0.07*0.80*0.20 = 5.07
    eng.state.paperBalance = 50 - 5 - 0.07;
    eng.doPaperFill({ kind: 'SellPair', reason: 'profit' });
    expect(eng.state.paperPair).toBeNull();
    // mainSell = 0.95; mainGross 5.9375; mainFee 0.020781; proceeds = 5.916719
    // pnl = 5.916719 − 5.07 = 0.846719
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.8467, 4);
  });
});

// ── SellPair emergency exit ───────────────────────────────────────────────────
// emergencyMain = 51c → 0.51; emergencyOpp = 57c → 0.57
describe('doPaperFill(SellPair) — emergency exit', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  // emergencyMain = 0.52 (env); emergencyOpp = 0.52 (env, was 0.57 originally)
  it('emergency half-closes the pair when opp was held: main sold @ 0.52, opp pending sell @ 0.52', () => {
    // Entry: sizeShares=10, totalCost=9.94888
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.doPaperFill({ kind: 'SellPair', reason: 'emergency' });
    // Pair stays open (half-closed) — opp must still be unwound.
    expect(eng.state.paperPair).not.toBeNull();
    const p = eng.state.paperPair!;
    expect(p.mainExit).not.toBeNull();
    expect(p.mainExit!.sellPrice).toBeCloseTo(0.52, 6);
    expect(p.mainExit!.oppBuyLimit).toBeNull();           // already bought; no recovery buy
    expect(p.mainExit!.oppSellLimit).toBeCloseTo(0.52, 6);
    expect(p.mainExit!.proceeds).toBeCloseTo(5.02528, 4);
    expect(eng.state.paperBalance).toBeCloseTo((50 - 9.94888) + 5.02528, 4);
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('emergency with no opp leg enters recovery: pair stays open with opp buy + sell limits', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    eng.doPaperFill({ kind: 'SellPair', reason: 'emergency' });
    // Pair stays open in recovery mode.
    expect(eng.state.paperPair).not.toBeNull();
    const p = eng.state.paperPair!;
    expect(p.mainExit).not.toBeNull();
    expect(p.mainExit!.oppBuyLimit).toBeCloseTo(0.47, 6);  // recovery buy
    expect(p.mainExit!.oppSellLimit).toBeCloseTo(0.52, 6); // recovery sell
    expect(p.mainExit!.proceeds).toBeCloseTo(5.02528, 4);
    // Main proceeds credited; no realized PnL yet.
    expect(eng.state.paperBalance).toBeCloseTo((50 - 5.175) + 5.02528, 4);
    expect(eng.state.paperRealizedPnl).toBe(0);
  });
});

// ── SellPair resolution ───────────────────────────────────────────────────────
describe('doPaperFill(SellPair) — resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('main UP wins: chainlinkPrice > target → main pays $1/sh, opp $0', () => {
    // Entry: main @ 0.50, opp @ 0.46, size = 10; totalCost = 9.94888
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // mainWon → proceeds = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.05112, 4);
  });

  it('main UP loses: chainlinkPrice < target → opp pays $1/sh, main $0', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // oppWon → proceeds = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.05112, 4);
  });

  it('main UP loses with no opp leg: total loss of entry cost', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    // totalCost = 5 + 0.175 = 5.175
    eng.state.paperBalance = 50 - 5.175;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    // proceeds = 0; pnl = 0 − 5.175 = −5.175
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-5.175, 4);
  });

  it('fallback to btcPrice when chainlinkPrice is 0', () => {
    eng.state.paperPair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 0;
    eng.state.btcPrice    = 107_300;
    eng.state.targetPrice = 107_400;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperPair).toBeNull();
    // ref = btcPrice = 107_300 < target → upWon=false → mainSide='down' wins
    // proceeds = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.05112, 4);
  });

  it('does nothing when no pair held', () => {
    eng.state.paperPair = null;
    eng.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(50.0);
  });
});

// ── applyPaperAction latency + dedupe ────────────────────────────────────────
describe('applyPaperAction(BuyPair) — latency + dedupe', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  it('schedules fill after latency, marks pair in-flight', () => {
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.inFlight.has('pair')).toBe(true);
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.inFlight.has('pair')).toBe(false);
  });

  it('dedupes during latency window', () => {
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up',   trigger: 'strat_a' });
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });  // dropped
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperPair!.mainSide).toBe('up');
    expect(eng.state.paperPair!.trigger).toBe('strat_a');
  });

  it('skips buy when balance insufficient', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.state.paperBalance = 1.0;
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.paperPair).toBeNull();
    expect(eng.inFlight.has('pair')).toBe(false);
    expect(eng.state.paperBalance).toBe(1.0);
  });
});

// ── checkPaperExits via flushOrderBook ───────────────────────────────────────
describe('checkPaperExits via flushOrderBook', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_000_000_000_000));
    eng = new BotEngine();
  });
  afterEach(() => { vi.useRealTimers(); });

  function trigger(): void {
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);   // flushOrderBook → checkPaperExits
    vi.advanceTimersByTime(250);   // STRAT_LATENCY_MS → doPaperFill
  }

  it('profit exit fires when main bid >= entry + deltaMain (0.15)', () => {
    setMarket(eng, 1_000_000_000 + 200);
    // existingPair: mainEntryPrice=0.50 → sellMainLimit = 0.50 + 0.15 = 0.65
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.upBids = new Map([[0.65, 100]]);   // exactly at sellMainLimit
    trigger();
    expect(eng.state.paperPair).toBeNull();
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.42135, 4);
  });

  it('profit exit does not fire below threshold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.upBids = new Map([[0.64, 100]]);   // < 0.65
    trigger();
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('emergency exit half-closes pair on main bid <= 0.52; opp polls then closes pair at 0.52', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    // After emergency: pair is half-closed (main sold, opp pending).
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperPair!.mainExit).not.toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);

    // Opp bid rises to the limit → next flush fills opp sell at 0.52 and closes the pair.
    eng.state.downBids = new Map([[0.52, 100]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
    expect(eng.state.paperPair).toBeNull();
    // totalProceeds = 5.02528 + 5.02528 = 10.05056; pnl = 10.05056 − 9.94888 ≈ 0.10168
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.1017, 3);
  });

  it('emergency on a main-only pair (oppEntryPrice=null) enters recovery (stays open)', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    // Pair now half-closed in recovery mode.
    expect(eng.state.paperPair).not.toBeNull();
    expect(eng.state.paperPair!.mainExit!.oppBuyLimit).toBeCloseTo(0.47, 6);
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('recovery: opp buy @ 0.47 then opp sell @ 0.52 closes the pair with offset PnL', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    eng.state.upBids = new Map([[0.51, 100]]);    // triggers emergency
    trigger();
    expect(eng.state.paperPair!.mainExit!.oppBuyLimit).toBeCloseTo(0.47, 6);

    // Recovery buy: downAsk drops to 0.45 (≤ 0.47) → opp buys at 0.47.
    eng.state.downAsks = new Map([[0.45, 100]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
    expect(eng.state.paperPair!.oppEntryPrice).toBeCloseTo(0.47, 6);

    // Recovery sell: downBid rises to 0.52 (≥ 0.52) → opp sells at 0.52, pair closes.
    eng.state.downBids = new Map([[0.52, 100]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
    expect(eng.state.paperPair).toBeNull();
    // mainProceeds = 5.02528
    // oppCost      = 10*0.47 = 4.7;  oppBuyFee  = 10*0.07*0.47*0.53 = 0.17437
    // oppGross     = 10*0.52 = 5.2;  oppSellFee = 10*0.07*0.52*0.48 = 0.17472
    // totalCost    = 5 + 0.175 (mainFee) + 4.7 + 0.17437 = 10.04937
    // totalProceeds= 5.02528 + 5.02528 = 10.05056
    // pnl          = 10.05056 − 10.04937 ≈ 0.00119
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.0012, 3);
  });

  it('recovery: opp buy never fills before window close → settles with no opp', async () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    expect(eng.state.paperPair!.mainExit).not.toBeNull();

    // Opp ask stays above 0.47; window rotates → resolution settles.
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.state.chainlinkPrice = 107_300;    // UP loses (chainlink < target)
    eng.state.targetPrice    = 107_400;
    await eng.onMarketRotation({
      slug: 'btc-updown-5m-next', conditionId: '0xd',
      upToken: '0xup2', downToken: '0xdown2',
      endTs: 1_000_000_000 + 300, upPrice: 0.5, downPrice: 0.5,
    });
    expect(eng.state.paperPair).toBeNull();
    // mainSide=up lost; no opp held → 0 settlement payout.
    // totalProceeds = mainExit.proceeds = 5.02528; totalCost = 5.175;
    // pnl = 5.02528 − 5.175 = −0.14972
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-0.14972, 4);
  });

  it('recovery: opp buy fills but window closes before opp sell → opp settles via resolution', async () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    // Recovery buy: opp fills at 0.47.
    eng.state.downAsks = new Map([[0.40, 100]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
    expect(eng.state.paperPair!.oppEntryPrice).toBeCloseTo(0.47, 6);

    // Window rotates without opp sell firing. mainSide=up lost → opp DOWN wins ($1/sh).
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    await eng.onMarketRotation({
      slug: 'btc-updown-5m-next', conditionId: '0xd',
      upToken: '0xup2', downToken: '0xdown2',
      endTs: 1_000_000_000 + 300, upPrice: 0.5, downPrice: 0.5,
    });
    expect(eng.state.paperPair).toBeNull();
    // totalProceeds = mainExit.proceeds (5.02528) + opp resolution ($1*10 = 10) = 15.02528
    // totalCost     = 5 + 0.175 + 10*0.47 + 10*0.07*0.47*0.53
    //               = 5 + 0.175 + 4.7 + 0.17437 = 10.04937
    // pnl           = 15.02528 − 10.04937 ≈ 4.97591
    expect(eng.state.paperRealizedPnl).toBeCloseTo(4.9759, 3);
  });

  it('no-op zone: bid between 0.51 and 0.64 → hold', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.upBids = new Map([[0.57, 100]]);
    trigger();
    expect(eng.state.paperPair).not.toBeNull();
  });

  it('does nothing when no pair held', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.upBids = new Map([[0.99, 100]]);
    trigger();
    expect(eng.state.paperPair).toBeNull();
  });

  it('warmup blocks trades for the first 300s after start', () => {
    setMarket(eng, 1_000_000_000 + 3600);
    (eng as unknown as { startedAt: number }).startedAt = Date.now() / 1000;
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);

    vi.advanceTimersByTime(100_000);                  // t=100s — still in warmup
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).toBeNull();

    vi.advanceTimersByTime(201_000);                  // t=301s — past warmup
    eng.applyPaperAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.paperPair).not.toBeNull();
  });
});

// ── onMarketRotation settles via resolution ───────────────────────────────────
describe('onMarketRotation settles the pair via resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('settles main-wins on rotation', async () => {
    // Entry: main @ 0.50, opp @ 0.46, size = 10; totalCost = 9.94888
    eng.state.paperPair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    await eng.onMarketRotation({
      slug: 'btc-updown-5m-next', conditionId: '0xd',
      upToken: '0xup2', downToken: '0xdown2',
      endTs: 1_000_000_000 + 300, upPrice: 0.5, downPrice: 0.5,
    });
    expect(eng.state.paperPair).toBeNull();
    // mainWon → proceeds = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    expect(eng.state.paperRealizedPnl).toBeCloseTo(0.05112, 4);
  });
});
