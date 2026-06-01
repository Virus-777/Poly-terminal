# Resting-Limit Hedge Management (real mode)

**Date:** 2026-06-01
**Status:** Approved design — pending spec review
**Scope:** `ts-server` real-mode order lifecycle only. Paper mode untouched.

## Problem

Today real-mode exits are **reactive**: `engine.checkExits` watches the main bid on
every book flush and dispatches a `SellPair` (`profit` → GTC, `emergency` → FAK).
Emergency / profit / opp-sell orders are *pre-signed* in `OrderPipeline` but only
**posted at the moment a signal fires**.

We want a **resting-limit** model instead: the exit orders sit on the book as GTC
limit orders and fill passively when price reaches them. The bot must also adapt
the emergency orders to whether the pair is hedged (both legs filled) or unhedged
(opp BUY never filled).

## Decisions (locked with the user)

1. **Resting GTC limits** replace the reactive FAK-on-signal model.
2. **Opp-sell legs** (`profitOpp`, `emergencyOpp`) are SELLs on opp shares the bot
   does **not** own until the opp BUY limit fills. The CLOB rejects sells with no
   inventory, so they are posted **only after the fill-tracker confirms the opp
   BUY filled** — never at entry.
3. **Pessimistic → upgrade** hedge model. Start unhedged: emergency main rests at
   `unhedgedEmergencyMain` from entry. When opp fills, *upgrade* to hedged. This
   avoids any mid-window cancel race and matches "unhedged is the default".
4. **Hold-to-resolution preserved.** In the final `holdFinalSeconds` of the window,
   cancel resting profit/emergency sell limits so the position rides to resolution.
5. **Reactive exits removed.** `checkExits` no longer dispatches `profit`/`emergency`
   `SellPair`. The `thesisReversed` / `emergencyReversalBuffer` direction-gate is
   dropped (a resting limit has no "only if BTC crossed target" condition — it fills
   purely on price).

## Behavior model

### Entry — `RealExecutor.buyPair`

1. Post **main FAK** (immediate buy) — unchanged. Capture `mainOrderID`,
   `mainEntryPrice`, `sizeShares` from the FAK response (unchanged).
2. Post **opp BUY GTC limit** at `oppLimit` — unchanged. Capture `oppOrderID`,
   set `oppPostedLimit`.
3. Post **emergency main GTC SELL** on main shares at
   **`STRAT_CFG.unhedgedEmergencyMain / 100`** (30¢ default). Capture the order id
   into `mainEmergencyOrderID`.

`profitOpp` and `emergencyOpp` are **not** posted here (no opp inventory yet).

The pre-sign-everything-up-front block in the current `buyPair` is simplified:
sign + post the three orders above. `OrderPipeline` is still used (sign then
`postOrder`), but the `profitOpp` / `emergencyOpp` / hedged-`emergencyMain` signings
move to `onOppFilled`.

### Opp-fill upgrade — new `RealExecutor.onOppFilled(p)`

Triggered by `real-fill-tracker` when the opp BUY fills. Runs **once** (guard: skip
if `p.emergencyOppOrderID` is already set).

1. **Cancel** the unhedged emergency-main order: `cancelOrders([p.mainEmergencyOrderID])`.
2. **Repost emergency main GTC SELL** at **`hedgeEmergencyMain / 100`** (51¢).
   Overwrite `mainEmergencyOrderID` with the new id.
3. **Post emergency opp GTC SELL** on opp shares at **`hedgeEmergencyOpp / 100`**
   (57¢). Capture `emergencyOppOrderID`.
4. **Post profit opp GTC SELL** on opp shares at the profit price (current code uses
   `sellOppCents = 5` → 0.05; preserved unless the user revisits profit logic).
   Capture `profitOppOrderID`.

Each post is wrapped in try/catch; a failure logs and leaves the pair in a
recoverable state (the next tracker poll re-evaluates).

### Opp never fills

Nothing to cancel — the unhedged emergency-main limit rests at
`unhedgedEmergencyMain` all window. Matches "stays unhedged → sell limit at
`STRAT_UNHEDGED_EMERGENCY_MAIN`."

### Hold-to-resolution — `engine.checkExits`

`checkExits` is reduced to:
- Remove the `bestMainBid >= sellMainLimit` (profit) dispatch.
- Remove the `bestMainBid <= emergencyThreshold && thesisReversed` (emergency)
  dispatch and the entire `thesisReversed` / `emergencyReversalBuffer` block.
- In the final `holdFinalSeconds`: call `executor.cancelRestingSells(p)` **once**
  (guard via a new `p.holdFinalCancelled` flag), then return. This cancels the
  resting profit + emergency sell limits (`mainEmergencyOrderID`,
  `emergencyOppOrderID`, `profitOppOrderID`). The opp BUY (`oppOrderID`) is left
  resting — a last-second opp fill just means both legs ride to resolution, which
  pays out fine.

