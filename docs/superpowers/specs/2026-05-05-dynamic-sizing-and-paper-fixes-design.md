# Dynamic per-trade sizing + Strategy v2 paper-mode fixes

**Date:** 2026-05-05
**Status:** approved (brainstorming → writing-plans next)
**Scope:** one PR / one branch — sizing + bundled fixes

## Problem

Strategy v2 currently submits a fixed $1.50 per trade regardless of model
confidence. Paper-trade analysis (2 202 sells over UTC 2026-05-04) shows:

- Win rate 52.1 %, profit factor 1.52, expectancy +$0.076/trade.
- The largest expectancy bucket is `T < 30s` at +$0.36/trade — exits where
  the model is most confident and the deep-ITM hold is in play.
- Paper P&L (+$167) overstates live P&L by an estimated 30-50 % because
  `_submit_order` short-circuits to `(True, None)` at the snapshot top-ask
  with no slippage, no FOK rejection, no walk-the-book.
- Resolution exits (window-close P&L) bump the in-memory daily counter but
  never reach `logs/YYYY-MM-DD.log`; that's a $5 audit gap on the day.
- The `.env` file still contains 13 dead Strategy v1 environment variables
  (`STRAT_DELTA_THRESHOLD`, `STRAT_MOMENTUM_*`, `STRAT_PROFIT_TARGET`,
  `STRAT_LAST_WINDOW_*`, `STRAT_STOP_LOSS`, `STRAT_MIN_ACCEL_*`,
  `STRAT_PRICE_CAP`, `STRAT_IDLE_BELOW_SECS`, `STRAT_MIN_HOLD_SECS`,
  `STRAT_STOP_LOSS_MIN_T`) — footgun: tuning them silently does nothing.
- (no change to `auto.size`: it's the **manual**-trade UI knob, defaulting
  to `AUTO_SIZE_DEFAULT=5.0`, set via `AutoTradeForm`. The auto-trade
  strategy never reads it — it uses `STRAT_AUTO_SIZE` directly. The two
  are intentionally separate.)

## Goal

The bot scales per-trade size with model confidence (4-tier mapping over
fair-vs-ask edge), paper-mode fills are realistic enough to trust within
~10-20 % of live P&L, and the dead config / log gaps are gone. No change
to live trading semantics beyond the sizing function and tuned defaults.

## Design

### 1. Sizing function — pure module `strategy_sizing.py`

A new module mirroring the `strategy_pricing.py` / `strategy_signals.py`
pattern: pure functions, no engine handle, no I/O.

```python
# strategy_sizing.py
from dataclasses import dataclass

@dataclass(frozen=True)
class SizeTiers:
    base:     float    # tier 1 size (USD), edge in [min_edge, t2_edge)
    t2_edge:  float
    t2_usd:   float
    t3_edge:  float
    t3_usd:   float
    t4_edge:  float
    t4_usd:   float
    fair_max: float    # if fair >= fair_max, jump straight to t4_usd

def compute_size(*, edge: float, fair: float, tiers: SizeTiers) -> float:
    """Map (edge, fair) → USD size via discrete tiers.

    Priority: fair_max override > t4 > t3 > t2 > base.
    Returns tiers.base if edge is below t2_edge (the entry gate already
    enforces edge >= STRAT_MIN_EDGE upstream; sub-min edge is unreachable
    in production but still maps to base for safety).
    """
    if fair >= tiers.fair_max:           return tiers.t4_usd
    if edge >= tiers.t4_edge:            return tiers.t4_usd
    if edge >= tiers.t3_edge:            return tiers.t3_usd
    if edge >= tiers.t2_edge:            return tiers.t2_usd
    return tiers.base
```

Default tiers (config-driven; values match the approved table):

| Condition | Size |
|---|---:|
| `0.04 ≤ edge < 0.06` | $1.50 (base) |
| `0.06 ≤ edge < 0.09` | $3.00 |
| `0.09 ≤ edge < 0.13` | $5.00 |
| `edge ≥ 0.13` **or** `fair ≥ 0.92` | $8.00 |

### 2. Config changes — `config.py` and `.env.example`

**Add to `config.py`:**

