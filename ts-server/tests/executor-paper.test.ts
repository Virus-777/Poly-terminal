import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { BotEngine } from '../src/engine.js';
import type { Pair } from '../src/models.js';
import { updateStratCfg, STRAT_CFG } from '../src/config.js';

// Lock the tunables that the assertions hardcode. Without this, a developer
// changing the live .env breaks unrelated tests.
const TEST_STRAT_CFG = {
  hedgeOffset:          3,
  hedgeDeltaMain:       15,
  hedgeDeltaOpp:        8,
  hedgeOppFloor:        10,
  hedgeOppFloorTrigger: 8,
  hedgeEmergencyMain:   52,
  hedgeEmergencyOpp:    52,
};

// Snapshot the original values so we can restore them after this test file
// finishes (vitest runs files in parallel by default; we don't want leakage).
const ORIGINAL_STRAT_CFG = {
  hedgeOffset:          STRAT_CFG.hedgeOffset,
  hedgeDeltaMain:       STRAT_CFG.hedgeDeltaMain,
  hedgeDeltaOpp:        STRAT_CFG.hedgeDeltaOpp,
  hedgeOppFloor:        STRAT_CFG.hedgeOppFloor,
  hedgeOppFloorTrigger: STRAT_CFG.hedgeOppFloorTrigger,
  hedgeEmergencyMain:   STRAT_CFG.hedgeEmergencyMain,
  hedgeEmergencyOpp:    STRAT_CFG.hedgeEmergencyOpp,
};

beforeEach(() => { updateStratCfg(TEST_STRAT_CFG); });
afterAll(()  => { updateStratCfg(ORIGINAL_STRAT_CFG); });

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
  mainExit?: Pair['mainExit'];
  oppSold?: boolean;
  restingProceeds?: number;
}): Pair {
  return {
    mainSide: opts.mainSide,
    mainEntryPrice: opts.mainEntryPrice,
    oppEntryPrice: opts.oppEntryPrice,
    sizeShares: opts.sizeShares,
    entryTs: 1_000_000_000 - 30,
    trigger: 'strat_a',
    mainExit: opts.mainExit ?? null,
    mode: 'paper',
    oppSold: opts.oppSold,
    restingProceeds: opts.restingProceeds,
  };
}

// Fee formula: shares * feeRate * p * (1−p)
function fee(shares: number, p: number): number {
  return shares * STRAT_CFG.feeRate * p * (1 - p);
}
// Net proceeds from a sell: gross − fee
function netProceeds(shares: number, p: number): number {
  return shares * p - fee(shares, p);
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
    eng.paperExecutor.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    const p = eng.state.pair!;
    expect(p).not.toBeNull();
    expect(p.mainSide).toBe('up');
    expect(p.mainEntryPrice).toBeCloseTo(0.50, 6);
    expect(p.oppEntryPrice).toBeNull();
    expect(p.sizeShares).toBeCloseTo(10.0, 6);
    // Only main cost + main fee debited at entry.
    // mainFee = 10 * 0.07 * 0.50 * 0.50 = 0.175
    // balance = 50 − 5 − 0.175 = 44.825
    expect(eng.state.paperBalance).toBeCloseTo(44.825, 4);
    // restingProceeds initialised to 0 at entry
    expect(p.restingProceeds).toBe(0);
  });

  it('rejected when main ask is empty', () => {
    eng.state.upAsks = new Map();
    eng.paperExecutor.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.pair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('rejected when main ask > max entry price', () => {
    eng.state.upAsks   = new Map([[0.90, 100]]);   // > STRAT_MAX_ENTRY_PRICE (0.85 from .env)
    eng.state.downAsks = new Map([[0.10, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.pair).toBeNull();
    expect(eng.state.paperBalance).toBe(50.0);
  });

  it('mirror: BuyPair mainSide=down — main fills, opp pending', () => {
    eng.state.downAsks = new Map([[0.50, 100]]);
    eng.state.upAsks   = new Map([[0.40, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });
    const p = eng.state.pair!;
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
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5 - 0.175;  // post-main-entry
    eng.state.downAsks = new Map([[0.40, 100]]);  // 0.40 ≤ 0.46 → fills at 0.46
    flush();
    const p = eng.state.pair!;
    expect(p.oppEntryPrice).toBeCloseTo(0.46, 6);
    // oppCost = 10 * 0.46 = 4.6; oppFee = 10 * 0.07 * 0.46 * 0.54 = 0.17388
    // balance = 44.825 − 4.6 − 0.17388 = 40.05112
    expect(eng.state.paperBalance).toBeCloseTo(40.05112, 4);
  });

  it('does NOT fill opp when ask is above oppLimit; stays pending', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;
    eng.state.downAsks = new Map([[0.48, 100]]);  // 0.48 > 0.46 → skip
    flush();
    expect(eng.state.pair!.oppEntryPrice).toBeNull();
    expect(eng.state.paperBalance).toBe(44.825);
  });

  it('idempotent: once opp is filled, subsequent flushes do not re-fill', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 40.05112;
    eng.state.downAsks = new Map([[0.20, 100]]);  // even cheaper — must NOT re-fill
    flush();
    expect(eng.state.pair!.oppEntryPrice).toBeCloseTo(0.46, 6);
    expect(eng.state.paperBalance).toBe(40.05112);
  });

  it('fills later when opp ask drops to oppLimit after initial misses', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;

    // First flush: ask too high, no fill
    eng.state.downAsks = new Map([[0.49, 100]]);
    flush();
    expect(eng.state.pair!.oppEntryPrice).toBeNull();

    // Second flush: ask drops to oppLimit, fill
    eng.state.downAsks = new Map([[0.46, 100]]);
    flush();
    expect(eng.state.pair!.oppEntryPrice).toBeCloseTo(0.46, 6);
  });

  it('mirror DOWN: fills opp UP at oppLimit', () => {
    eng.state.pair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 44.825;
    eng.state.upAsks = new Map([[0.40, 100]]);
    flush();
    expect(eng.state.pair!.oppEntryPrice).toBeCloseTo(0.46, 6);
  });

  it('no pair: no-op', () => {
    eng.state.pair = null;
    eng.state.downAsks = new Map([[0.10, 100]]);
    flush();
    expect(eng.state.paperBalance).toBe(50.0);
  });
});

