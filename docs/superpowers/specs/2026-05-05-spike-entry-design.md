# Spike-triggered immediate entry

**Date:** 2026-05-05
**Status:** approved (brainstorming → writing-plans next)
**Scope:** one PR / one branch — adds a fast-path entry; no changes to existing fair-value logic

## Problem

Strategy v2 enters via fair-value math: compute σ over a 60-second BTC
spot history, derive `fair_up = N((btc - target) / (σ √T))`, check
`edge = fair − ask` against a 4¢ minimum, and pick max-edge side.

This works for slow-moving regimes but is too sluggish during sharp BTC
moves:

- σ has a 60-second lookback, so a +$15 spike in 2 seconds barely
  registers in the standard deviation; the model under-prices the
  resulting confidence.
- The order book lags the spot price by ~hundreds of ms; in those
  ms-long windows the side-that-just-became-favorite is briefly
  mispriced.
- The `min_edge` gate filters small absolute edges even when the
  directional signal is unambiguous.

Operator observation: BTC chart screenshots show recurring `|Δ| ≥ $10`
moves over 2-3 seconds. After such a move, the binary share price on the
post-spike in-the-money side reliably climbs hard. The bot misses these.

## Goal

When BTC moves rapidly (`|change_2s| ≥ 10` USD), enter the side that's
in-the-money *after* the move at top size ($8) immediately, without
running the fair-value math. Every existing risk and sanity gate still
applies.

No change to the fair-value entry path; the spike entry runs first as a
fast-path and falls through if it doesn't fire.

## Design

### 1. Pure decision function — new module `strategy_spike.py`

Mirrors the `strategy_pricing.py` / `strategy_signals.py` pattern: pure
function, no project imports, no I/O.

```python
"""Strategy v2 spike-entry decision — pure function, no project imports, no I/O."""
from __future__ import annotations

from typing import Optional


def should_spike_enter(
    *,
    change_2s:    float,
    btc_price:    float,
    target_price: float,
    threshold:    float,
) -> Optional[str]:
    """Decide whether a spike-triggered fast entry should fire.

    Returns "UP" or "DOWN" if the recent 2-3s BTC change exceeds
    `threshold` (in USD) and BTC is on a clear side of target.
    The returned side is the in-the-money-after-spike side — i.e.
    whichever direction the post-spike price favors, regardless of
    which way the spike moved (a sharp drop that leaves BTC still
    above target still returns "UP").

    Returns None if:
      - `|change_2s|` is below threshold
      - `target_price` is 0 (no reference point yet — window pre-bind)
      - `btc_price` exactly equals `target_price` (no clear side)
    """
    if abs(change_2s) < threshold:        return None
    if target_price <= 0:                 return None
    if btc_price > target_price:          return "UP"
    if btc_price < target_price:          return "DOWN"
    return None
```

The spike-direction `change_2s` sign is **deliberately not consulted**
beyond magnitude. This is option B from the brainstorming Q2 — what
matters is where BTC ends up relative to target, not which way it just
moved. Three cases:

| Pre-spike state | Spike | Post-spike | `should_spike_enter` returns | Reasoning |
|---|---|---|---|---|
| BTC at +$2 above target | +$12 | +$14 | **"UP"** | reinforced ITM |
| BTC at +$5 above target | −$12 | −$7 | **"DOWN"** | crossed target |
| BTC at +$50 above target | −$10 | +$40 | **"UP"** | still ITM, just shaken |
| BTC at target exactly | +$10 | +$10 | "UP" (post-spike btc > tgt) | normal |
| BTC at target exactly | 0 | 0 | None | no movement, no side |

The cross-target case (row 2) is the highest-value scenario — it's
exactly when the binary share price moves the most.

### 2. Config

One new tunable. The size reuses an existing constant.

```python
# config.py — add to the Strategy v2 block
STRAT_SPIKE_THRESHOLD = float(os.getenv("STRAT_SPIKE_THRESHOLD", "10.0"))
```

Spike entries always size at `STRAT_SIZE_T4_USD` ($8 default). The user
explicitly chose flat top-tier sizing in brainstorming Q3 — the trigger
itself is the conviction signal, no need to rederive it via
`compute_size`.

`.env.example` gets one line documenting it:

```
# Spike-entry trigger: |2-second BTC change| in USD that fires an
# immediate top-tier entry on the post-spike in-the-money side, skipping
# the fair-value edge gate. Higher = fewer trips, smaller = faster
# reaction with more false positives.
STRAT_SPIKE_THRESHOLD=10.0
```

### 3. Wiring into `_check_main_signal`

The spike check runs **after** the existing exit / risk / book-sanity
checks but **before** the fair-value computation. If it fires, we
`_place_buy` and return; if not, the existing fair-value path runs
unchanged.

```python
# strategy.py — inside _check_main_signal, after _book_sane() check:

# ── 4b. Spike-entry fast-path ────────────────────────────────────
spike_side = should_spike_enter(
    change_2s=change_2s,
    btc_price=btc_price,
    target_price=self.state.target_price,
    threshold=STRAT_SPIKE_THRESHOLD,
)
if spike_side is not None:
    # Hedge-off + pyramid-off: skip if we'd double up or hedge.
    has_this = (self.state.auto.holding_up   if spike_side == "UP"
                else self.state.auto.holding_down) is not None
    has_other = (self.state.auto.holding_down if spike_side == "UP"
                 else self.state.auto.holding_up) is not None
    if has_this or has_other:
        return
    # Validate book + T window (mirrors fair-value entry's gate).
    if T < STRAT_T_ENTRY_MIN or T > STRAT_T_ENTRY_MAX:
        return
    ask, depth = self._top_ask_with_depth(spike_side)
    if ask <= 0.0 or ask > STRAT_MAX_ENTRY_PRICE:
        return
    if depth < STRAT_MIN_BOOK_DEPTH:
        return
    token_id = m.up_token if spike_side == "UP" else m.down_token
    label = f"SPIKE{change_2s:+.1f} x ${STRAT_SIZE_T4_USD:.2f}"
    await self._place_buy(
        spike_side, token_id, ask, STRAT_SIZE_T4_USD, "FOK", label,
    )
    return
```

