# Real trading mode for ts-server

**Date:** 2026-05-30
**Author:** brainstorming session (Justin + Claude)
**Scope:** `ts-server/` only. Python build untouched. Strategy logic untouched.

## Goal

Add a real-trading path to ts-server alongside the existing paper simulator.
Routing is controlled by a single mode flag (`PAPER_MODE`). Strategy decisions,
state shape, and dashboard wiring are mode-agnostic. The execution layer
splits into two implementations behind a common interface.

Latency on the hot path is the second design driver. All order signing
(`createOrder` / `createMarketOrder`) runs concurrently with the action that
triggers it, so that posting (`postOrder` / `postOrders`) is the only thing
on the critical path between strategy decision and order arrival at the CLOB.

## Non-goals

- No changes to `src/strategy.ts` or the rule set in `strategy.test.ts`.
- No new env vars beyond `PAPER_MODE`. Every existing `STRAT_*` knob applies
  to both modes with identical semantics.
- No multi-pair concurrent positions — single-pair invariant kept.
- No pre-signing of speculative orders before the strategy decides. The
  pipeline pre-signs only orders implied by the action already chosen.
- No user-channel WS for fill events. 500ms polling of `getOpenOrders` +
  Data API positions is sufficient for 5-minute windows. WS upgrade is a
  follow-up.
- Python build and the `web/` Python dashboard wiring are out of scope.

## Mode toggle

`PAPER_MODE` (default `1`) sets the boot value. The dashboard `⚙ Config`
modal exposes the same flag live via the existing `updateStratCfg` mutator.
`STRAT_CFG.paperMode` is the authoritative runtime value. Live edits emit
the existing `strat_cfg` event so all clients reflect the change.

The mode of an open pair is **captured at `BuyPair` time and frozen** —
stored as `pair.mode`. Flipping the toggle mid-window never half-converts an
open position; the open pair finishes via the executor it was opened with,
and the next `BuyPair` picks up the new mode.

`engine.clob === null` in real mode (no key, lib missing, transient auth
failure) → strategy worker logs a warning once and no-ops. No auto-fallback
to paper. Toggling back to paper unblocks normal paper fills.

## Order types

Real mode uses two CLOB order types, both via `@polymarket/clob-client-v2`:

| Order                 | Type | Created by                          |
|-----------------------|------|-------------------------------------|
| Main BUY (entry)      | FAK  | `clob.createMarketOrder` (V2)       |
| Opp BUY (hedge)       | GTC  | `clob.createOrder`                  |
| Profit-main SELL      | GTC  | `clob.createOrder`                  |
| Profit-opp SELL       | GTC  | `clob.createOrder`                  |
| Emergency-main SELL   | FAK  | `clob.createMarketOrder` (V2)       |
| Emergency-opp SELL    | GTC  | `clob.createOrder`                  |

FAK accepts partial fills and cancels the remainder. The bot uses the
returned `makingAmount` as the authoritative fill size for the leg.

The `STRAT_LATENCY_MS` simulated round-trip is **paper-mode only**. Real
mode runs `postOrder` immediately when an action arrives — no `setTimeout`
gate between decision and post.

## Architecture

### New modules