// ── SellPair emergency exit ───────────────────────────────────────────────────
// New model: emergency sells the MAIN leg at the current best bid (clamped 0.01–0.99).
// Unhedged → closes the pair fully. Hedged → mainExit set, opp leg still held.
describe('doPaperFill(SellPair) — emergency exit', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('emergency: unhedged main stop sells main at the bid and closes the pair', () => {
    // Entry: mainSide=up, mainEntryPrice=0.50, oppEntryPrice=null, sizeShares=10
    // upBids at 0.30 → bestBid=0.30 → sellPrice=0.30
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;  // post-main-entry (sizeUsd + mainFee)
    eng.state.upBids = new Map([[0.30, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'emergency' });

    // Pair must be fully closed since no opp was held.
    expect(eng.state.pair).toBeNull();

    // Compute expected PnL:
    //   netProceeds(10, 0.30) = 10*0.30 - 10*0.07*0.30*0.70 = 3.0 - 0.147 = 2.853
    //   totalCost = 5 + fee(10, 0.50) = 5 + 10*0.07*0.50*0.50 = 5 + 0.175 = 5.175
    //   pnl = 2.853 - 5.175 = -2.322
    const expectedProceeds = netProceeds(10, 0.30);
    const expectedCost = STRAT_CFG.sizeUsd + fee(10, 0.50);
    const expectedPnl = expectedProceeds - expectedCost;
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('emergency: hedged main stop sets mainExit, keeps opp open', () => {
    // Entry: hedged pair; main UP bid at 0.51.
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.upBids = new Map([[0.51, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'emergency' });

    // Pair stays open — opp must still be unwound.
    expect(eng.state.pair).not.toBeNull();
    const p = eng.state.pair!;
    expect(p.mainExit).not.toBeNull();
    // mainExit.sellPrice = 0.51; oppSellLimit = hedgeEmergencyOpp/100 = 0.52
    expect(p.mainExit!.sellPrice).toBeCloseTo(0.51, 6);
    expect(p.mainExit!.oppSellLimit).toBeCloseTo(0.52, 6);
    expect(p.oppSold).toBeFalsy();
    // No PnL realized yet — pair is half-closed.
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('emergency: already stopped (mainExit set) → no-op', () => {
    const alreadyExited = {
      sellPrice: 0.51, proceeds: 4.92507, oppSellLimit: 0.52, ts: 1_000_000_000,
    };
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      mainExit: alreadyExited,
    });
    eng.state.upBids = new Map([[0.40, 100]]);
    const balBefore = eng.state.paperBalance;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'emergency' });
    // Nothing changes.
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.paperBalance).toBe(balBefore);
    expect(eng.state.paperRealizedPnl).toBe(0);
  });
});