```python
# ── Strategy v2 — dynamic sizing tiers ────────────────────────────────
STRAT_AUTO_SIZE_BASE = float(os.getenv("STRAT_AUTO_SIZE_BASE",
                              os.getenv("STRAT_AUTO_SIZE", "1.50")))   # back-compat
STRAT_SIZE_T2_EDGE   = float(os.getenv("STRAT_SIZE_T2_EDGE",   "0.06"))
STRAT_SIZE_T2_USD    = float(os.getenv("STRAT_SIZE_T2_USD",    "3.00"))
STRAT_SIZE_T3_EDGE   = float(os.getenv("STRAT_SIZE_T3_EDGE",   "0.09"))
STRAT_SIZE_T3_USD    = float(os.getenv("STRAT_SIZE_T3_USD",    "5.00"))
STRAT_SIZE_T4_EDGE   = float(os.getenv("STRAT_SIZE_T4_EDGE",   "0.13"))
STRAT_SIZE_T4_USD    = float(os.getenv("STRAT_SIZE_T4_USD",    "8.00"))
STRAT_SIZE_FAIR_MAX  = float(os.getenv("STRAT_SIZE_FAIR_MAX",  "0.92"))

# Paper-mode realism
STRAT_PAPER_REJECT_PROB = float(os.getenv("STRAT_PAPER_REJECT_PROB", "0.01"))
```

`STRAT_AUTO_SIZE` becomes a deprecated alias used only as the fallback
default for `STRAT_AUTO_SIZE_BASE`. No deprecation warning at startup —
the back-compat is silent (it remains the expected setting in `.env.example`
prior to this change).

**Default value bumps (no code change beyond defaults):**

| Var | Old default | New default | Why |
|---|---:|---:|---|
| `STRAT_T_ENTRY_MAX` | `280` | `240` | T ∈ [240, 300) bucket has -$0.02 expectancy in observed data |
| `STRAT_SIGMA_CEIL`  | `20.0` | `40.0` | σ pegging at ceiling truncates fair-value extremity |

**`.env.example`** — replace `STRAT_AUTO_SIZE` block with the new sizing
tier vars (each commented with its meaning). Bump `STRAT_T_ENTRY_MAX`
and `STRAT_SIGMA_CEIL` mention if they appear (they currently don't —
`.env.example` only documents the most-tuned vars).

**`.env`** — delete these 13 dead v1 vars:

```
STRAT_DELTA_THRESHOLD     STRAT_MOMENTUM_THRESHOLD   STRAT_MOMENTUM_WINDOW
STRAT_PRICE_CAP           STRAT_PROFIT_TARGET        STRAT_LAST_WINDOW_SECS
STRAT_LAST_WINDOW_PRICE   STRAT_IDLE_BELOW_SECS      STRAT_STOP_LOSS
STRAT_MIN_ACCEL_DELTA     STRAT_ACCEL_MIN_PRICE      STRAT_MIN_HOLD_SECS
STRAT_STOP_LOSS_MIN_T
```

The user's `.env` then carries no Strategy v2 overrides — the bot runs on
`config.py` defaults. That's intentional; the `.env.example` documents
which vars are tunable when they want to.

### 3. Strategy entry point — `strategy.py:_check_main_signal`

After candidate selection (line ~213), compute size and pass it to
`_place_buy`:

```python
side, edge, ask, token_id = max(candidates, key=lambda c: c[1])
fair = fair_up if side == "UP" else fair_dn
size = compute_size(edge=edge, fair=fair, tiers=SIZE_TIERS)
label = f"FV+{edge*100:.1f}c×${size:.2f}"
await self._place_buy(side, token_id, ask, size, "FOK", label)
```

`SIZE_TIERS` is constructed once at module import from the `STRAT_SIZE_*`
config values.

The `_place_buy` signature stays the same — it already takes `size: float`.

### 4. Paper-mode slippage simulation — `strategy.py:_submit_order`

Replace the trivial `(True, None)` short-circuit with a book-walking
simulator. The simulator returns `(ok, err, fill_price)` so the caller
can record the actual entry price (not the snapshot top-ask) on the
holding.

```python
def _simulate_paper_fill(
    self, *, side: str, direction: str, token_id: str,
    requested_usd: float | None, requested_shares: float | None,
) -> tuple[bool, str | None, float]:
    """Walk the visible book to estimate a realistic FOK fill.

    Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure.

    BUY: walks ask book ascending; fill until consumed_usd >= requested_usd.
    SELL: walks bid book descending; fill until consumed_shares >= requested_shares.
    Failure modes:
      - No liquidity at all → ("no_liq")
      - Insufficient cumulative liquidity for FOK → ("insufficient_liq")
      - Random latency reject (configurable) → ("paper_latency_reject")
    """
```

