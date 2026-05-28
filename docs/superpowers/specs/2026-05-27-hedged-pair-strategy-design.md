# Hedged-Pair Paper Strategy (ts-server)

**Date:** 2026-05-27
**Status:** Approved (brainstorming)
**Scope:** `ts-server/` only. Frontend (`web/`) wire-format follows.

## Motivation

The current paper strategy opens at most one position per side (`paperUp` / `paperDown`) and exits via `take_profit`, `flush_loser`, `max_hold`, or `reversal`. Losing trades — entries that fire just before BTC reverses — eat into PnL because the single-leg position has no protection against adverse moves.

The new strategy hedges every entry: buying the "main" leg in the trigger's direction *and* simultaneously buying cheap "opposite" shares at a discount via a limit order. Both legs are sold together when the trade works (profit exit) or when it goes against us (emergency exit at 51c on the main bid). The opposite leg caps downside: if BTC reverses, the opposite shares appreciate roughly in mirror, dampening the loss.

## Non-goals

- No change to entry triggers (`Strategy A` and `Strategy B` in `strategy.ts`). The conditions that decide "buy UP" or "buy DOWN" are unchanged.
- No live order placement. This is still paper-only; `applyPaperAction` does not call `ClobClient.createOrder`.
- No multi-pair concurrency. Only one hedged pair is open at a time. New entry signals are gated off while a pair is held.

## Architecture overview

```
Binance tick ─► engine.onSpotTick ─► strategy.computeActions ─► applyPaperAction(BuyPair)
                                                                       │
                                                              latency dispatch (200ms)
                                                                       ▼
                                                              doPaperFill(BuyPair)
                                                                  ├─ fill main @ best-ask
                                                                  ├─ try fill opp @ oppLimit
                                                                  └─ state.paperPair = pair

Order-book update ─► engine.flushOrderBook ─► checkPaperExits
                                                  │
                                          ┌───────┴────────┐
                            mainBid ≥ sellMainLimit?   mainBid ≤ emergencyMain?
                                  │                          │
                                  ▼                          ▼
                       applyPaperAction(SellPair          applyPaperAction(SellPair
                          reason: 'profit')                  reason: 'emergency')

Market rotation ─► engine.onMarketRotation
                       │
                       └─► if paperPair: SellPair { reason: 'resolution' }
                              winning leg = $1/share, losing leg = $0
```

## State model

### New `PaperPair` type (`ts-server/src/models.ts`)

```ts
export type PaperPair = {
  mainSide: 'up' | 'down';       // trigger direction (which side we believe wins)
  mainEntryPrice: number;         // 0..1, fill price of main leg (best-ask at fill time)
  oppEntryPrice: number | null;   // 0..1, null if opp leg skipped (ask was above limit)
  sizeShares: number;             // identical share count for both legs
  entryTs: number;                // unix seconds
  trigger: 'strat_a' | 'strat_b'; // pass-through from the entry trigger
};
```

The existing `PaperPosition` type is removed. No consumers remain after the refactor.

### Engine state (`ts-server/src/engine.ts`)

```ts
// removed:
//   paperUp:   PaperPosition | null;
//   paperDown: PaperPosition | null;
//   btcAboveBandSince: number;  // still needed for strat_b — keep
//   btcBelowBandSince: number;  // still needed for strat_b — keep
// added:
paperPair: PaperPair | null;
```

`btcAboveBandSince` / `btcBelowBandSince` are retained because Strategy B (sustained-breakout entry) still reads them.

`paperRealizedPnl` and `paperBalance` are unchanged in meaning — they track cumulative paper PnL and the simulated paper wallet.

### Action discriminated union (`ts-server/src/strategy.ts`)

```ts
export type Action =
  | { kind: 'BuyPair';  mainSide: 'up' | 'down'; trigger: 'strat_a' | 'strat_b' }
  | { kind: 'SellPair'; reason: 'profit' | 'emergency' | 'resolution' };
```

The four-variant union (`BuyUp` / `BuyDown` / `SellUp` / `SellDown`) is removed. Every entry creates a pair; every exit closes the pair.

## Configuration

### New env vars (added to `STRAT_CFG`)