// ── SellPair oppStop exit ─────────────────────────────────────────────────────
// oppStop: sell the opp leg at the current opp best bid. If main still held,
// pair stays open. If main already sold (mainExit set), pair closes.
describe('doPaperFill(SellPair) — oppStop', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('oppStop: hedged pair — opp sold at bid, pair stays open (main still held)', () => {
    // Pair: mainSide=up, oppEntryPrice=0.46, mainExit=null → main is still held
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    const balBefore = 50 - 9.94888;
    eng.state.paperBalance = balBefore;
    eng.state.downBids = new Map([[0.05, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'oppStop' });

    // oppSold = true but pair NOT closed (main is still held).
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.oppSold).toBe(true);
    expect(eng.state.pair!.mainExit).toBeNull();
    // No PnL realized yet.
    expect(eng.state.paperRealizedPnl).toBe(0);

    // proceeds credited to balance:
    //   netProceeds(10, 0.05) = 10*0.05 - 10*0.07*0.05*0.95 = 0.5 - 0.03325 = 0.46675
    const expectedProceeds = netProceeds(10, 0.05);
    expect(eng.state.paperBalance).toBeCloseTo(balBefore + expectedProceeds, 4);
    expect(eng.state.pair!.restingProceeds).toBeCloseTo(expectedProceeds, 4);
  });

  it('oppStop: after main already stopped → closes the pair', () => {
    // Set mainExit as if main was sold at 0.51 earlier.
    //   mainSellProceeds = netProceeds(10, 0.51) = 10*0.51 - 10*0.07*0.51*0.49
    //                    = 5.1 - 0.17493 = 4.92507
    const mainSellProceeds = netProceeds(10, 0.51);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      mainExit: { sellPrice: 0.51, proceeds: mainSellProceeds, oppSellLimit: 0.52, ts: 1_000_000_000 },
      restingProceeds: mainSellProceeds,
    });
    eng.state.paperBalance = 50;   // arbitrary post-emergency balance
    eng.state.downBids = new Map([[0.05, 100]]);
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'oppStop' });

    // Pair must be fully closed.
    expect(eng.state.pair).toBeNull();

    // pnl = restingProceeds + 0 + 0 - totalCost
    //   restingProceeds = mainSellProceeds + oppStopProceeds
    //   totalCost = 5 + fee(10,0.50) + 10*0.46 + fee(10,0.46) = 5 + 0.175 + 4.6 + 0.17388 = 9.94888
    const oppStopProceeds = netProceeds(10, 0.05);
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    const expectedPnl = mainSellProceeds + oppStopProceeds - totalCost;
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('oppStop: no-op when oppEntryPrice is null (opp never bought)', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.downBids = new Map([[0.05, 100]]);
    const balBefore = eng.state.paperBalance;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'oppStop' });
    // Unhedged pair — oppStop is a no-op.
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.paperBalance).toBe(balBefore);
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('oppStop: no-op when opp already sold', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      oppSold: true,
    });
    eng.state.downBids = new Map([[0.05, 100]]);
    const balBefore = eng.state.paperBalance;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'oppStop' });
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.paperBalance).toBe(balBefore);
  });
});