**Contract change**: `_submit_order` is widened to return
`tuple[bool, Optional[str], float]` — the new third element is the
weighted-average fill price (0.0 in live mode and on failure; the live
path doesn't expose a per-fill avg, but live `_place_buy`/`_place_sell`
keep using `token_price` as before since the new field is 0.0). This is
cleaner than a side-channel attribute and explicit at the call site.

Wire it into `_submit_order`:

```python
def _submit_order(self, token_id, direction, order_type, price, size, side
                  ) -> tuple[bool, Optional[str], float]:
    if STRAT_PAPER_MODE:
        if self._paper_rng() < STRAT_PAPER_REJECT_PROB:
            self.log("auto", f"📝 PAPER FOK rejected (latency simulation)")
            self.log_trade(f"📝 PAPER {side_label} {direction}  FAILED (paper_latency_reject)")
            return False, "paper_latency_reject", 0.0

        ok, err, avg_price = self._simulate_paper_fill(
            side=side, token_id=token_id,
            requested_usd=(size if side == _BUY else None),
            requested_shares=(size if side == _SELL else None),
        )
        if not ok:
            self.log("auto", f"📝 PAPER {side_label} {direction} FAILED — {err}")
            self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  FAILED ({err})")
            return False, err, 0.0

        self.log("auto", f"📝 PAPER {side_label} {direction} size={sz_log} avg_fill={avg_price:.4f}")
        self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  avg_fill={avg_price:.4f}")
        return True, None, avg_price

    # ── Live path (unchanged behavior, widened return) ─────────────
    # Existing live FOK/GTC code path. Returns 0.0 as fill_price since
    # py_clob_client's response shape doesn't surface a weighted-average
    # fill price; live callers ignore the third tuple element.
    ...
    return True, None, 0.0   # or False, err, 0.0 on failure
```

`_paper_rng` is a `staticmethod` defaulting to `random.random`, swappable
to a deterministic stub in tests via `monkeypatch.setattr(engine, "_paper_rng", lambda: 0.5)`.

`_place_buy` and `_place_sell` consume the new fill price:

```python
# in _place_buy, after the await:
ok, err, fill_price = await asyncio.to_thread(
    self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
)
if ok:
    effective_price = fill_price if fill_price > 0 else token_price
    shares = round(actual_size / effective_price, 6) if effective_price else 0.0
    holding = Holding(
        direction=direction, token=token_id,
        entry_price=effective_price, shares=shares, ts=ts_now,
    )
    # _emit_trade uses effective_price too so the toast / log shows the
    # actual fill, not the snapshot ask.
    self._emit_trade(action="buy", direction=direction, reason=label,
                     price=effective_price, size=actual_size, status="confirmed")
```

Symmetric change in `_place_sell` — `pnl_usd` becomes
`(effective_price - holding.entry_price) * size` so the daily P&L
counter and circuit breaker see the realistic exit price too.

#### Why this approach

The book-walking captures real friction (asks at $0.45/$1.50 + $0.46/$100
make a $5 buy fill at $0.4576 average, not $0.45). The 1 % random reject
captures the large class of failures where the book moves between snapshot
and matcher. Together these collapse roughly 70 % of the paper-vs-live gap;
the remaining ~30 % is adverse selection (asks systematically retreat when
informed flow takes them) which we don't model — out of scope.

### 5. Trivial fixes

**`engine.py:351-355`** — resolution exits log to file:

```python
self.log("auto", f"⏰ {holding.direction} resolved {outcome} ...")
self.log_trade(f"⏰ {holding.direction} resolved {outcome}  "
               f"entry={holding.entry_price:.3f}  "
               f"settle={settle_value_per_share:.0f}  "
               f"pnl={pnl_usd:+.2f}")
self._emit_trade(action="sell", direction=holding.direction,
                 reason="Resolution", price=settle_value_per_share,
                 size=holding.shares, status="confirmed")
```

**`engine.py:172,178`** balance-gate references — rename
`STRAT_AUTO_SIZE` → `STRAT_AUTO_SIZE_BASE`. The gate stays "skip auto if
balance < base size"; tier-2/3/4 trades that exceed available balance
will fail at order submission with a clear error rather than silently
under-fill.

(`AutoState.size` is the manual-trade UI knob and stays at `5.0`. The
auto-trade strategy never reads it.)