| Env var | Default | Internal field | Meaning |
|---|---|---|---|
| `STRAT_HEDGE_OFFSET` | `3` | `hedgeOffset` | Cents subtracted from `99 − main_entry_cents` to set opp-leg limit. |
| `STRAT_HEDGE_DELTA_MAIN` | `15` | `hedgeDeltaMain` | Cents above main entry that triggers profit exit (also the main-leg sell-limit price). |
| `STRAT_HEDGE_DELTA_OPP` | `8` | `hedgeDeltaOpp` | Cents in `(100 − main_entry_cents − delta_opp)` formula for opp-leg sell on profit exit. |
| `STRAT_HEDGE_EMERGENCY_MAIN` | `51` | `hedgeEmergencyMain` | If main bid ≤ this many cents, dump pair. Main-leg sell price. |
| `STRAT_HEDGE_EMERGENCY_OPP` | `57` | `hedgeEmergencyOpp` | Opp-leg sell price during emergency exit. |
| `STRAT_HEDGE_OPP_FLOOR` | `10` | `hedgeOppFloor` | Floor (cents) for opp-leg sell limit on profit exit when natural value is too low. |
| `STRAT_HEDGE_OPP_FLOOR_TRIGGER` | `8` | `hedgeOppFloorTrigger` | If `(100 − sell_main_cents) < this`, opp sells at the floor instead of the natural formula. |

All seven values are stored in cents in `StratCfg` and divided by 100 only at the comparison/fill site. This keeps the env values aligned with the spec's notation and avoids floating-point drift from premature conversion.

### Removed env vars (silently ignored if set)

- `STRAT_TAKE_PROFIT` — old single-leg take-profit threshold. No equivalent (replaced by delta-based profit exit).
- `STRAT_FLUSH_WINDOW_S` — old end-of-window flush. No equivalent (hedge holds to resolution instead).
- `STRAT_MAX_HOLD_S` — old time-based force-exit. No equivalent (hedge tolerates long holds because the opposite leg backstops losses).
- `STRAT_LOSS_COOLDOWN_S` — old whipsaw guard. No equivalent (single-pair-at-a-time already prevents whipsaw cascades).
- `STRAT_REVERSE_EXIT` — old reversal-exit toggle. No equivalent (cannot open a contrary pair while one is held).

The corresponding fields are dropped from `StratCfg`. A one-line deprecation comment is added near the top of `config.ts`.

### Retained env vars (entry logic unchanged)

`STRAT_AVG_GAP`, `STRAT_TARGET_GAP_A`, `STRAT_TARGET_GAP_B`, `STRAT_B_SUSTAIN_S`, `STRAT_MAX_ENTRY_PRICE`, `STRAT_MIN_TIME_TO_CLOSE_S`, `STRAT_MIN_TIME_FROM_OPEN_S`, `STRAT_DEAD_ZONE`.

Also retained: `STRAT_ENABLED`, `STRAT_SIZE_USD`, `STRAT_INITIAL_BALANCE`, `STRAT_LATENCY_MS`, `STRAT_FEE_RATE`.

## Entry flow

### `strategy.computeActions`

The function shape is unchanged: pure, no I/O, returns `Action[]`. The only semantic changes:

- Gates check `state.paperPair === null` instead of separate `paperUp` / `paperDown` flags. Both Strategy A (UP) and Strategy A (DOWN) — and likewise B (UP) and B (DOWN) — guard on the same `paperPair === null` predicate.
- When a gate passes, push `{ kind: 'BuyPair', mainSide: 'up' | 'down', trigger }`.
- All other gate conditions (`avgGap`, `targetGapA/B`, `bSustainSeconds`, `maxEntryPrice`, `minTimeToClose`, `minTimeFromOpen`, `deadZone`) are unchanged.
- `EngineStateForStrategy` drops `paperUp` / `paperDown` and adds `paperPair: PaperPair | null`.

### `engine.applyPaperAction(BuyPair)`

1. **Warmup gate** (unchanged): block for the first 300 s after engine start.
2. **inFlight dedupe**: keyed `'pair'` instead of per-side `'up'`/`'down'`. Since only one pair can be open and only one `BuyPair` can be in-flight, a single key suffices.
3. **Balance gate**: worst-case cost is `STRAT_SIZE_USD * (1 + STRAT_FEE_RATE) + sizeShares_max * (oppLimit_max + opp_fee_max)`. Conservative bound: `STRAT_SIZE_USD * 2 * (1 + STRAT_FEE_RATE)` — two legs, each capped at `STRAT_SIZE_USD` notional. Reject with a warn log if `paperBalance < bound`.
4. Schedule `doPaperFill(BuyPair)` via `setTimeout(STRAT_LATENCY_MS)`.