The `change_2s` parameter is **already passed** to `_check_main_signal`
(currently bound as `_change_2s_unused`). Renaming it to `change_2s`
and consuming it is the only signature change.

### 4. What still applies vs. what's bypassed

**Preserved** (every existing safety net):
- daily kill switch (`_daily_pnl.killed()`)
- circuit breaker (`_breaker.paused()`)
- book sanity (`_book_sane()` — spread + per-side ask within bounds)
- T window (`STRAT_T_ENTRY_MIN ≤ T ≤ STRAT_T_ENTRY_MAX`)
- max entry price (`ask ≤ STRAT_MAX_ENTRY_PRICE`)
- min book depth (`depth ≥ STRAT_MIN_BOOK_DEPTH`)
- hedge-off (no opposite-side simultaneous holding)
- pyramid-off (no same-side double-up)
- `busy` async interlock + `_place_buy`'s directional skip-guard
- The newly-added directional gate is *redundant* with the spike's own
  ITM-after-spike rule, but stays in place as defense-in-depth.

**Bypassed** (the entire point):
- `should_enter` — the fair-value edge gate (`min_edge`, `fair`, etc.)
- `compute_size` — flat top-tier instead of edge-derived

### 5. Interaction with fair-value entry

Sequential, not parallel:

1. Compute σ + fair (as today).
2. Check exits (as today).
3. Risk gates + book sanity (as today).
4. **NEW**: spike check. If it fires → buy, return.
5. Fair-value entry path (as today).

Why spike-first: the spike is a higher-conviction signal that
short-circuits the slower fair-value math. Running fair-value first then
overriding would waste compute and create ordering ambiguity.

A spike-fire on tick T sets `auto.busy = True` (inside `_place_buy`),
which prevents the next tick (T+1) from doing anything until the order
completes and `busy` resets. Combined with hedge-off / pyramid-off, this
gives implicit cooldown — no explicit cooldown timer needed.

### 6. File map

| File | Change |
|---|---|
| `strategy_spike.py` | **new** — pure `should_spike_enter()` |
| `strategy.py` | rename `_change_2s_unused` → `change_2s`; insert spike fast-path before fair-value path; new imports |
| `config.py` | + `STRAT_SPIKE_THRESHOLD` |
| `.env.example` | document the new var |
| `tests/test_strategy_spike.py` | **new** — table tests |

### 7. Tests

**Unit (TDD — tests first):**

`tests/test_strategy_spike.py` — table tests:
- threshold boundary (`change_2s = 9.99 → None`, `change_2s = 10.00 → side`)
- BTC > target with positive `change_2s` → "UP" (reinforce)
- BTC > target with negative `change_2s` magnitude ≥ threshold → "UP" (still ITM after drop)
- BTC < target with positive `change_2s` ≥ threshold → "DOWN" (still ITM after rise that didn't cross)
- BTC > target with `change_2s` whose direction crosses target after applying — covered implicitly by post-spike `btc_price` (the function reads the *current* btc_price, not the pre-spike value, so this is automatic)
- `target_price = 0` → None
- `btc_price == target_price` → None
- Custom threshold (verify the parameter is plumbed)

**No new integration tests.** The spike path runs upstream of `_place_buy`
which is already covered by paper-fill tests. A targeted integration
test would require mocking the engine's spot history, async dispatch,
and book state — high cost, low marginal coverage versus the unit tests
plus manual smoke verification.

### 8. Manual smoke verification

After implementation:
1. Restart server with new code.
2. Watch `logs/YYYY-MM-DD.log` during volatile minutes.
3. Confirm `📝 PAPER BUY UP size=$8.00 avg_fill=...` lines tagged with
   `SPIKE+12.3 x $8.00`-style labels appear during sharp BTC moves.
4. Confirm no `SPIKE…` entries fire during quiet periods (verify
   threshold tuning).

## Risks

- **False positives during quiet-but-noisy windows.** σ-floored periods
  can have small ticks add up to $10 in 2s through book micro-jitter.
  Mitigation: 2-second window + $10 magnitude is conservative against
  pure noise (real BTC noise is ~$1-3/2s in calm periods).
- **Over-aggression on tier-4 sizing.** $8 spike entries are 16% of the
  $50 paper bankroll. Three back-to-back losers trip the $20 daily
  kill. The cross-target case is the riskiest — BTC just crossed
  target, but volatility means it might cross back. Mitigation:
  observe in paper mode for ≥1 day before considering live.
- **Threshold may need tuning per regime.** $10 fits the screenshots
  user provided. In a higher-vol regime (`σ ≥ 5`), $10 may be in the
  noise band. The threshold is env-tunable so this is fixable without
  a code change.

## Out of scope (deferred)

- **Force-flip on opposite-side spike.** If the bot holds UP and a sharp
  DOWN spike crosses target, ideally it would flatten UP and enter
  DOWN. This requires sell-then-buy sequencing logic — separate spec.
- **Multi-window spike thresholds** (e.g. `|Δ| ≥ $15 over 5s`). The 2s
  window is sufficient per user direction; a multi-window check is an
  additive feature once we have data.
- **Spike-magnitude → size ladder** (`$10 → $5`, `$20 → $8`). User
  explicitly chose flat top-tier sizing in Q3.
- **Spike-only entry mode** (disable fair-value entirely). Strategy v3
  territory.