- **`src/executor.ts`** — `IExecutor` interface:
  ```ts
  interface IExecutor {
    applyAction(a: Action): Promise<void>;
    onRotation(): Promise<void>;
    onOrderBookFlush(): void;
  }
  function selectExecutor(engine: BotEngine, a: Action | null): IExecutor;
  ```
  Routing rules:
  - `BuyPair` → reads `STRAT_CFG.paperMode`. New pairs follow the global
    flag.
  - `SellPair` → reads `engine.state.pair.mode`. Open pairs always exit via
    the executor they were opened with, regardless of the live toggle.
  - `null` action (used by `engine.onMarketRotation` + tick-driven
    `onOrderBookFlush`) → reads `engine.state.pair?.mode` when a pair is
    open; falls back to `STRAT_CFG.paperMode` when no pair exists (so the
    paper executor's idle hooks still run when nothing's open).
  - Real mode + `engine.clob === null` → the factory returns
    `PaperExecutor` for `null` / `SellPair` (so idle hooks don't crash) but
    `BuyPair` is blocked one level up in `workers/strategy.ts`. See the
    "Mode switching" section.

  Both executors are constructed once inside `engine.start()` and stored
  on the engine (`engine.paperExecutor`, `engine.realExecutor`).
  `selectExecutor` is a pure routing function — no allocations per call.
  Important because `engine.flushOrderBook()` calls
  `selectExecutor(engine, null).onOrderBookFlush()` every 100ms.

  `RealExecutor.onOrderBookFlush()` is a no-op — real-mode fill detection
  runs in the dedicated `real-fill-tracker` worker, not on book updates.
  `PaperExecutor.onOrderBookFlush()` does paper-specific opp-fill polling
  (`tryFillPendingOpp`, `tryFillPendingOppSell`).

  `engine.checkExits` (renamed from `checkPaperExits`) stays on the engine
  and is mode-agnostic. It watches the main-side bid every flush and
  dispatches `SellPair` actions. Those actions then route through
  `selectExecutor(engine, action)` to the correct executor based on
  `pair.mode`.

- **`src/executor-paper.ts`** — `PaperExecutor`. Holds the current paper-fill
  logic (`doPaperFill`, `tryFillPendingOpp`, `tryFillPendingOppSell`,
  `checkPaperExits`, paper-side `onRotation`) lifted from `engine.ts`
  essentially unchanged. Owns the 200ms latency simulation here, only here.

- **`src/executor-real.ts`** — `RealExecutor`. Drives the SDK via the
  pipeline. No latency simulation.

- **`src/order-pipeline.ts`** — `OrderPipeline` class. Owns the per-pair
  pre-signed-order cache. Public API:
  ```ts
  class OrderPipeline {
    signMainFak(args: { side; tokenID; amount; price }): Promise<SignedOrder>;
    signLimit(intent: PipelineIntent, args: { side; tokenID; price; size }): Promise<SignedOrder>;
    getSigned(intent: PipelineIntent): SignedOrder | null;
    clear(): void;
  }
  type PipelineIntent = 'opp' | 'profitMain' | 'profitOpp' | 'emergencyOpp';
  ```
  Every `createOrder` / `createMarketOrder` call goes through here. Internal
  cache is `Map<PipelineIntent, SignedOrder>`; signing kicks off
  asynchronously and the cache populates when the promise resolves.

- **`src/workers/real-fill-tracker.ts`** — new worker. Polls
  `getOpenOrders` + Data API positions every 500ms while a real pair is
  open. Idles when no pair is open. Updates `state.pair` when legs fill or
  disappear.

### Files changed

- **`engine.ts`** (slims by ~250 lines):
  - Lifts paper-specific helpers into `executor-paper.ts`.
  - `applyAction(a)` → `selectExecutor(this).applyAction(a)`.
  - `onMarketRotation(market)` → calls `executor.onRotation()` after the
    common cleanup (target reset, OB clear, rotation marker).
  - `flushOrderBook()` calls `executor.onOrderBookFlush()` instead of the
    inline `tryFillPendingOpp` / `tryFillPendingOppSell` / `checkPaperExits`.
  - `checkPaperExits` renamed → `checkExits` (mode-agnostic), still called
    from `flushOrderBook`. Internal routing reads `pair.mode`, not
    `STRAT_CFG.paperMode`, so open real pairs exit via real SDK calls
    regardless of the global flag.

- **`config.ts`**:
  - `StratCfg` gains `paperMode: boolean`.
  - Default: `bool1('PAPER_MODE', '1')`.
  - `STRAT_META.paperMode` rendered in the Master section above
    `Strategy enabled`.

- **`models.ts`**:
  - `PaperPair` → `Pair`. Fields:
    ```ts
    type Pair = {
      mainSide: 'up' | 'down';
      mainEntryPrice: number;
      oppEntryPrice: number | null;
      sizeShares: number;
      entryTs: number;
      trigger: 'strat_a' | 'strat_b';
      mainExit: { sellPrice; proceeds; oppSellLimit; ts } | null;
      mode: 'paper' | 'real';           // frozen at BuyPair time
      mainOrderID?: string;             // real-mode tracking; undefined in paper
      oppOrderID?: string;
      profitMainOrderID?: string;
      profitOppOrderID?: string;
      emergencyOppOrderID?: string;
    };
    ```

- **`wire.ts`** — `paper_pair` → `pair`; add `mode`, `paper_mode`,
  `real_balance`, `real_realized_pnl` to the `strategy` event and snapshot.
  `trade` and `pnlHistory` entries gain optional `mode: 'paper' | 'real'`
  (backward-compatible — frontend ignores unknown fields today).

- **`workers/index.ts`** — spawn `workerRealFillTracker` alongside the
  existing seven.

- **`workers/strategy.ts`** — branch on `STRAT_CFG.paperMode`: if real,
  gate `engine.clob !== null` before dispatching; if not authed, log
  warning (once) and skip.

- **`persistence.ts`** — add optional `realRealizedPnl` to the save blob.
  Missing on load → 0. No migration step.

- **Frontend (`web/src/`)**:
  - `store.ts` / `types.ts` — rename `paperPair → pair`, `balance → paperBalance`,
    `realizedPnl → paperRealizedPnl`, add `realBalance`, `realRealizedPnl`,
    `mode`, `paperMode`.
  - `PriceBar.tsx` — mode badge: PAPER in slate, REAL in red.
  - The strategy panel shows the active mode's ledger large, the
    other-mode ledger small underneath.
  - The `⚙ Config` modal renders `paperMode` automatically from the
    `STRAT_META` traversal — no bespoke component.

## State model

### `Pair` (single source of truth)

Replaces `paperPair`. Mode-agnostic. Strategy reads `state.pair`. The
single-pair invariant (`if state.pair !== null return []`) is unchanged.

### Ledgers

- `paperBalance` — STRAT_INITIAL_BALANCE-seeded simulated wallet. Only
  moves on paper fills. Persisted.
- `paperRealizedPnl` — only accumulates from paper fills. Persisted.
- `realRealizedPnl` — new. Only accumulates from real fills. Persisted.
- `state.balance` — existing field, already populated by `positions-loop`
  from `getBalanceAllowance(COLLATERAL)`. This is the live SDK balance.
  Surfaced in the `strategy` event as `real_balance`.
- `lastProfitExitTs` — shared across modes; only used for cooldown timing,
  strategy doesn't care which mode produced the exit.

`pnlHistory` and `tradeEvents` stay as a single timeline. Each entry gains
an optional `mode` tag for future filtering / color-coding. Backward-
compatible.

## Pre-sign pipeline behavior

### On `BuyPair { mainSide, trigger }`

```
t=0   RealExecutor.applyAction({ BuyPair })
      ├─ snapshot bestAsk(main) → mainPriceCap (FAK worst-price)
      ├─ sizeSharesEst = STRAT_CFG.sizeUsd / mainPriceCap
      ├─ kick off CONCURRENTLY:
      │    A) pipeline.signMainFak({ side: BUY, mainToken,
      │                              amount: sizeUsd, price: mainPriceCap })
      │    B) pipeline.signLimit('emergencyOpp', { side: SELL, oppToken,
      │                          price: hedgeEmergencyOpp/100,
      │                          size: sizeSharesEst })   // re-signed later
      │
t≈Δ₁  A resolves
      ├─ clob.postOrder(A, FAK) fires immediately
      │
t≈Δ₂  main FAK response → { makingAmount, takingAmount, status }
      ├─ if makingAmount == 0 → log, pipeline.clear(), abort
      ├─ else derive:
      │    sizeShares    = makingAmount
      │    mainEntryPrice = takingAmount / makingAmount
      ├─ engine.state.pair = {
      │     mainSide, mainEntryPrice, oppEntryPrice: null,
      │     sizeShares, entryTs: now, trigger, mainExit: null,
      │     mode: 'real', mainOrderID: response.orderID,
      │  }
      ├─ kick off CONCURRENTLY for ALL post-entry orders:
      │    C) signLimit('opp',         BUY,  oppToken, oppLimit(mainEntryPrice), sizeShares)
      │    D) signLimit('profitMain',  SELL, mainToken, entry + deltaMain/100,   sizeShares)
      │    E) signLimit('profitOpp',   SELL, oppToken,  computed-from-entry,     sizeShares)
      │    F) re-sign 'emergencyOpp'   SELL, oppToken,  hedgeEmergencyOpp/100,   sizeShares
      │
t≈Δ₃  C resolves → clob.postOrder(C, GTC) fires immediately (opp BUY)
      ├─ pair.oppOrderID = postResponse.orderID
      ├─ oppEntryPrice stays null until real-fill-tracker confirms the fill
      D, E, F: kept in pipeline cache; NOT posted; standing by for exit signals.
```

**Latency win:** the dominant cost on the hot path is the main FAK
round-trip (Δ₂). Opp signing (~10–50ms) runs concurrently with the FAK
round-trip, so the opp `postOrder` fires within a few ms of the FAK
response landing. No serial signing on the hot path.

**Opp price uses actual main fill price** (re-signed after main fills, not
the pre-decision estimate). Confirmed in brainstorm — accepts the small
extra signing wait for hedge-size correctness.

**Emergency-opp pre-signed before main fills** uses `sizeSharesEst`. Size
mismatch handled by re-signing at step F with the actual `sizeShares`
(~50ms wasted CPU on the first sign, no network cost; gained at emergency
fire-time as no signing latency).

### On `SellPair { profit }`

`clob.postOrders([profitMain, profitOpp], postOnly=false)` — single batch
RPC, both pre-signed. Fill detection via tracker (see below).

### On `SellPair { emergency }`

Re-sign mainEmergencyFak with current best-bid as worst-price (price moves
fast; can't pre-sign because the cap drifts). Concurrently post the
pre-signed emergencyOpp. After main FAK response, tracker handles the
resting opp limit's fill as a separate event.

### On `SellPair { resolution }`

No SDK calls. Settlement is automatic; tracker reads positions after
rotation and updates `pair = null`, accumulates `realRealizedPnl`.

### Pipeline reset

`pipeline.clear()` is called whenever:
- `pair = null` (any pair close — profit, emergency, resolution),
- a `BuyPair` is rejected (FAK returned 0),
- an unrecoverable SDK error fires inside `RealExecutor`.

All cached `SignedOrder`s are dropped. Un-posted signed orders never reach
the CLOB so there's nothing to cancel at the wallet.

## Fill tracking

### Sources of truth (authority order)

1. `postOrder` / `postOrders` synchronous response — `{ status,
   makingAmount, takingAmount, orderID }`. For FAK, status is terminal
   ("matched" / "unmatched"). For GTC, status is "live" (resting) or
   "matched" if it crossed on entry.
2. `getOpenOrders` — orderID was live, no longer in the list → terminated
   (fill or cancel).
3. Data API positions — authoritative share count per token. Already
   polled by `positions-loop`.
4. `getTrades` — fill history. Tiebreaker between fill and cancel when an
   orderID drops off open-orders.

### `real-fill-tracker` worker

```
loop while !signal.aborted:
  if state.pair === null || state.pair.mode !== 'real':
    await sleep(500)  // idle
    continue
  await sleep(500)
  oo   = await clob.getOpenOrders({ market: pair.conditionId })
  posn = await fetchPositions(WALLET_ADDR)
  for each tracked orderID in pair:
    if id was in last-tick oo but not in current oo:
      → check getTrades + position delta to confirm fill vs cancel
      → if filled: handleLegFill(intent, fillPrice, fillSize)
  reconcile position counts vs pair.sizeShares; surface partial-fill state
```

**Cadence:** 500ms while pair open, 0 RPC when idle. ~4 calls/sec per
active pair. Acceptable load.

### `handleLegFill(intent, price, size)`

| Intent          | State mutation                                                            |
|-----------------|---------------------------------------------------------------------------|
| `opp`           | `pair.oppEntryPrice = price`. Broadcast `trade { opp, 'buy' }`.           |
| `profitMain`    | `pair.mainExit = { sellPrice, proceeds, ... }`. If `profitOpp` already filled → close pair, realize PnL. Else wait. |
| `profitOpp`     | Symmetric — if main filled → close + realize. Else wait.                  |
| `emergencyOpp`  | Close pair, realize PnL (main FAK already credited synchronously when emergency fired). |

### Atomic close caveat

Profit exit posts both legs as a batch. CLOB doesn't guarantee atomic
match — each leg can fill independently. Tracker waits for both before
realizing the round-trip PnL. If the second never fills before rotation,
resolution handles it (per "hold for resolution" policy).

Partial fill of either leg (GTC didn't fully match) → leave remainder
resting; resolution covers.

### On rotation with real pair open

`RealExecutor.onRotation()`:
1. Computes resolution payouts identically to paper (Chainlink-vs-target,
   mirrors `doPaperFill { reason: 'resolution' }`).
2. Realizes PnL into `realRealizedPnl`. Persists.
3. Sets `pair = null`. Clears pipeline.
4. Final tracker pass after rotation reconciles via `getBalanceAllowance`
   and the Data API positions.

Open GTC limits against the now-expired market are left to expire
naturally — no cancel call (per "hold for resolution").

## Mode switching semantics

**PAPER → REAL:**
- Toggle accepted any time. No guard.
- Open paper pair stays paper-managed until closed naturally. Real
  executor selected from next `BuyPair`. `pair.mode = 'paper'` is frozen.
- `engine.clob === null` at flip → toggle accepted; strategy logs warning
  + no-ops until clob authed.

**REAL → PAPER:**
- Toggle accepted any time.
- Open real pair stays real-managed (tracker keeps polling; exits go via
  SDK). Paper executor selected from next `BuyPair`. `pair.mode = 'real'`
  is frozen.
- Pre-signed un-posted orders dropped locally; no wallet-side cleanup.

**Mid-flow flip:** `RealExecutor.applyAction` runs as a single async
sequence. Toggle flips during an await → the in-flight action completes
unchanged. Next `applyAction` picks up the new mode.

**Strategy ledger view:** strategy event always carries both
`paper_balance` / `paper_realized_pnl` AND `real_balance` /
`real_realized_pnl`. Frontend features the active-mode ledger large; the
other-mode ledger shows small under it.

## Config & wire surface

### `.env`

```
# Paper / real toggle. 1 (default) = simulate fills against local order book.
# 0 = route every fill through @polymarket/clob-client-v2.
# Live-editable from the dashboard ⚙ Config modal. Open pairs finish in the
# mode they were entered in.
PAPER_MODE=1
```

No other env vars added.

### `STRAT_CFG` additions

```ts
type StratCfg = {
  ...existing...,
  paperMode: boolean;   // bool1('PAPER_MODE', '1')
};

STRAT_META.paperMode = {
  label: 'Paper mode',
  section: 'Master',
  unit: '',
  kind: 'bool',
  description: 'Off = route real orders via Polymarket SDK (FAK market, ' +
               'GTC limits). On = simulate locally. Live-editable, but ' +
               'only takes effect on the NEXT pair entry — open pairs ' +
               'finish in whichever mode they were entered.',
};
```

### Wire format

```ts
type WireStrategy = {
  mode: 'paper' | 'real';        // derived from STRAT_CFG.paperMode
  enabled: boolean;
  size_usd: number;
  latency_ms: number;            // displayed but inert in real mode
  paper_mode: boolean;           // raw cfg flag (mirrors mode)
  paper_balance: number;         // was 'balance'
  paper_realized_pnl: number;    // was 'realized_pnl'
  real_balance: number;          // mirrors state.balance (SDK)
  real_realized_pnl: number;     // accumulates from real fills only
  pair: WirePair | null;         // was 'paper_pair'
};

type WirePair = {
  ...existing fields...,
  mode: 'paper' | 'real';
  main_order_id?: string;
  opp_order_id?: string;
  profit_main_order_id?: string;
  profit_opp_order_id?: string;
  emergency_opp_order_id?: string;
};
```

`trade` and `pnlHistory` entries gain optional `mode: 'paper' | 'real'`.

### Persistence

```ts
type PersistedState = {
  ...existing fields...,
  realRealizedPnl?: number;   // default 0 if missing
};
```

Existing saved files load cleanly (missing field → 0). Future saves include
the new field. No migration step.

## Testing

### Backend (vitest, `ts-server/tests/`)

- **`executor-paper.test.ts`** — rename of `paper-fill.test.ts`. Import
  surface changes to `PaperExecutor.applyAction`. Existing assertions
  unchanged. Guards the cut/paste from `engine.ts`.

- **`executor-real.test.ts`** *(new)* — covers `RealExecutor` against a
  mocked `ClobClient`. Cases:
  - BuyPair → main FAK posts; opp signing kicks off concurrently;
    `pair.sizeShares` matches `makingAmount`.
  - BuyPair → FAK `makingAmount = 0` → no opp posted, `pair` null, log.
  - BuyPair → FAK partial fill (≠ estimate) → opp + emergencyOpp re-signed
    at actual size.
  - SellPair { profit } → `postOrders([profitMain, profitOpp])` with cached
    SignedOrders.
  - SellPair { emergency } → fresh main FAK with current best-bid cap;
    pre-signed emergencyOpp posted concurrently.
  - SellPair { resolution } → no SDK calls; state mutation +
    realRealizedPnl accumulation.
  - `engine.clob === null` with paperMode=false → `applyAction` returns
    with log, no state mutation.

- **`order-pipeline.test.ts`** *(new)* — covers `OrderPipeline` in
  isolation. Cases:
  - `signMainFak` → `createMarketOrder` called with `UserMarketOrderV2`
    (BUY: amount=$, SELL: amount=shares, side, FAK).
  - `signLimit('profitMain', ...)` → `createOrder` with GTC, correct
    price/size/side.
  - `getSigned(intent)` returns cached order; idempotent.
  - `clear()` empties cache.
  - Concurrent `signMainFak` + `signLimit('emergencyOpp', ...)` → both
    fire in parallel.

- **`real-fill-tracker.test.ts`** *(new)* — covers polling loop with mocked
  `getOpenOrders` + `fetchPositions`. Cases:
  - Opp orderID disappears from open orders + opp-token position grew →
    `pair.oppEntryPrice` set, trade event emitted.
  - profitMain + profitOpp both fill same tick → pair closes,
    realRealizedPnl += pnl, `pair = null`.
  - profitMain fills, profitOpp not → pair stays half-closed.
  - No pair open → tracker idles (zero RPC).

- **`strategy.test.ts`** — search-and-replace `paperPair` → `pair` in test
  setup. Strategy logic untouched.

- **`orderbook-coalesce.test.ts`**, **`pubsub.test.ts`**, **`models.test.ts`**
  — unchanged.

### Frontend (vitest, `web/src/`)

- **`store.test.ts`** — add cases: snapshot with `mode: 'real'` → store
  renders `realBalance` as active ledger; flip via `strategy` event. Rename
  `paperPair` reads to `pair`.

- **`format.test.ts`** — unchanged.

### Manual smoke test before shipping

1. Boot with `PAPER_MODE=1`. Verify badge says PAPER. Indistinguishable
   from current main.
2. Live-flip to real with no key set. Verify warning log, no orders, signal
   blocked.
3. Set `PRIVATE_KEY` + restart with `PAPER_MODE=0`. Verify CLOB auth, badge
   says REAL.
4. Wait for BuyPair. Verify in logs: signing + main FAK + opp post all
   inside ~1 round-trip of the strategy decision. Verify resting opp limit
   via `getOpenOrders` or Polymarket UI.
5. Wait for profit exit. Verify batch post, tracker fills, `pair = null`,
   `realRealizedPnl` updates.
6. Wait for emergency exit on a separate pair. Verify main FAK fires; opp
   emergency limit rests; tracker handles eventual fill.
7. Flip back to paper mid-session. Verify open real pair finishes via real
   path; next BuyPair goes paper.

Use `STRAT_SIZE_USD=5` (Polymarket minimum) for the smoke run.

## Open follow-ups (out of scope here)

- User-channel WS (`wss://ws-subscriptions-clob.polymarket.com/ws/user`)
  for sub-100ms fill events. Replaces the 500ms polling loop in
  `real-fill-tracker`. Requires auth, reconnect, message routing.
- Multi-pair concurrent positions.
- Pre-signing speculative orders before strategy decides (requires
  strategy changes).
- Real backtests against the new executor (mocks cover unit-level
  behavior).