### `engine.doPaperFill(BuyPair)`

```ts
const mainBook = a.mainSide === 'up' ? state.upAsks : state.downAsks;
const oppBook  = a.mainSide === 'up' ? state.downAsks : state.upAsks;

if (mainBook.size === 0) { log warn 'no main asks'; return; }
const bestAskMain = minKey(mainBook);
if (bestAskMain > STRAT_CFG.maxEntryPrice) { log warn 'main ask drifted'; return; }

const mainEntryPrice = bestAskMain;
const sizeShares     = STRAT_SIZE_USD / mainEntryPrice;
const mainFee        = takerFee(sizeShares, mainEntryPrice);

const oppLimitCents = 99 - mainEntryPrice * 100 - STRAT_CFG.hedgeOffset;
const oppLimit      = clamp(oppLimitCents, 1, 99) / 100;

let oppEntryPrice: number | null = null;
let oppCost = 0;
let oppFee  = 0;
if (oppBook.size > 0) {
  const bestAskOpp = minKey(oppBook);
  if (bestAskOpp <= oppLimit) {
    oppEntryPrice = oppLimit;  // paper-mode assumption: fill at limit
    oppCost       = sizeShares * oppEntryPrice;
    oppFee        = takerFee(sizeShares, oppEntryPrice);
  }
}

state.paperBalance -= (STRAT_SIZE_USD + mainFee + oppCost + oppFee);
state.paperPair = {
  mainSide: a.mainSide,
  mainEntryPrice, oppEntryPrice,
  sizeShares,
  entryTs: now,
  trigger: a.trigger,
};
log info; broadcastStrategyState();
```

The "fill at oppLimit" assumption (rather than at `bestAskOpp`) is deliberate and documented:
- Matches the user's worked example exactly: opp leg pays exactly `oppLimit * sizeShares`.
- Models a maker-style limit order that rests in the book and fills at our price (Polymarket has no maker fee; we still apply the taker rate here for conservatism).
- Avoids divergence between paper sim and the spec.
- Live trading would need separate logic (post a real limit; cancel if unfilled by some deadline). Out of scope.

## Exit flow

### `engine.checkPaperExits`

Called from `flushOrderBook` (every 100 ms during book bursts).

```ts
if (state.paperPair === null) return;
const p = state.paperPair;
const mainBids = p.mainSide === 'up' ? state.upBids : state.downBids;
if (mainBids.size === 0) return;

const bestMainBid    = maxKey(mainBids);
const sellMainLimit  = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
const sellMainCents  = sellMainLimit * 100;
const inverseCents   = 100 - sellMainCents;
const sellOppCents   = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
  ? STRAT_CFG.hedgeOppFloor
  : 100 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeDeltaOpp;
const sellOppLimit   = clamp(sellOppCents, 1, 99) / 100;

if (bestMainBid >= sellMainLimit) {
  applyPaperAction({ kind: 'SellPair', reason: 'profit' });
} else if (bestMainBid <= STRAT_CFG.hedgeEmergencyMain / 100) {
  applyPaperAction({ kind: 'SellPair', reason: 'emergency' });
}
```

The `sellOppLimit` is computed at exit time, not entry time, so retuning `STRAT_HEDGE_DELTA_OPP` or `STRAT_HEDGE_OPP_FLOOR` takes effect on currently-held pairs. (Cheap to compute; no need to cache.)

### `engine.doPaperFill(SellPair)`