// ── SellPair resolution ───────────────────────────────────────────────────────
describe('doPaperFill(SellPair) — resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('main UP wins: chainlinkPrice > target → main pays $1/sh, opp $0', () => {
    // Entry: main @ 0.50, opp @ 0.46, size = 10; totalCost = 9.94888
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.pair).toBeNull();
    // mainWon → mainSettlement = 10.0; restingProceeds = 0 (or undefined → 0)
    // pnl = 0 + 10.0 + 0 - 9.94888 = 0.05112
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    expect(eng.state.paperRealizedPnl).toBeCloseTo(10.0 - totalCost, 4);
  });

  it('main UP loses: chainlinkPrice < target → opp pays $1/sh, main $0', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.pair).toBeNull();
    // oppWon → oppSettlement = 10.0; pnl = 0 + 0 + 10.0 - 9.94888 = 0.05112
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    expect(eng.state.paperRealizedPnl).toBeCloseTo(10.0 - totalCost, 4);
  });

  it('main UP loses with no opp leg: total loss of entry cost', () => {
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    // totalCost = 5 + 0.175 = 5.175
    eng.state.paperBalance = 50 - 5.175;
    eng.state.chainlinkPrice = 107_300;
    eng.state.targetPrice    = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    // main lost, no opp → proceeds = 0; pnl = 0 − 5.175 = −5.175
    expect(eng.state.paperRealizedPnl).toBeCloseTo(-5.175, 4);
  });

  it('fallback to btcPrice when chainlinkPrice is 0', () => {
    eng.state.pair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.chainlinkPrice = 0;
    eng.state.btcPrice    = 107_300;
    eng.state.targetPrice = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.pair).toBeNull();
    // ref = btcPrice = 107_300 < target → upWon=false → mainSide='down' wins
    // mainSettlement = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    expect(eng.state.paperRealizedPnl).toBeCloseTo(10.0 - totalCost, 4);
  });

  it('resolution with mainExit set: stopped-out main does not settle', () => {
    // Main was emergency-stopped at 0.51 earlier (mainExit set).
    // opp still held (oppSold=false). chainlink > target → upWon=true → mainWon.
    // mainStillHeld = false → mainSettlement = 0.
    // oppWon = false (opp=DOWN, lost). oppSettlement = 0.
    // pnl = restingProceeds + 0 + 0 − totalCost
    const mainSellProceeds = netProceeds(10, 0.51);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      mainExit: { sellPrice: 0.51, proceeds: mainSellProceeds, oppSellLimit: 0.52, ts: 1_000_000_000 },
      restingProceeds: mainSellProceeds,
    });
    eng.state.paperBalance = 50;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.pair).toBeNull();
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    const expectedPnl = mainSellProceeds - totalCost;
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('resolution with oppSold set: sold opp does not settle', () => {
    // opp was sold (oppSold=true). Main still held. upWon → main wins.
    // mainSettlement = 10.0; oppStillHeld = false → oppSettlement = 0.
    const oppStopProceeds = netProceeds(10, 0.05);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      oppSold: true,
      restingProceeds: oppStopProceeds,
    });
    eng.state.paperBalance = 50;
    eng.state.chainlinkPrice = 107_500;
    eng.state.targetPrice    = 107_400;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.pair).toBeNull();
    // pnl = restingProceeds + 10.0 + 0 − totalCost
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    const expectedPnl = oppStopProceeds + 10.0 - totalCost;
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('does nothing when no pair held', () => {
    eng.state.pair = null;
    eng.paperExecutor.doPaperFill({ kind: 'SellPair', reason: 'resolution' });
    expect(eng.state.paperRealizedPnl).toBe(0);
    expect(eng.state.paperBalance).toBe(50.0);
  });
});