### Resolution / rotation — `RealExecutor.sellPair('resolution')`

Before clearing pair state, best-effort `cancelRestingSells(p)` (plus the opp BUY)
so no orders orphan onto the resolved market. Errors ignored (the market may have
already auto-cancelled them on resolution).

## PnL accounting (async)

Today PnL is computed synchronously: the emergency FAK response gives exact
proceeds, and resolution computes payouts. In the resting model, sells fill
**asynchronously** and are observed by `real-fill-tracker` via position deltas, not
an SDK response.

**Approach:** every resting limit's price is known to us, so the tracker attributes
proceeds at the **known limit price** when it detects a leg filled (orderID
disappeared from open orders **and** the corresponding position shrank). Realized
PnL is computed when the pair **fully closes**:

```
cost      = mainEntryPrice * sizeShares + (oppHeld ? oppEntryPrice * sizeShares : 0)
proceeds  = Σ (filled resting-sell limit price * shares sold)
          + Σ (resolution payouts for any shares still held at rotation)
pnl       = proceeds - cost
state.realRealizedPnl += pnl
```

- A resting **emergency main** fill at 30¢/51¢ → proceeds += `price * sizeShares`.
- A resting **emergency opp** fill at 57¢ → proceeds += `price * sizeShares`.
- A resting **profit opp** fill → proceeds += `price * sizeShares`.
- Any leg still held at rotation → resolution payout (`$1 * shares` if its side
  won, else `0`), as in the existing `resolution` branch.

The tracker records `pnl`, calls `engine.recordPnlPoint()`, updates
`lastProfitExitTs` when `pnl > 0`, broadcasts trades + strategy state, and sets
`state.pair = null` — mirroring the bookkeeping that `sellPair` does today.

> The existing `sellPair('resolution')` branch stays as the path for the
> *rotation-driven* close (`onRotation`). It computes payouts for whatever shares
> remain and must also credit any resting-sell proceeds that filled earlier in the
> window. This is the same proceeds-attribution logic — factor it into a shared
> helper so the tracker-close path and the resolution path agree.

## Where logic lives

- **`RealExecutor`** owns every CLOB call: `buyPair`, `onOppFilled`,
  `cancelRestingSells`, `sellPair('resolution')`. It is the only thing that signs,
  posts, or cancels.
- **`real-fill-tracker`** stays an observer. On opp-fill it calls
  `executor.onOppFilled(p)`. On resting-sell fills it attributes proceeds and, on
  full close, finalizes PnL. It needs a handle to the executor (passed in via the
  worker's deps or reachable through the engine).

## State changes (`models.ts` `Pair`)

Reuse existing `*OrderID` fields (`oppOrderID`, `profitOppOrderID`,
`emergencyOppOrderID`, `mainEmergencyOrderID`). Add:

- `hedgedUpgraded?: boolean` — set once `onOppFilled` completes; idempotency guard.
- `holdFinalCancelled?: boolean` — set once hold-final cancellation runs.
- Proceeds accumulator for async PnL, e.g. `restingProceeds?: number` (sum of filled
  resting-sell proceeds), so the close path can compute final PnL without re-deriving.

`mainExit` semantics: in the resting model an emergency-main fill no longer goes
through the FAK branch that sets `mainExit`. The "half-closed" concept is now
represented by position deltas the tracker observes. Decide during implementation
whether to keep `mainExit` (set it when the tracker sees emergency-main fill while
opp still held) or retire it in favor of pure position-delta accounting. Keeping it
preserves the I2 guard in the tracker ("skip opp reconciliation if half-closed").

## Out of scope

- Paper mode (`executor-paper.ts`) — unchanged.
- Profit-leg pricing redesign (`sellOppCents = 5`). Preserved as-is; flagged for a
  later pass if the user wants to revisit profit semantics now that `profitMain` was
  removed.
- Partial resting-fill handling beyond what the tracker's existing position-delta
  reconciliation already covers.

## Testing

- Unit: `onOppFilled` cancels the unhedged main and posts three hedged legs at the
  correct prices (mock `clob`).
- Unit: `cancelRestingSells` cancels exactly the resting sell IDs, leaves the opp BUY.
- Unit: PnL attribution — emergency-main-only fill (unhedged close), full hedged
  close via resting sells, and rotation-driven resolution all produce the same PnL
  a synchronous calc would.
- Unit: idempotency — `onOppFilled` and hold-final cancel run at most once.
- Tracker test: opp-fill detection invokes `onOppFilled`; resting-sell disappearance
  + position shrink finalizes the pair.