```ts
const p = state.paperPair;
if (p === null) return;

let mainSellPrice: number;
let oppSellPrice:  number;

switch (a.reason) {
  case 'profit':
    mainSellPrice = p.mainEntryPrice + STRAT_CFG.hedgeDeltaMain / 100;
    {
      const sellMainCents = mainSellPrice * 100;
      const inverseCents  = 100 - sellMainCents;
      const sellOppCents  = inverseCents < STRAT_CFG.hedgeOppFloorTrigger
        ? STRAT_CFG.hedgeOppFloor
        : 100 - p.mainEntryPrice * 100 - STRAT_CFG.hedgeDeltaOpp;
      oppSellPrice = clamp(sellOppCents, 1, 99) / 100;
    }
    break;
  case 'emergency':
    mainSellPrice = STRAT_CFG.hedgeEmergencyMain / 100;
    oppSellPrice  = STRAT_CFG.hedgeEmergencyOpp  / 100;
    break;
  case 'resolution':
    // Decided below using market resolution, not limit prices.
    break;
}

if (a.reason !== 'resolution') {
  const mainGross = p.sizeShares * mainSellPrice;
  const mainFee   = takerFee(p.sizeShares, mainSellPrice);
  let oppGross = 0, oppFee = 0;
  if (p.oppEntryPrice !== null) {
    oppGross = p.sizeShares * oppSellPrice;
    oppFee   = takerFee(p.sizeShares, oppSellPrice);
  }
  const proceeds = mainGross - mainFee + oppGross - oppFee;

  // PnL = proceeds − total_buy_cost (recomputed from pair fields)
  const buyMainFee = takerFee(p.sizeShares, p.mainEntryPrice);
  const buyOppCost = p.oppEntryPrice !== null ? p.sizeShares * p.oppEntryPrice : 0;
  const buyOppFee  = p.oppEntryPrice !== null ? takerFee(p.sizeShares, p.oppEntryPrice) : 0;
  const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
  const pnl = proceeds - totalCost;

  state.paperBalance     += proceeds;
  state.paperRealizedPnl += pnl;
  state.paperPair = null;
  log; broadcastStrategyState();
  return;
}

// resolution branch:
const ref = state.chainlinkPrice > 0 ? state.chainlinkPrice : state.btcPrice;
const upWon = ref > state.targetPrice;
const mainWon = (p.mainSide === 'up') === upWon;
const oppWon  = p.oppEntryPrice !== null && !mainWon;

const mainPayout = mainWon ? p.sizeShares : 0;
const oppPayout  = oppWon  ? p.sizeShares : 0;
const proceeds   = mainPayout + oppPayout;  // no fees on settlement

const buyMainFee = takerFee(p.sizeShares, p.mainEntryPrice);
const buyOppCost = p.oppEntryPrice !== null ? p.sizeShares * p.oppEntryPrice : 0;
const buyOppFee  = p.oppEntryPrice !== null ? takerFee(p.sizeShares, p.oppEntryPrice) : 0;
const totalCost  = STRAT_SIZE_USD + buyMainFee + buyOppCost + buyOppFee;
const pnl = proceeds - totalCost;

state.paperBalance     += proceeds;
state.paperRealizedPnl += pnl;
state.paperPair = null;
log; broadcastStrategyState();
```

### `engine.onMarketRotation`

```ts
if (state.paperPair !== null) {
  doPaperFill({ kind: 'SellPair', reason: 'resolution' });
}
// (existing book/target clearing unchanged)
```

## Worked example (regression-test target)

With defaults (`STRAT_SIZE_USD = 5`, `STRAT_FEE_RATE = 0.07`, hedge params at their defaults: offset=3, delta_main=15, delta_opp=8, emergency_main=51, emergency_opp=57, opp_floor=10, opp_floor_trigger=8):

**Entry.** Main UP best-ask = 0.80, opp DOWN best-ask = 0.15 (≤ oppLimit = 0.16). `sizeShares = 5 / 0.80 = 6.25`. `mainFee = 6.25 * 0.07 * 0.80 * 0.20 = 0.07`. `oppEntryPrice = 0.16` (limit fill). `oppCost = 6.25 * 0.16 = 1.0`. `oppFee = 6.25 * 0.07 * 0.16 * 0.84 = 0.0588`. Total debit = 5 + 0.07 + 1.0 + 0.0588 = **6.1288**.

**Profit exit.** Main UP bid climbs to ≥ 0.95. `sellMainCents = 95`, `inverseCents = 5 < 8` → `sellOppLimit = 0.10`. Main credit: `6.25 * 0.95 - 6.25 * 0.07 * 0.95 * 0.05 = 5.9375 - 0.0208 = 5.9167`. Opp credit: `6.25 * 0.10 - 6.25 * 0.07 * 0.10 * 0.90 = 0.625 - 0.039375 = 0.585625`. Proceeds = **6.502344**. PnL = **+0.3735**.

**Emergency exit.** Main UP bid drops to 0.51. Main credit: `6.25 * 0.51 - 6.25 * 0.07 * 0.51 * 0.49 = 3.1875 - 0.10933 = 3.07817`. Opp credit: `6.25 * 0.57 - 6.25 * 0.07 * 0.57 * 0.43 = 3.5625 - 0.10723 = 3.45527`. Proceeds = **6.5334**. PnL = **+0.4046**.

Both cases produce PnL above the user's worked-example targets; emergency exit produces a positive PnL because the opposite leg appreciated to 57c while the main leg fell to 51c.