// ── applyAction latency + dedupe ────────────────────────────────────────
describe('applyAction(BuyPair) — latency + dedupe', () => {
  let eng: BotEngine;
  beforeEach(() => {
    vi.useFakeTimers();
    eng = new BotEngine();
    eng.state.marketRotations.push(1);   // past warmup (gate checks length>0)
  });
  afterEach(() => { vi.useRealTimers(); });

  it('schedules fill after latency, marks pair in-flight', () => {
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);
    eng.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.pair).toBeNull();
    expect(eng.inFlight.has('pair')).toBe(true);
    vi.advanceTimersByTime(250);
    expect(eng.state.pair).not.toBeNull();
    expect(eng.inFlight.has('pair')).toBe(false);
  });

  it('dedupes during latency window', () => {
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);
    eng.applyAction({ kind: 'BuyPair', mainSide: 'up',   trigger: 'strat_a' });
    eng.applyAction({ kind: 'BuyPair', mainSide: 'down', trigger: 'strat_b' });  // dropped
    vi.advanceTimersByTime(250);
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.mainSide).toBe('up');
    expect(eng.state.pair!.trigger).toBe('strat_a');
  });

  it('skips buy when balance insufficient', () => {
    eng.state.upAsks = new Map([[0.50, 100]]);
    eng.state.paperBalance = 1.0;
    eng.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    expect(eng.state.pair).toBeNull();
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
    eng.state.marketRotations.push(1);   // past warmup (gate checks length>0)
  });
  afterEach(() => { vi.useRealTimers(); });

  function trigger(): void {
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);   // flushOrderBook → checkExits → applyAction
    vi.advanceTimersByTime(250);   // STRAT_LATENCY_MS → doPaperFill
  }

  it('warmup blocks trades until the first market rotation', () => {
    setMarket(eng, 1_000_000_000 + 3600);
    eng.state.marketRotations = [];                   // cold start: no market data yet
    eng.state.upAsks   = new Map([[0.50, 100]]);
    eng.state.downAsks = new Map([[0.40, 100]]);

    eng.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.pair).toBeNull();                // blocked: no rotation yet

    eng.state.marketRotations.push(Date.now() / 1000);  // first rotation arrives
    eng.applyAction({ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' });
    vi.advanceTimersByTime(250);
    expect(eng.state.pair).not.toBeNull();            // past warmup
  });

  it('emergency-main fires for unhedged pair when main bid ≤ unhedgedEmergencyMain AND thesis reversed', () => {
    // unhedgedEmergencyMain = 30 (from STRAT_CFG default, not overridden in TEST_STRAT_CFG)
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: null, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 5.175;
    // thesis reversed: UP main, btc < target
    eng.state.btcPrice    = 73_300;
    eng.state.targetPrice = 73_400;
    // Bid at 0.29, below unhedged emergency (0.30)
    eng.state.upBids = new Map([[0.29, 100]]);
    trigger();
    // Pair closed: emergency stop-loss fired.
    expect(eng.state.pair).toBeNull();
    // mainGross=10*0.29=2.9; mainFee=10*0.07*0.29*0.71=0.14399; proceeds=2.75601
    // totalCost=5.175; pnl=2.75601-5.175=-2.41899
    const expectedPnl = netProceeds(10, 0.29) - (STRAT_CFG.sizeUsd + fee(10, 0.50));
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('emergency-main fires for hedged pair when main bid ≤ hedgeEmergencyMain AND thesis reversed', () => {
    // hedgeEmergencyMain = 52 (set in TEST_STRAT_CFG)
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.btcPrice    = 73_300;
    eng.state.targetPrice = 73_400;
    // Bid at 0.51 (≤ 0.52 threshold)
    eng.state.upBids = new Map([[0.51, 100]]);
    trigger();
    // Pair is half-closed: mainExit set, opp still held.
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.mainExit).not.toBeNull();
    expect(eng.state.pair!.mainExit!.sellPrice).toBeCloseTo(0.51, 6);
    expect(eng.state.pair!.oppSold).toBeFalsy();
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('emergency-main does NOT fire when thesis still holds', () => {
    // DOWN main, btc < target → down thesis valid (no reversal)
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.56, oppEntryPrice: 0.40, sizeShares: 8.93,
    });
    eng.state.paperBalance = 50 - 9.0;
    eng.state.downBids = new Map([[0.51, 100]]);
    eng.state.btcPrice    = 73_300;  // BTC is BELOW target → DOWN thesis valid
    eng.state.targetPrice = 73_400;
    trigger();
    // Pair STAYS OPEN.
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.mainExit).toBeNull();
    expect(eng.state.paperRealizedPnl).toBe(0);
  });

  it('oppStop fires when opp bid ≤ oppStopFloor (5¢) — thesis NOT reversed so emergency does not pre-empt', () => {
    // hedged pair; mainSide=up; opp=down
    // DOWN main bid at a safe level; UP main bid well above emergency threshold.
    // opp (down) bid at 0.05 = oppStopFloor.
    // For UP main, thesis is reversed when btc < target. We set btc > target so
    // emergency does NOT fire, and oppStop can trigger.
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    // thesis still holds for UP main (btc > target → UP is rising → not reversed)
    eng.state.btcPrice    = 73_500;
    eng.state.targetPrice = 73_400;
    eng.state.upBids  = new Map([[0.80, 100]]);  // main bid safely above emergency
    eng.state.downBids = new Map([[0.05, 100]]); // opp bid at the stop floor
    trigger();
    // opp sold; pair stays open (main is held).
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.oppSold).toBe(true);
    expect(eng.state.pair!.mainExit).toBeNull();
    // proceeds credited
    const expectedOppProceeds = netProceeds(10, 0.05);
    expect(eng.state.pair!.restingProceeds).toBeCloseTo(expectedOppProceeds, 4);
  });

  it('emergency-opp take-profit fires when opp bid rises to hedgeEmergencyOpp (52¢)', () => {
    // hedged pair, opp not yet sold, opp bid ≥ 0.52 (TEST_STRAT_CFG.hedgeEmergencyOpp/100)
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
    });
    eng.state.paperBalance = 50 - 9.94888;
    eng.state.btcPrice    = 73_500;  // thesis holds (no emergency on main)
    eng.state.targetPrice = 73_400;
    eng.state.upBids  = new Map([[0.50, 100]]);  // main bid below emergency threshold — no main stop
    eng.state.downBids = new Map([[0.52, 100]]); // opp bid at hedgeEmergencyOpp → fills
    // No trigger() — the take-profit fires on the book flush, not the latency path.
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);   // flushOrderBook fires tryFillEmergencyOppTakeProfit
    // opp sold at 0.52; pair stays open (main is held)
    expect(eng.state.pair).not.toBeNull();
    expect(eng.state.pair!.oppSold).toBe(true);
    expect(eng.state.pair!.mainExit).toBeNull();
    // proceeds = netProceeds(10, 0.52) = 10*0.52 - 10*0.07*0.52*0.48 = 5.2 - 0.17472 = 5.02528
    const expectedOppProceeds = netProceeds(10, 0.52);
    expect(eng.state.pair!.restingProceeds).toBeCloseTo(expectedOppProceeds, 4);
  });

  it('emergency-opp take-profit: hedged pair fully closes when main also already stopped', () => {
    // Emergency-opp fills (via flush) after main was already emergency-sold.
    // Closing sequence: main sold earlier → mainExit set; now opp bid rises to limit.
    const mainSellProceeds = netProceeds(10, 0.51);
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'up', mainEntryPrice: 0.50, oppEntryPrice: 0.46, sizeShares: 10.0,
      mainExit: { sellPrice: 0.51, proceeds: mainSellProceeds, oppSellLimit: 0.52, ts: 1_000_000_000 },
      restingProceeds: mainSellProceeds,
    });
    eng.state.paperBalance = 50;
    eng.state.downBids = new Map([[0.52, 100]]);
    eng.markOrderBookDirty();
    vi.advanceTimersByTime(100);
    // Pair fully closed.
    expect(eng.state.pair).toBeNull();
    // pnl = restingProceeds(main + opp) - totalCost
    const oppProceeds = netProceeds(10, 0.52);
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    const expectedPnl = mainSellProceeds + oppProceeds - totalCost;
    expect(eng.state.paperRealizedPnl).toBeCloseTo(expectedPnl, 4);
  });

  it('direction gate: emergency does NOT fire when target unknown (target = 0)', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.pair = existingPair({
      mainSide: 'down', mainEntryPrice: 0.56, oppEntryPrice: 0.40, sizeShares: 8.93,
    });
    eng.state.paperBalance = 50 - 9.0;
    eng.state.downBids = new Map([[0.51, 100]]);
    eng.state.btcPrice    = 73_500;
    eng.state.targetPrice = 0;                    // unknown → gate refuses to fire
    trigger();
    expect(eng.state.pair!.mainExit).toBeNull();
  });

  it('does nothing when no pair held', () => {
    setMarket(eng, 1_000_000_000 + 200);
    eng.state.upBids = new Map([[0.99, 100]]);
    trigger();
    expect(eng.state.pair).toBeNull();
  });
});

// ── onMarketRotation settles via resolution ───────────────────────────────────
describe('onMarketRotation settles the pair via resolution', () => {
  let eng: BotEngine;
  beforeEach(() => { eng = new BotEngine(); });

  it('settles main-wins on rotation', async () => {
    // Entry: main @ 0.50, opp @ 0.46, size = 10; totalCost = 9.94888
    eng.state.pair = existingPair({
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
    expect(eng.state.pair).toBeNull();
    // mainWon → mainSettlement = 10.0; pnl = 10.0 − 9.94888 = 0.05112
    const totalCost = STRAT_CFG.sizeUsd + fee(10, 0.50) + 10 * 0.46 + fee(10, 0.46);
    expect(eng.state.paperRealizedPnl).toBeCloseTo(10.0 - totalCost, 4);
  });
});