## File map

| File | Change |
|---|---|
| `strategy_sizing.py` | **new** — pure `compute_size()` + `SizeTiers` |
| `config.py` | +9 vars (8 sizing + 1 paper reject); bump `T_ENTRY_MAX`, `SIGMA_CEIL` defaults |
| `strategy.py` | sizing call in `_check_main_signal`; paper-fill simulator; use simulated fill price in `_place_buy`/`_place_sell` |
| `engine.py` | `log_trade` resolution exits; rename `STRAT_AUTO_SIZE` → `STRAT_AUTO_SIZE_BASE` in balance gate |
| `.env` | delete 13 dead v1 vars |
| `.env.example` | replace `STRAT_AUTO_SIZE` with sizing tier vars |
| `tests/test_strategy_sizing.py` | **new** — table-driven tier coverage, fair_max override, edge boundaries |
| `tests/test_paper_fill.py` | **new** — book-walk slippage, FOK insufficient-liq, latency reject |
| `tests/test_engine_state.py` | adjust if it asserts `auto.size == 5.0` (search-and-replace) |

## Testing strategy

**Unit (TDD — tests first):**

- `test_strategy_sizing.py` — table tests for each tier boundary (3.99 c → base,
  6.00 c → t2, 6.01 c → t2, 8.99 c → t2, 9.00 c → t3, etc.) + `fair_max` override
  + degenerate inputs (negative edge, fair > 1, zero-tier construction).
- `test_paper_fill.py` — happy path single-level, multi-level walk-the-book
  (ensure weighted avg correct), FOK with insufficient liquidity, FOK with
  empty book. Inject `random.random()` via a `_rng` parameter so reject
  probability is deterministic in tests.

**Test isolation:** for the paper-fill simulator, override the RNG via
`monkeypatch.setattr(engine_or_strategy_module, "_paper_rng", lambda: 0.5)`
(0.5 is comfortably above the default 0.01 reject threshold). This keeps
randomness contained to one injection point and avoids global env-var
patching. For sizing tests, no randomness — they're table tests.

**Existing tests stay green** — no semantic change to live trading.
`test_engine_state.py` and any test asserting on `auto.size == 5.0` need
updating to `STRAT_AUTO_SIZE_BASE` (1.50). Find them via `pytest -k auto_size`
or `grep -rn "auto.size" tests/`.

**Manual smoke:**

1. `cd web && npm run build` — frontend.
2. Restart `python server.py`.
3. Watch a few minutes of paper trades:
   - Daily log lines now include `avg_fill=0.4576` not the requested top-ask.
   - Resolution exits land in `logs/YYYY-MM-DD.log` (`⏰ UP resolved WIN ...`).
   - Trade label now includes the chosen size: `FV+5.2c×$3.00`.
   - About 1 % of paper trades show `FAILED — paper_latency_reject`.
4. Inspect realized P&L over an hour against current paper baseline — expect
   it to be ~70-80 % of pre-change values (higher friction, no fewer entries
   except for the new 1 % reject and the tightened `T_ENTRY_MAX`).

## Out of scope (deferred, separate spec)

- **Regime / time-of-day gate** (only enter in high-vol hours) — needs more
  paper data with the new sizing in place before tuning.
- **Pyramiding** (add to a winning position) — Strategy v3 territory.
- **Tighter SL** (0.067 → 0.05) — wait until the new sizing's loss
  distribution is observable.
- **Adverse-selection slippage** (asks retreat when informed flow lifts them)
  — accept ~30 % residual paper-vs-live gap for now.

## Risks

- **Concentration risk on big sizes**: a single $8 entry is 16 % of the
  $50 paper bankroll. A losing streak of $8 sized losers could trip the
  $20 daily kill in 3 trades instead of 7. Mitigation: `STRAT_DAILY_KILL_USD`
  is unchanged; if the kill fires more often we'll see it in the data.
- **Tier breakpoints overfit the current σ regime**: edges are computed
  from a model whose σ is currently pegged at the ceiling. With
  `STRAT_SIGMA_CEIL=40` the edge distribution will shift; the tier
  breakpoints assume the old (clamped) edge distribution. We'll re-tune
  after a paper run with the new ceiling.
- **Paper reject probability is a guess** (1 %). Real Polymarket FOK
  reject rate isn't directly observable — this is a calibration knob,
  not a measurement.