## Wire format

### `ts-server/src/wire.ts`

`WireStrategy` change:

```ts
// removed:
//   has_paper_up: boolean;
//   has_paper_down: boolean;
//   paper_up_entry_price: number | null;
//   paper_down_entry_price: number | null;

// added:
paper_pair: {
  main_side: 'up' | 'down';
  main_entry_price: number;
  opp_entry_price: number | null;
  size_shares: number;
  entry_ts: number;
  trigger: 'strat_a' | 'strat_b';
} | null;
```

Both `engine.snapshot()` and `engine.broadcastStrategyState()` build this from `state.paperPair`.

### Frontend mirror

- `web/src/types.ts`: same field swap on the `StrategyEvent` and `WireStrategy` types.
- `web/src/store.ts`: `StrategyState.paperPair: { mainSide, mainEntryPrice, oppEntryPrice, sizeShares, entryTs, trigger } | null` (camelCased). Two assignment sites updated (snapshot handler, `strategy` event handler). Initial value `null`.
- `web/src/components/PriceBar.tsx`: `PaperBadge` reads `strategy.paperPair`. Renders `hold UP@80 + DOWN@16` (or `hold UP@80` if opp leg was skipped).

The wire change is breaking; server and frontend must be built and deployed together. (Already the case — FastAPI serves `web/dist/`.)

## Test plan

`ts-server/tests/strategy.test.ts` (entry gate behavior):
- Strategy A UP fires → returns `[{ kind: 'BuyPair', mainSide: 'up', trigger: 'strat_a' }]`.
- Strategy A DOWN fires → `mainSide: 'down'`.
- Strategy B fires after sustained breakout → `trigger: 'strat_b'`.
- Returns `[]` when `state.paperPair !== null`.
- Dead-zone, min-time-to-close, min-time-from-open, max-entry-price gates all block as before.

`ts-server/tests/paper-fill.test.ts` (paired fill behavior):
- Buy pair fills both legs when opp ask ≤ oppLimit; both `mainEntryPrice` and `oppEntryPrice` populated; balance debited correctly.
- Buy pair fills main-only when opp ask > oppLimit; `oppEntryPrice === null`; no opp cost debited.
- Buy pair rejects when main ask > `STRAT_MAX_ENTRY_PRICE` (same as today's behavior).
- Profit exit triggers at `mainBid >= mainEntry + deltaMain/100`; both legs sell at their computed limits.
- Emergency exit triggers at `mainBid <= emergencyMain/100`; both legs sell at emergency prices.
- Floor branch: with main entry = 0.80 and delta_main = 15, sellMainLimit = 0.95 → `100 - 95 = 5 < 8` → opp sells at 10c (matches user spec).
- Resolution: `chainlinkPrice > targetPrice` and `mainSide = 'up'` → main credited $1/share, opp $0. `chainlinkPrice < targetPrice` and `mainSide = 'up'` → opp credited $1/share, main $0.
- Resolution with `oppEntryPrice === null`: credit is $1/share only if main won, else $0.
- Worked-example regression test: end-to-end replay with defaults, `expect(...).toBeCloseTo(expectedPnl, 4)` for both profit and emergency scenarios.

Removed: every existing test that asserts `take_profit`, `flush_loser`, `max_hold`, `reversal`, `lossCooldownS`, or independent `paperUp` / `paperDown` lifecycles.

Untouched: `orderbook-coalesce.test.ts`, `pubsub.test.ts`, `models.test.ts` (none coupled to paper state).

## Risks and open questions

- **`fill at limit` vs `fill at book` divergence.** Paper sim fills opp leg and exit legs at the computed limit prices, not at the actual best-ask / best-bid. Live trading would post real limit orders and could end up partially filled or unfilled. Acceptable for paper; documented inline at the fill sites.
- **Stale `chainlinkPrice` at resolution.** If the Chainlink WS hasn't updated recently, the resolution-payout branch falls back to `btcPrice`. Could disagree with actual market resolution by a few cents around the boundary. Logged with the chosen reference price.
- **Single pair invariant.** Strategy A UP and Strategy A DOWN can no longer both fire in the same window. If both gates pass on the same tick, the first one in the `computeActions` order wins. Currently A-UP is checked before A-DOWN, then B-UP before B-DOWN — same ordering as today.
- **Frontend wire break.** Stale browser tabs will throw on the next strategy event after deploy. Mitigated by reload; not handled explicitly.
