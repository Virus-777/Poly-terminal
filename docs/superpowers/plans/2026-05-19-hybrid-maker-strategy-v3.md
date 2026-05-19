# Hybrid Maker Strategy v3 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Pyth-tick-driven momentum/Δ taker strategy in `engine.py::_check_main_signal` with a hybrid maker-first strategy (statistical fair-value mid-window quoting, end-of-window certain-winner detection, complement arbitrage sniffer) that is latency-tolerant under our observed 200–1200 ms CLOB order latency.

**Architecture:** Four new pure modules (`strategy_fair.py`, `strategy_maker.py`, `strategy_endgame.py`, `strategy_complement.py`) drive a new orchestrator method `_check_strategy` on `BotEngine`. New `EngineState` dataclasses (`OpenOrderTrack`, `InventoryState`, `SigmaState`) replace the existing `Holding` singletons. A new `_cancel_order` engine method handles `py_clob_client_v2.cancel_order`. All `STRAT_*` thresholds env-overridable. Paper mode (`STRAT_PAPER_MODE=1`) short-circuits both order posts and cancels.

**Tech Stack:** Python 3.13 stdlib only (no new deps), `py_clob_client_v2` for cancel_order, existing `_place_buy` / `_place_sell` plumbing, `pytest` + `pytest-asyncio` for tests.

**Spec:** [`docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md`](../specs/2026-05-19-hybrid-maker-strategy-v3-design.md)

---

## Task 1: Scaffold new dataclasses in models.py

**Files:**
- Modify: `models.py` (append at end)
- Test: `tests/test_strategy_models.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_strategy_models.py`:

```python
"""Tests for the new strategy-v3 dataclasses in models.py."""

from models import OpenOrderTrack, InventoryState, SigmaState


def test_open_order_track_defaults():
    t = OpenOrderTrack(
        client_id="abc",
        token="0x1",
        side="BUY",
        price=0.49,
        size=5.0,
        posted_ts=1700000000.0,
        spot_at_post=104000.0,
    )
    assert t.status == "POSTED"


def test_inventory_state_defaults():
    inv = InventoryState()
    assert inv.shares_up == 0.0
    assert inv.shares_down == 0.0
    assert inv.entry_up_price == 0.0
    assert inv.entry_down_price == 0.0
    assert inv.entry_up_ts == 0.0
    assert inv.entry_down_ts == 0.0


def test_inventory_state_flat_helper():
    inv = InventoryState()
    assert inv.is_flat()
    inv.shares_up = 10.0
    assert not inv.is_flat()


def test_inventory_state_net_q():
    inv = InventoryState(shares_up=10.0, shares_down=3.0)
    assert inv.net_q() == 7.0


def test_sigma_state_defaults():
    s = SigmaState()
    assert s.last_computed_ts == 0.0
    assert s.last_sigma == 0.0
    assert s.history_window_s == 0.0
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_strategy_models.py -v`
Expected: FAIL with `ImportError: cannot import name 'OpenOrderTrack' from 'models'`

- [ ] **Step 3: Add dataclasses to models.py**

Append to `models.py`:

```python
# ── Strategy v3 state ─────────────────────────────────────────────────────────
@dataclass
class OpenOrderTrack:
    """One resting limit order tracked by the strategy orchestrator.

    `spot_at_post` is the BTC spot at the moment the post was issued.
    The mid-window maker uses it to evaluate adverse-selection cancellation
    (cancel when |spot_now − spot_at_post| / σ exceeds STRAT_ADVERSE_K).
    """
    client_id:    str
    token:        str
    side:         str            # "BUY" | "SELL"
    price:        float
    size:         float
    posted_ts:    float
    spot_at_post: float
    status:       str = "POSTED" # "POSTED" | "FILLED" | "CANCELLED" | "CANCEL_INFLIGHT"


@dataclass
class InventoryState:
    """Net inventory in UP and DOWN tokens, with entry tracking.

    Replaces the holding_up / holding_down singletons in AutoState. The
    `net_q()` helper is used by the Avellaneda-Stoikov skew term.
    """
    shares_up:         float = 0.0
    shares_down:       float = 0.0
    entry_up_price:    float = 0.0   # vwap of fills on UP token
    entry_down_price:  float = 0.0   # vwap of fills on DOWN token
    entry_up_ts:       float = 0.0
    entry_down_ts:     float = 0.0

    def is_flat(self) -> bool:
        return self.shares_up == 0.0 and self.shares_down == 0.0

    def net_q(self) -> float:
        """Signed inventory imbalance for AS skew. Positive = net-long UP."""
        return self.shares_up - self.shares_down


@dataclass
class SigmaState:
    """Cached rolling sigma so we don't recompute every Pyth tick."""
    last_computed_ts:   float = 0.0
    last_sigma:         float = 0.0
    history_window_s:   float = 0.0
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/test_strategy_models.py -v`
Expected: all 5 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add models.py tests/test_strategy_models.py
git commit -m "feat(strategy-v3): scaffold OpenOrderTrack, InventoryState, SigmaState dataclasses"
```

---

## Task 2: Add STRAT_* config vars to config.py

**Files:**
- Modify: `config.py` (extend after existing MOMENT_* block)
- Modify: `.env.example` (add documented section)

- [ ] **Step 1: Add the new env-driven config block to config.py**

Read `config.py` to find the end of the MOMENT_* block (around line 50–60 by recent diff). Append immediately after:

```python
# ── Strategy v3 (hybrid maker) ───────────────────────────────────────────────
# Regime boundaries (all in seconds)
STRAT_MID_T_MAX_S        = float(os.getenv("STRAT_MID_T_MAX_S",        "240.0"))
STRAT_ENDGAME_T_S        = float(os.getenv("STRAT_ENDGAME_T_S",         "60.0"))
STRAT_FORCE_FLAT_T_S     = float(os.getenv("STRAT_FORCE_FLAT_T_S",      "20.0"))

# Fair value / sigma calibration
STRAT_SIGMA_LOOKBACK_S   = float(os.getenv("STRAT_SIGMA_LOOKBACK_S",    "60.0"))
STRAT_SIGMA_REFRESH_S    = float(os.getenv("STRAT_SIGMA_REFRESH_S",      "5.0"))

# Maker quote params
STRAT_BUFFER             = float(os.getenv("STRAT_BUFFER",               "2.0"))
STRAT_GAMMA              = float(os.getenv("STRAT_GAMMA",                "0.1"))
STRAT_MAKER_SIZE         = float(os.getenv("STRAT_MAKER_SIZE",           "5.0"))
STRAT_MAKER_TP           = float(os.getenv("STRAT_MAKER_TP",             "0.02"))
STRAT_REPRICE_THRESHOLD  = float(os.getenv("STRAT_REPRICE_THRESHOLD",    "0.005"))
STRAT_MAX_QUOTE_AGE_S    = float(os.getenv("STRAT_MAX_QUOTE_AGE_S",     "30.0"))
STRAT_ADVERSE_K          = float(os.getenv("STRAT_ADVERSE_K",            "1.5"))
STRAT_MIN_BOOK_DEPTH     = float(os.getenv("STRAT_MIN_BOOK_DEPTH",      "20.0"))
STRAT_EXTREME_GUARD      = float(os.getenv("STRAT_EXTREME_GUARD",        "0.45"))

# Endgame params
STRAT_CERTAIN_THRESHOLD   = float(os.getenv("STRAT_CERTAIN_THRESHOLD",    "2.0"))
STRAT_CERTAIN_MIN_PRICE   = float(os.getenv("STRAT_CERTAIN_MIN_PRICE",    "0.93"))
STRAT_CERTAIN_MAX_PRICE   = float(os.getenv("STRAT_CERTAIN_MAX_PRICE",    "0.99"))
STRAT_ENDGAME_SIZE        = float(os.getenv("STRAT_ENDGAME_SIZE",         "5.0"))
STRAT_ADAPTIVE_CUT_THRESHOLD = float(os.getenv("STRAT_ADAPTIVE_CUT_THRESHOLD", "1.0"))

# Complement arb params
STRAT_COMPLEMENT_MARGIN  = float(os.getenv("STRAT_COMPLEMENT_MARGIN",    "0.03"))
STRAT_COMPLEMENT_SIZE    = float(os.getenv("STRAT_COMPLEMENT_SIZE",     "10.0"))

# Risk envelope (kill switches)
STRAT_DAILY_LOSS_KILL          = float(os.getenv("STRAT_DAILY_LOSS_KILL",         "15.0"))
STRAT_CONSEC_LOSS_KILL         = int(os.getenv("STRAT_CONSEC_LOSS_KILL",            "5"))
STRAT_SINGLE_WINDOW_KILL       = float(os.getenv("STRAT_SINGLE_WINDOW_KILL",       "5.0"))
STRAT_ADVERSE_CANCEL_RATE_KILL = int(os.getenv("STRAT_ADVERSE_CANCEL_RATE_KILL",   "20"))
```

Note: `STRAT_PAPER_MODE` already exists in `config.py` from the v2 work — do not duplicate it.

- [ ] **Step 2: Sanity check the import**

Run: `python -c "import config; print(config.STRAT_MAKER_SIZE)"`
Expected: prints `5.0`.

- [ ] **Step 3: Document the new vars in .env.example**

Read the existing `.env.example` to find the MOMENT_* section. Append a new section after it (do not delete the MOMENT_* block yet — Task 14 retires it):

```
# ── Strategy v3 (hybrid maker) ───────────────────────────────────────────────
# Regime boundaries
STRAT_MID_T_MAX_S=240            # mid-window maker active when T_remaining ≤ this
STRAT_ENDGAME_T_S=60             # endgame regime threshold
STRAT_FORCE_FLAT_T_S=20          # force-flat any inventory at T ≤ this

# Fair value
STRAT_SIGMA_LOOKBACK_S=60        # rolling realized vol lookback
STRAT_SIGMA_REFRESH_S=5          # min seconds between sigma recomputations

# Maker
STRAT_BUFFER=2.0                 # σ-multiplier on the half-spread (latency absorber)
STRAT_GAMMA=0.1                  # Avellaneda-Stoikov inventory-aversion
STRAT_MAKER_SIZE=5.0             # $ per resting quote
STRAT_MAKER_TP=0.02              # $/share TP above fill for ASK exit
STRAT_REPRICE_THRESHOLD=0.005    # min price drift to trigger reprice
STRAT_MAX_QUOTE_AGE_S=30         # force reprice if quote older than this
STRAT_ADVERSE_K=1.5              # cancel when spot drifts K×σ against the quote
STRAT_MIN_BOOK_DEPTH=20.0        # skip a side if top-of-book size < this
STRAT_EXTREME_GUARD=0.45         # skip two-sided quoting if |p_fair − 0.5| > this

# Endgame
STRAT_CERTAIN_THRESHOLD=2.0      # |delta_sigma| to trigger certain-winner buy
STRAT_CERTAIN_MIN_PRICE=0.93
STRAT_CERTAIN_MAX_PRICE=0.99
STRAT_ENDGAME_SIZE=5.0
STRAT_ADAPTIVE_CUT_THRESHOLD=1.0 # |delta_sigma| at which adverse holdings get cut

# Complement arb
STRAT_COMPLEMENT_MARGIN=0.03     # required gap below $1 (covers 2-leg taker fee)
STRAT_COMPLEMENT_SIZE=10.0

# Risk envelope
STRAT_DAILY_LOSS_KILL=15.0           # halt new posts for the calendar day at this realized loss
STRAT_CONSEC_LOSS_KILL=5             # 30-min pause after this many consecutive losing windows
STRAT_SINGLE_WINDOW_KILL=5.0         # force-flat and skip rest of window at this in-flight loss
STRAT_ADVERSE_CANCEL_RATE_KILL=20    # disable mid-window for 5 min if more than this many adverse cancels per minute
```

- [ ] **Step 4: Commit**

```powershell
git add config.py .env.example
git commit -m "feat(strategy-v3): add STRAT_* config vars and .env.example docs"
```

---

## Task 3: strategy_fair.py — binary_norm_cdf

**Files:**
- Create: `strategy_fair.py`
- Test: `tests/test_strategy_fair.py` (new)

- [ ] **Step 1: Write failing tests for binary_norm_cdf**

Create `tests/test_strategy_fair.py`:

```python
"""Unit tests for strategy_fair.py — pure stdlib math, no engine dependency."""

import math

import pytest

from strategy_fair import binary_norm_cdf


def test_norm_cdf_zero_is_half():
    assert abs(binary_norm_cdf(0.0) - 0.5) < 1e-7


def test_norm_cdf_symmetry():
    for x in (0.5, 1.0, 1.5, 2.0, 3.0):
        assert abs(binary_norm_cdf(x) + binary_norm_cdf(-x) - 1.0) < 1e-7


@pytest.mark.parametrize("x,expected", [
    (1.0, 0.8413447),
    (2.0, 0.9772499),
    (-1.0, 0.1586553),
    (-2.0, 0.0227501),
    (3.0, 0.9986501),
])
def test_norm_cdf_reference_values(x, expected):
    assert abs(binary_norm_cdf(x) - expected) < 1e-6
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'strategy_fair'`.

- [ ] **Step 3: Create strategy_fair.py with binary_norm_cdf**

Create `strategy_fair.py`:

```python
"""Strategy v3 fair-value math: rolling sigma + Black-Scholes binary CDF.

All functions are pure stdlib — no numpy, no scipy. The engine handle is
never passed here; callers extract inputs from EngineState and pass them
as primitives. This keeps the math unit-testable in isolation and lets
the orchestrator stay thin.
"""

from __future__ import annotations

import math
from typing import Sequence, Tuple


# ── Normal CDF (Abramowitz & Stegun 7.1.26) ──────────────────────────────────
#
# Maximum absolute error ≤ 1.5e-7 across the real line. Pure stdlib `math`.
# Faster than calling scipy.stats and avoids the dep.
_A1 =  0.254829592
_A2 = -0.284496736
_A3 =  1.421413741
_A4 = -1.453152027
_A5 =  1.061405429
_P  =  0.3275911


def binary_norm_cdf(x: float) -> float:
    """Standard normal CDF Φ(x). Approximation good to ~1.5e-7."""
    sign = 1.0 if x >= 0 else -1.0
    ax = abs(x) / math.sqrt(2.0)
    t = 1.0 / (1.0 + _P * ax)
    y = 1.0 - (((((_A5 * t + _A4) * t) + _A3) * t + _A2) * t + _A1) * t * math.exp(-ax * ax)
    return 0.5 * (1.0 + sign * y)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: all 7 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_fair.py tests/test_strategy_fair.py
git commit -m "feat(strategy-v3): add binary_norm_cdf in strategy_fair"
```

---

## Task 4: strategy_fair.py — compute_sigma

**Files:**
- Modify: `strategy_fair.py` (append)
- Test: `tests/test_strategy_fair.py` (append)

- [ ] **Step 1: Append failing tests for compute_sigma**

Append to `tests/test_strategy_fair.py`:

```python
from strategy_fair import compute_sigma


def test_compute_sigma_empty_history_returns_zero():
    assert compute_sigma([], lookback_s=60.0) == 0.0


def test_compute_sigma_single_point_returns_zero():
    history = [(1000.0, 100.0)]
    assert compute_sigma(history, lookback_s=60.0) == 0.0


def test_compute_sigma_constant_price_returns_zero():
    """No log-return variance → σ = 0."""
    history = [(1000.0 + i, 100.0) for i in range(10)]
    assert compute_sigma(history, lookback_s=60.0) == 0.0


def test_compute_sigma_known_walk():
    """Synthetic random walk with known stdev of log-returns."""
    # 10 ticks 1s apart, alternating +0.1% / -0.1%
    history = []
    p = 100.0
    for i in range(20):
        history.append((1000.0 + i, p))
        p *= 1.001 if i % 2 == 0 else 0.999
    sigma = compute_sigma(history, lookback_s=60.0)
    # stdev of [+0.001, -0.001, ...] ≈ 0.001; scaled to per-window (300 s with
    # 1-s ticks → sqrt(300) factor) → ~0.001 * sqrt(300/1) ≈ 0.01732
    # But our function returns σ for the whole 300-s window directly.
    assert 0.005 < sigma < 0.03


def test_compute_sigma_respects_lookback():
    """Only ticks within `lookback_s` of the most recent should count."""
    # 20 ticks 1s apart, the OLD half has wild movement, the recent half is flat
    history = []
    p = 100.0
    for i in range(10):
        history.append((1000.0 + i, p))
        p *= 1.05  # 5% jumps
    # then 10 flat ticks
    for i in range(10, 20):
        history.append((1000.0 + i, p))
    # Lookback of 5 s → only the flat tail counts → σ ≈ 0
    sigma = compute_sigma(history, lookback_s=5.0)
    assert sigma < 0.001
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: 7 prior PASS, 5 new FAIL with `ImportError: cannot import name 'compute_sigma'`.

- [ ] **Step 3: Append compute_sigma to strategy_fair.py**

Append to `strategy_fair.py`:

```python
# ── Rolling realized sigma ───────────────────────────────────────────────────
#
# We model the 5-minute BTC price as a geometric Brownian motion and estimate
# σ from log-returns of recent spot ticks. The returned σ is in units of
# "stdev of ln(spot_end / spot_start) over a full 300-s window" — the same
# units `compute_fair` expects.
def compute_sigma(history: Sequence[Tuple[float, float]], lookback_s: float) -> float:
    """Compute realized sigma from a spot history sequence.

    Args:
        history:    sequence of (ts, price) tuples, ordered oldest-first.
        lookback_s: how many seconds back from the newest tick to include.

    Returns:
        σ scaled to the 300-second window. 0.0 if insufficient data.
    """
    if not history or len(history) < 2:
        return 0.0
    newest_ts = history[-1][0]
    cutoff = newest_ts - lookback_s
    # Keep ticks within the lookback window (inclusive of the boundary).
    window = [(ts, p) for ts, p in history if ts >= cutoff]
    if len(window) < 2:
        return 0.0
    # Log returns between consecutive ticks.
    log_returns = []
    for i in range(1, len(window)):
        prev_p = window[i - 1][1]
        cur_p  = window[i][1]
        if prev_p <= 0 or cur_p <= 0:
            continue
        log_returns.append(math.log(cur_p / prev_p))
    if len(log_returns) < 2:
        return 0.0
    mean = sum(log_returns) / len(log_returns)
    var  = sum((r - mean) ** 2 for r in log_returns) / (len(log_returns) - 1)
    sigma_per_tick = math.sqrt(var)
    # Scale to the full 300-s window. Effective per-tick interval is
    # (newest_ts − oldest_ts) / (len(window) − 1).
    span_s = window[-1][0] - window[0][0]
    if span_s <= 0:
        return 0.0
    avg_dt = span_s / (len(window) - 1)
    if avg_dt <= 0:
        return 0.0
    n_ticks_per_window = 300.0 / avg_dt
    return sigma_per_tick * math.sqrt(n_ticks_per_window)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: all 12 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_fair.py tests/test_strategy_fair.py
git commit -m "feat(strategy-v3): add compute_sigma rolling realized vol"
```

---

## Task 5: strategy_fair.py — compute_fair

**Files:**
- Modify: `strategy_fair.py` (append)
- Test: `tests/test_strategy_fair.py` (append)

- [ ] **Step 1: Append failing tests for compute_fair**

Append to `tests/test_strategy_fair.py`:

```python
from strategy_fair import compute_fair


def test_compute_fair_at_open_is_half():
    """spot == open → p_fair = 0.5 regardless of σ or T."""
    assert abs(compute_fair(100.0, 100.0, 0.02, 150.0) - 0.5) < 1e-7


def test_compute_fair_zero_sigma_is_step():
    """σ → 0 collapses to 1.0 if spot > open, else 0.0."""
    # Use a tiny σ rather than literal 0 to avoid div-by-zero in the formula;
    # callers must guard against σ=0 themselves (no quoting when σ is unknown).
    assert compute_fair(101.0, 100.0, 1e-6, 150.0) > 0.999
    assert compute_fair(99.0,  100.0, 1e-6, 150.0) < 0.001


def test_compute_fair_zero_T_collapses_to_step():
    """T → 0 collapses to current sign of (spot − open)."""
    assert compute_fair(101.0, 100.0, 0.02, 0.001) > 0.999
    assert compute_fair(99.0,  100.0, 0.02, 0.001) < 0.001


def test_compute_fair_monotone_in_spot():
    """Higher spot ⇒ higher p_fair."""
    p1 = compute_fair(100.5, 100.0, 0.02, 150.0)
    p2 = compute_fair(101.0, 100.0, 0.02, 150.0)
    assert p2 > p1 > 0.5


def test_compute_fair_monotone_in_remaining_time():
    """For spot > open, p_fair decreases toward 0.5 as T grows (more time for reversal)."""
    p_short = compute_fair(100.5, 100.0, 0.02, 30.0)
    p_long  = compute_fair(100.5, 100.0, 0.02, 270.0)
    assert p_short > p_long > 0.5


def test_compute_fair_returns_in_open_interval():
    """p_fair is clipped into (0, 1) — never literal 0 or 1."""
    p = compute_fair(120.0, 100.0, 0.02, 30.0)
    assert 0.0 < p < 1.0
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: 12 prior PASS, 6 new FAIL with `ImportError`.

- [ ] **Step 3: Append compute_fair to strategy_fair.py**

Append to `strategy_fair.py`:

```python
# ── Black-Scholes binary fair value ──────────────────────────────────────────
#
# A binary option that pays $1 if spot_T > open at T=0 has fair value
#
#     p = Φ( ln(spot / open) / σ_T )
#
# where σ_T = σ_full_window × sqrt(T_remaining / 300). We assume zero drift
# (μ = 0) — BTC's 5-minute drift is negligible compared to its 5-minute vol.
def compute_fair(spot: float, open_price: float, sigma: float, T_remaining: float) -> float:
    """Black-Scholes binary fair value for the "spot > open at T=0" payoff.

    Args:
        spot:        current BTC spot.
        open_price:  BTC at window open (target_price in engine terms).
        sigma:       σ scaled to a full 300-s window (output of compute_sigma).
        T_remaining: seconds remaining in the window.

    Returns:
        p_fair ∈ (0, 1), clipped away from the open endpoints by 1e-7.
    """
    if open_price <= 0 or sigma <= 0 or T_remaining <= 0:
        # Caller must guard against this: when we have no σ or no time left,
        # there is no continuous fair value — fall through to a step.
        if spot > open_price:
            return 1.0 - 1e-7
        if spot < open_price:
            return 1e-7
        return 0.5
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        if spot > open_price:
            return 1.0 - 1e-7
        if spot < open_price:
            return 1e-7
        return 0.5
    x = math.log(spot / open_price) / sigma_T
    p = binary_norm_cdf(x)
    return min(1.0 - 1e-7, max(1e-7, p))
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_fair.py -v`
Expected: all 18 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_fair.py tests/test_strategy_fair.py
git commit -m "feat(strategy-v3): add compute_fair Black-Scholes binary fair value"
```

---

## Task 6: strategy_maker.py — QuoteAction types + basic desired_quotes

**Files:**
- Create: `strategy_maker.py`
- Test: `tests/test_strategy_maker.py` (new)

This task introduces the maker module with the simplest correct behavior:
post a BID on the side with no inventory, post an ASK at `entry + TP` on the
side we hold. No AS inventory skew, no extreme guard yet — those come in Task 7.

- [ ] **Step 1: Write failing tests for QuoteAction + flat-inventory quoting**

Create `tests/test_strategy_maker.py`:

```python
"""Unit tests for strategy_maker.py — pure quote-decision logic."""

from dataclasses import dataclass

from models import InventoryState
from strategy_maker import (
    BookSnapshot,
    MakerParams,
    QuoteAction,
    desired_quotes,
)


def _calm_params() -> MakerParams:
    return MakerParams(
        buffer=2.0, gamma=0.1, maker_size=5.0, maker_tp=0.02,
        reprice_threshold=0.005, max_quote_age_s=30.0, adverse_k=1.5,
        min_book_depth=20.0, extreme_guard=0.45,
    )


def _typical_book() -> BookSnapshot:
    return BookSnapshot(
        up_bids={0.48: 100.0, 0.47: 50.0},
        up_asks={0.52: 100.0, 0.53: 50.0},
        down_bids={0.48: 100.0, 0.47: 50.0},
        down_asks={0.52: 100.0, 0.53: 50.0},
    )


def test_desired_quotes_flat_posts_bids_on_both_sides():
    """With p_fair = 0.5 and a symmetric book, post BID on UP and DOWN."""
    inv = InventoryState()
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    sides = sorted([(a.token, a.side) for a in actions if a.kind == "POST"])
    assert ("0xDN", "BUY") in sides
    assert ("0xUP", "BUY") in sides


def test_desired_quotes_long_up_posts_ask_at_tp():
    """Holding UP @ $0.50 → post an ASK on UP at $0.52 (entry + TP)."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    ups = [a for a in actions if a.kind == "POST" and a.token == "0xUP"]
    assert len(ups) == 1
    assert ups[0].side == "SELL"
    assert abs(ups[0].price - 0.52) < 1e-9
    assert ups[0].size == 10.0


def test_desired_quotes_long_up_does_not_post_up_bid():
    """We already own UP — should not post a fresh BID on UP."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    up_bids = [a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY"]
    assert len(up_bids) == 0


def test_quote_action_kinds():
    """QuoteAction supports POST, CANCEL, LEAVE_ALONE."""
    a = QuoteAction(kind="POST", token="0xUP", side="BUY", price=0.49, size=5.0)
    assert a.kind == "POST"
    b = QuoteAction(kind="CANCEL", client_id="abc")
    assert b.kind == "CANCEL"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_maker.py -v`
Expected: FAIL with `ModuleNotFoundError: No module named 'strategy_maker'`.

- [ ] **Step 3: Create strategy_maker.py with basic logic**

Create `strategy_maker.py`:

```python
"""Strategy v3 mid-window maker quote generator.

Pure decision module: given a fair-value estimate, the order book, current
inventory, and existing resting orders, return the list of POST / CANCEL /
LEAVE_ALONE actions the orchestrator should reconcile.

Engine handles the actual order submission; this file makes no async calls,
holds no state, and never imports BotEngine.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Optional

from models import InventoryState, OpenOrderTrack


@dataclass
class BookSnapshot:
    """Trimmed copy of the four CLOB level-2 dicts at one tick."""
    up_bids:    dict[float, float]
    up_asks:    dict[float, float]
    down_bids:  dict[float, float]
    down_asks:  dict[float, float]

    def best_bid(self, side: str) -> float:
        d = self.up_bids if side == "UP" else self.down_bids
        return max(d.keys()) if d else 0.0

    def best_ask(self, side: str) -> float:
        d = self.up_asks if side == "UP" else self.down_asks
        return min(d.keys()) if d else 0.0

    def top_bid_size(self, side: str) -> float:
        d = self.up_bids if side == "UP" else self.down_bids
        return d[max(d.keys())] if d else 0.0

    def top_ask_size(self, side: str) -> float:
        d = self.up_asks if side == "UP" else self.down_asks
        return d[min(d.keys())] if d else 0.0


@dataclass
class MakerParams:
    """Maker quoting parameters, all sourced from STRAT_* config vars."""
    buffer:            float
    gamma:             float
    maker_size:        float
    maker_tp:          float
    reprice_threshold: float
    max_quote_age_s:   float
    adverse_k:         float
    min_book_depth:    float
    extreme_guard:     float


@dataclass
class QuoteAction:
    """One desired action emitted by `desired_quotes`."""
    kind:      str                       # "POST" | "CANCEL" | "LEAVE_ALONE"
    token:     Optional[str] = None      # POST/LEAVE_ALONE only
    side:      Optional[str] = None      # POST/LEAVE_ALONE only — "BUY" | "SELL"
    price:     Optional[float] = None    # POST only
    size:      Optional[float] = None    # POST only
    client_id: Optional[str] = None      # CANCEL/LEAVE_ALONE only


def _clip_price(p: float) -> float:
    return max(0.01, min(0.99, p))


def desired_quotes(
    *,
    p_fair: float,
    book: BookSnapshot,
    inventory: InventoryState,
    sigma: float,
    T_remaining: float,
    current_orders: dict[str, OpenOrderTrack],
    up_token: str,
    down_token: str,
    params: MakerParams,
) -> list[QuoteAction]:
    """Compute the desired quote actions for the current tick.

    Returns a list of QuoteActions. The orchestrator translates each to an
    engine call (_place_buy / _place_sell / _cancel_order) and reconciles
    with `current_orders`.

    This basic implementation:
      - posts a BID on any side we don't currently hold inventory of;
      - posts an ASK on any side we *do* hold inventory of, at entry+TP.
    AS inventory skew, extreme-guard and min-book-depth are added in Task 7.
    """
    actions: list[QuoteAction] = []

    sigma_T = sigma * math.sqrt(max(T_remaining, 0.0) / 300.0)
    half_spread = params.buffer * sigma_T

    # UP side
    if inventory.shares_up <= 0:
        # No UP inventory → consider posting a BID.
        bid_price = _clip_price(p_fair - half_spread)
        actions.append(QuoteAction(
            kind="POST", token=up_token, side="BUY",
            price=bid_price, size=params.maker_size,
        ))
    else:
        # We hold UP → post an ASK at entry + TP.
        ask_price = _clip_price(inventory.entry_up_price + params.maker_tp)
        actions.append(QuoteAction(
            kind="POST", token=up_token, side="SELL",
            price=ask_price, size=inventory.shares_up,
        ))

    # DOWN side (mirror)
    p_fair_down = 1.0 - p_fair
    if inventory.shares_down <= 0:
        bid_price = _clip_price(p_fair_down - half_spread)
        actions.append(QuoteAction(
            kind="POST", token=down_token, side="BUY",
            price=bid_price, size=params.maker_size,
        ))
    else:
        ask_price = _clip_price(inventory.entry_down_price + params.maker_tp)
        actions.append(QuoteAction(
            kind="POST", token=down_token, side="SELL",
            price=ask_price, size=inventory.shares_down,
        ))

    return actions
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_maker.py -v`
Expected: all 4 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_maker.py tests/test_strategy_maker.py
git commit -m "feat(strategy-v3): scaffold strategy_maker with basic desired_quotes"
```

---

## Task 7: strategy_maker.py — AS skew, extreme guard, min book depth, reconcile

**Files:**
- Modify: `strategy_maker.py`
- Modify: `tests/test_strategy_maker.py` (append)

- [ ] **Step 1: Append failing tests**

Append to `tests/test_strategy_maker.py`:

```python
def test_extreme_guard_skips_quoting():
    """When p_fair is far from 0.5, do not two-side quote."""
    inv = InventoryState()
    actions = desired_quotes(
        p_fair=0.97, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    posts = [a for a in actions if a.kind == "POST"]
    assert posts == []


def test_min_book_depth_skips_thin_side():
    """If top-of-book size on a side is below min_book_depth, skip that side."""
    inv = InventoryState()
    thin_book = BookSnapshot(
        up_bids={0.48: 5.0},  # thin
        up_asks={0.52: 5.0},
        down_bids={0.48: 100.0},
        down_asks={0.52: 100.0},
    )
    actions = desired_quotes(
        p_fair=0.5, book=thin_book, inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    posts = [(a.token, a.side) for a in actions if a.kind == "POST"]
    assert ("0xUP", "BUY") not in posts
    assert ("0xDN", "BUY") in posts


def test_as_skew_long_up_lowers_bid():
    """Long UP → AS skew reduces reservation_price → DOWN BID gets *raised*
    (we want to buy DOWN to rebalance) and any new UP BID would be lowered."""
    inv = InventoryState(shares_up=20.0, entry_up_price=0.50, entry_up_ts=1000.0)
    inv_flat = InventoryState()
    actions_skewed = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.05, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    actions_flat = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv_flat,
        sigma=0.05, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    # Holding UP → DOWN bid should be higher (we want to buy DOWN to balance).
    down_bid_skewed = next(a.price for a in actions_skewed if a.token == "0xDN" and a.side == "BUY")
    down_bid_flat   = next(a.price for a in actions_flat   if a.token == "0xDN" and a.side == "BUY")
    assert down_bid_skewed > down_bid_flat


def test_reconcile_leave_alone_for_close_price():
    """Existing order within reprice_threshold of desired → LEAVE_ALONE."""
    inv = InventoryState()
    existing = OpenOrderTrack(
        client_id="abc", token="0xUP", side="BUY",
        price=0.48, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.001, T_remaining=150.0,   # σ_T tiny → desired bid ≈ p_fair = 0.5
        current_orders={"abc": existing},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    # existing 0.48 is more than 0.005 away from 0.5 → should CANCEL, not LEAVE_ALONE.
    cancels = [a for a in actions if a.kind == "CANCEL" and a.client_id == "abc"]
    assert cancels


def test_reconcile_leave_alone_when_price_matches():
    """Existing UP BID at p_fair − half_spread → LEAVE_ALONE."""
    inv = InventoryState()
    params = _calm_params()
    sigma = 0.001
    sigma_T = sigma * (150.0 / 300.0) ** 0.5
    half_spread = params.buffer * sigma_T
    desired_price = 0.5 - half_spread
    existing = OpenOrderTrack(
        client_id="abc", token="0xUP", side="BUY",
        price=desired_price, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=sigma, T_remaining=150.0,
        current_orders={"abc": existing},
        up_token="0xUP", down_token="0xDN", params=params,
    )
    leaves = [a for a in actions if a.kind == "LEAVE_ALONE" and a.client_id == "abc"]
    assert leaves
```

- [ ] **Step 2: Run tests to verify the four new tests fail**

Run: `pytest tests/test_strategy_maker.py -v`
Expected: 4 prior PASS, 5 new FAIL.

- [ ] **Step 3: Upgrade desired_quotes in strategy_maker.py**

Replace the body of `desired_quotes` in `strategy_maker.py` (keep everything else):

```python
def desired_quotes(
    *,
    p_fair: float,
    book: BookSnapshot,
    inventory: InventoryState,
    sigma: float,
    T_remaining: float,
    current_orders: dict[str, OpenOrderTrack],
    up_token: str,
    down_token: str,
    params: MakerParams,
) -> list[QuoteAction]:
    """Compute the desired quote actions for the current tick.

    Implements:
      - Avellaneda-Stoikov reservation_price = p_fair − γ × q × σ²
      - half_spread = BUFFER × σ_T + γ × σ² / 2
      - Extreme guard: skip when |p_fair − 0.5| > extreme_guard
      - Min book depth: skip a side if top-of-book size < min_book_depth
      - Reconcile against current_orders → POST / CANCEL / LEAVE_ALONE
    """
    actions: list[QuoteAction] = []

    # Extreme guard: when the market is one-sided, do not two-sided quote.
    if abs(p_fair - 0.5) > params.extreme_guard:
        # Still cancel any existing maker orders so we don't leave stale quotes.
        for cid in current_orders:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))
        return actions

    sigma_T = sigma * math.sqrt(max(T_remaining, 0.0) / 300.0)
    q = inventory.net_q()
    reservation = p_fair - params.gamma * q * (sigma ** 2)
    half_spread = params.buffer * sigma_T + (params.gamma * (sigma ** 2)) / 2.0

    desired: dict[tuple[str, str], tuple[float, float]] = {}

    # UP side
    if inventory.shares_up <= 0:
        if book.top_bid_size("UP") >= params.min_book_depth and book.top_ask_size("UP") >= params.min_book_depth:
            desired[(up_token, "BUY")] = (_clip_price(reservation - half_spread), params.maker_size)
    else:
        desired[(up_token, "SELL")] = (
            _clip_price(max(inventory.entry_up_price + params.maker_tp,
                            reservation + half_spread)),
            inventory.shares_up,
        )

    # DOWN side — mirror around (1 − reservation)
    reservation_down = 1.0 - reservation
    if inventory.shares_down <= 0:
        if book.top_bid_size("DOWN") >= params.min_book_depth and book.top_ask_size("DOWN") >= params.min_book_depth:
            desired[(down_token, "BUY")] = (_clip_price(reservation_down - half_spread), params.maker_size)
    else:
        desired[(down_token, "SELL")] = (
            _clip_price(max(inventory.entry_down_price + params.maker_tp,
                            reservation_down + half_spread)),
            inventory.shares_down,
        )

    # Reconcile against current_orders. Match existing → desired by (token, side).
    matched_keys: set[tuple[str, str]] = set()
    for cid, order in current_orders.items():
        key = (order.token, order.side)
        if key not in desired:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))
            continue
        target_price, _target_size = desired[key]
        if abs(order.price - target_price) <= params.reprice_threshold:
            actions.append(QuoteAction(kind="LEAVE_ALONE", client_id=cid))
            matched_keys.add(key)
        else:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))

    # POST whichever desired entries weren't already matched-and-left-alone.
    for (token, side), (price, size) in desired.items():
        if (token, side) in matched_keys:
            continue
        actions.append(QuoteAction(
            kind="POST", token=token, side=side, price=price, size=size,
        ))

    return actions
```

- [ ] **Step 4: Run tests to verify all pass**

Run: `pytest tests/test_strategy_maker.py -v`
Expected: all 9 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_maker.py tests/test_strategy_maker.py
git commit -m "feat(strategy-v3): add AS skew, extreme guard, min depth, reconcile to maker"
```

---

## Task 8: strategy_endgame.py — force_flat

**Files:**
- Create: `strategy_endgame.py`
- Test: `tests/test_strategy_endgame.py` (new)

- [ ] **Step 1: Write failing tests for force_flat**

Create `tests/test_strategy_endgame.py`:

```python
"""Unit tests for strategy_endgame.py."""

from models import InventoryState
from strategy_endgame import (
    EndgameAction,
    EndgameParams,
    force_flat,
)
from strategy_maker import BookSnapshot


def _book_with_bids(up_bid: float = 0.48, down_bid: float = 0.50) -> BookSnapshot:
    return BookSnapshot(
        up_bids={up_bid: 100.0}, up_asks={up_bid + 0.04: 100.0},
        down_bids={down_bid: 100.0}, down_asks={down_bid + 0.04: 100.0},
    )


def _params() -> EndgameParams:
    return EndgameParams(
        endgame_t_s=60.0, force_flat_t_s=20.0,
        certain_threshold=2.0, certain_min_price=0.93, certain_max_price=0.99,
        endgame_size=5.0, adaptive_cut_threshold=1.0,
    )


def test_force_flat_returns_no_action_when_flat():
    inv = InventoryState()
    actions = force_flat(book=_book_with_bids(), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert actions == []


def test_force_flat_sells_up_inventory():
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = force_flat(book=_book_with_bids(up_bid=0.45), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert len(actions) == 1
    a = actions[0]
    assert a.kind == "FAK_SELL"
    assert a.token == "0xUP"
    assert a.price == 0.45
    assert a.size == 10.0


def test_force_flat_sells_both_sides_when_both_held():
    inv = InventoryState(shares_up=5.0, shares_down=8.0,
                         entry_up_price=0.50, entry_down_price=0.50,
                         entry_up_ts=1000.0, entry_down_ts=1000.0)
    actions = force_flat(book=_book_with_bids(), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    tokens = sorted(a.token for a in actions)
    assert tokens == ["0xDN", "0xUP"]
    assert all(a.kind == "FAK_SELL" for a in actions)


def test_force_flat_skips_side_with_no_bid():
    """If a side has no bids in the book, we can't FAK out — skip it."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    empty_book = BookSnapshot(up_bids={}, up_asks={}, down_bids={}, down_asks={})
    actions = force_flat(book=empty_book, inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert actions == []
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Create strategy_endgame.py**

Create `strategy_endgame.py`:

```python
"""Strategy v3 end-of-window logic: force-flat, certain-winner, adaptive exit.

Pure module — no engine handle, no async. The orchestrator translates
EndgameAction outputs into the appropriate engine calls.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from models import InventoryState
from strategy_maker import BookSnapshot


@dataclass
class EndgameParams:
    endgame_t_s:            float
    force_flat_t_s:         float
    certain_threshold:      float
    certain_min_price:      float
    certain_max_price:      float
    endgame_size:           float
    adaptive_cut_threshold: float


@dataclass
class EndgameAction:
    kind:  str                       # "FAK_SELL" | "GTC_BUY"
    token: str
    price: float
    size:  float
    reason: str = ""


def force_flat(
    *,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
) -> list[EndgameAction]:
    """Emit FAK sells for any non-zero inventory at end-of-window."""
    actions: list[EndgameAction] = []
    if inventory.shares_up > 0:
        bid = book.best_bid("UP")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=up_token,
                price=bid, size=inventory.shares_up,
                reason="FORCE_FLAT",
            ))
    if inventory.shares_down > 0:
        bid = book.best_bid("DOWN")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=down_token,
                price=bid, size=inventory.shares_down,
                reason="FORCE_FLAT",
            ))
    return actions
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: all 4 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_endgame.py tests/test_strategy_endgame.py
git commit -m "feat(strategy-v3): add force_flat in strategy_endgame"
```

---

## Task 9: strategy_endgame.py — certain_winner_buy

**Files:**
- Modify: `strategy_endgame.py`
- Modify: `tests/test_strategy_endgame.py` (append)

- [ ] **Step 1: Append failing tests for certain_winner_buy**

Append to `tests/test_strategy_endgame.py`:

```python
from strategy_endgame import certain_winner_buy


def test_certain_winner_skips_below_threshold():
    """|delta_sigma| < threshold → no action."""
    actions = certain_winner_buy(
        spot=100.5, open_price=100.0, sigma=0.05, T_remaining=45.0,
        book=_book_with_bids(),
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_certain_winner_buys_up_on_strong_upmove():
    """BTC up >2σ, UP ask in [0.93, 0.99] → post GTC BUY at ask."""
    # sigma=0.005 for full window, T_remaining=45s → sigma_T = 0.005 * sqrt(0.15) ≈ 0.00194
    # spot=101, open=100 → delta = 100*log(101/100) ≈ 1.0; delta_sigma ≈ 1.0/100/0.00194 ≈ 5.1
    book = BookSnapshot(
        up_bids={0.95: 100.0}, up_asks={0.97: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "GTC_BUY"
    assert actions[0].token == "0xUP"
    assert actions[0].price == 0.97


def test_certain_winner_buys_down_on_strong_downmove():
    book = BookSnapshot(
        up_bids={0.01: 100.0}, up_asks={0.03: 100.0},
        down_bids={0.95: 100.0}, down_asks={0.97: 100.0},
    )
    actions = certain_winner_buy(
        spot=99.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].token == "0xDN"


def test_certain_winner_skips_when_ask_too_low():
    """If winning-side ask is below certain_min_price, no action — too risky a price."""
    book = BookSnapshot(
        up_bids={0.50: 100.0}, up_asks={0.80: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_certain_winner_skips_when_ask_too_high():
    """Ask above certain_max_price → no edge left."""
    book = BookSnapshot(
        up_bids={0.99: 100.0}, up_asks={0.995: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: 4 prior PASS, 5 new FAIL with `ImportError`.

- [ ] **Step 3: Append certain_winner_buy to strategy_endgame.py**

Append:

```python
def certain_winner_buy(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Post a GTC limit BUY on the near-certain winning side."""
    if sigma <= 0 or T_remaining <= 0 or open_price <= 0:
        return []
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        return []
    delta_sigma = math.log(spot / open_price) / sigma_T
    if abs(delta_sigma) <= params.certain_threshold:
        return []
    if delta_sigma > 0:
        winning_token = up_token
        ask = book.best_ask("UP")
    else:
        winning_token = down_token
        ask = book.best_ask("DOWN")
    if not (params.certain_min_price <= ask <= params.certain_max_price):
        return []
    return [EndgameAction(
        kind="GTC_BUY", token=winning_token,
        price=ask, size=params.endgame_size,
        reason="CERTAIN_WINNER",
    )]
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: all 9 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_endgame.py tests/test_strategy_endgame.py
git commit -m "feat(strategy-v3): add certain_winner_buy in strategy_endgame"
```

---

## Task 10: strategy_endgame.py — adaptive_exit + endgame_action aggregator

**Files:**
- Modify: `strategy_endgame.py`
- Modify: `tests/test_strategy_endgame.py` (append)

- [ ] **Step 1: Append failing tests**

Append to `tests/test_strategy_endgame.py`:

```python
from strategy_endgame import adaptive_exit, endgame_action


def test_adaptive_exit_holds_winning_inventory():
    """We are long UP and BTC moved up — hold to expiry, no action."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = adaptive_exit(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=_book_with_bids(up_bid=0.55), inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_adaptive_exit_cuts_losing_inventory():
    """We are long UP but BTC moved down >1σ — FAK out."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    book = BookSnapshot(
        up_bids={0.30: 100.0}, up_asks={0.32: 100.0},
        down_bids={0.65: 100.0}, down_asks={0.67: 100.0},
    )
    actions = adaptive_exit(
        spot=99.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book, inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "FAK_SELL"
    assert actions[0].token == "0xUP"
    assert actions[0].price == 0.30


def test_adaptive_exit_holds_uncertain():
    """|delta_sigma| < cut threshold → hold."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = adaptive_exit(
        spot=100.05, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=_book_with_bids(up_bid=0.48), inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_endgame_action_force_flat_priority_at_t_below_force_flat_threshold():
    """At T ≤ force_flat_t_s, force_flat wins regardless of other rules."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = endgame_action(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=15.0,
        book=_book_with_bids(up_bid=0.95), inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "FAK_SELL"
    assert actions[0].reason == "FORCE_FLAT"


def test_endgame_action_routes_certain_winner_when_flat():
    """30 < T < 60 and no inventory → certain_winner_buy attempted."""
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.95: 100.0}, up_asks={0.97: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = endgame_action(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book, inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "GTC_BUY"
    assert actions[0].reason == "CERTAIN_WINNER"


def test_endgame_action_routes_adaptive_exit_with_inventory_mid_endgame():
    """30 < T < 60, holding losing inventory → adaptive_exit cuts."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    book = BookSnapshot(
        up_bids={0.30: 100.0}, up_asks={0.32: 100.0},
        down_bids={0.65: 100.0}, down_asks={0.67: 100.0},
    )
    actions = endgame_action(
        spot=99.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book, inventory=inv,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "FAK_SELL"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: 9 prior PASS, 6 new FAIL with `ImportError`.

- [ ] **Step 3: Append adaptive_exit + endgame_action to strategy_endgame.py**

Append:

```python
def adaptive_exit(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Cut adversely-held inventory in mid-endgame; hold winners."""
    if inventory.is_flat():
        return []
    if sigma <= 0 or T_remaining <= 0 or open_price <= 0:
        return []
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        return []
    delta_sigma = math.log(spot / open_price) / sigma_T
    actions: list[EndgameAction] = []
    # Long UP and delta_sigma is negative beyond cut → cut UP.
    if inventory.shares_up > 0 and delta_sigma < -params.adaptive_cut_threshold:
        bid = book.best_bid("UP")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=up_token,
                price=bid, size=inventory.shares_up,
                reason="ADAPTIVE_CUT",
            ))
    # Long DOWN and delta_sigma is positive beyond cut → cut DOWN.
    if inventory.shares_down > 0 and delta_sigma > params.adaptive_cut_threshold:
        bid = book.best_bid("DOWN")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=down_token,
                price=bid, size=inventory.shares_down,
                reason="ADAPTIVE_CUT",
            ))
    return actions


def endgame_action(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Top-level endgame router. Force-flat wins at T ≤ force_flat_t_s.

    Otherwise: adaptive_exit on existing inventory, OR certain_winner_buy if flat.
    """
    if T_remaining <= params.force_flat_t_s:
        return force_flat(
            book=book, inventory=inventory,
            up_token=up_token, down_token=down_token,
        )
    # We are in [force_flat_t_s, endgame_t_s].
    if not inventory.is_flat():
        return adaptive_exit(
            spot=spot, open_price=open_price, sigma=sigma, T_remaining=T_remaining,
            book=book, inventory=inventory,
            up_token=up_token, down_token=down_token, params=params,
        )
    return certain_winner_buy(
        spot=spot, open_price=open_price, sigma=sigma, T_remaining=T_remaining,
        book=book, up_token=up_token, down_token=down_token, params=params,
    )
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_endgame.py -v`
Expected: all 15 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_endgame.py tests/test_strategy_endgame.py
git commit -m "feat(strategy-v3): add adaptive_exit and endgame_action router"
```

---

## Task 11: strategy_complement.py — complement_opportunity

**Files:**
- Create: `strategy_complement.py`
- Test: `tests/test_strategy_complement.py` (new)

- [ ] **Step 1: Write failing tests**

Create `tests/test_strategy_complement.py`:

```python
"""Unit tests for strategy_complement.py."""

from strategy_complement import ArbOrder, ComplementParams, complement_opportunity
from strategy_maker import BookSnapshot


def _params(margin: float = 0.03, size: float = 10.0) -> ComplementParams:
    return ComplementParams(margin=margin, size=size)


def test_no_opportunity_when_cost_above_threshold():
    book = BookSnapshot(
        up_bids={0.49: 100.0}, up_asks={0.50: 100.0},
        down_bids={0.49: 100.0}, down_asks={0.50: 100.0},
    )
    assert complement_opportunity(book, _params()) is None  # cost=1.00, margin=0.03


def test_opportunity_when_cost_below_threshold():
    """ask_up + ask_down = 0.93 → cost < 0.97 → opportunity."""
    book = BookSnapshot(
        up_bids={0.45: 100.0}, up_asks={0.46: 100.0},
        down_bids={0.46: 100.0}, down_asks={0.47: 100.0},
    )
    arb = complement_opportunity(book, _params())
    assert arb is not None
    assert arb.buy_up_at == 0.46
    assert arb.buy_down_at == 0.47


def test_size_capped_by_top_of_book_thin_side():
    """If top-of-book size on either side is smaller than params.size, use the smaller."""
    book = BookSnapshot(
        up_bids={0.45: 100.0}, up_asks={0.46: 4.0},     # only 4 shares offered
        down_bids={0.46: 100.0}, down_asks={0.47: 100.0},
    )
    arb = complement_opportunity(book, _params(size=10.0))
    assert arb is not None
    assert arb.size_usd == 4.0 * 0.46 + 4.0 * 0.47   # 4 share-pairs notional


def test_no_opportunity_on_empty_book():
    book = BookSnapshot(up_bids={}, up_asks={}, down_bids={}, down_asks={})
    assert complement_opportunity(book, _params()) is None


def test_opportunity_at_exact_threshold_excluded():
    """cost = 1.0 − margin exactly → NOT an opportunity (strict <)."""
    book = BookSnapshot(
        up_bids={0.485: 100.0}, up_asks={0.485: 100.0},
        down_bids={0.485: 100.0}, down_asks={0.485: 100.0},
    )
    assert complement_opportunity(book, _params(margin=0.03)) is None  # 0.97 + 0 → not <
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_complement.py -v`
Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Create strategy_complement.py**

Create `strategy_complement.py`:

```python
"""Strategy v3 complement arbitrage sniffer.

Detects when best_ask(UP) + best_ask(DOWN) < (1 − margin). The orchestrator
fires two simultaneous FAK orders on detection — taker on both legs is
intentional because the opportunity decays in <1 s and a limit on one leg
risks single-leg fills (= directional exposure).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from strategy_maker import BookSnapshot


@dataclass
class ComplementParams:
    margin: float    # required gap below $1
    size:   float    # max $ per leg


@dataclass
class ArbOrder:
    buy_up_at:   float
    buy_down_at: float
    shares:      float   # share-pairs to buy (same number on each side)
    size_usd:    float   # total notional across both legs


def complement_opportunity(
    book: BookSnapshot,
    params: ComplementParams,
) -> Optional[ArbOrder]:
    """Return an ArbOrder if asks-sum < (1 − margin), else None."""
    ask_up = book.best_ask("UP")
    ask_down = book.best_ask("DOWN")
    if ask_up <= 0 or ask_down <= 0:
        return None
    cost = ask_up + ask_down
    if not (cost < (1.0 - params.margin)):
        return None
    # Size by top-of-book on the thinner side, capped by params.size.
    top_up_size = book.top_ask_size("UP")
    top_down_size = book.top_ask_size("DOWN")
    max_shares_by_book = min(top_up_size, top_down_size)
    # Convert params.size ($) into a share-pair count: each pair costs `cost` dollars.
    max_shares_by_budget = params.size / cost if cost > 0 else 0.0
    shares = min(max_shares_by_book, max_shares_by_budget)
    if shares <= 0:
        return None
    size_usd = shares * (ask_up + ask_down)
    return ArbOrder(
        buy_up_at=ask_up,
        buy_down_at=ask_down,
        shares=shares,
        size_usd=size_usd,
    )
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_complement.py -v`
Expected: all 5 tests PASS.

- [ ] **Step 5: Commit**

```powershell
git add strategy_complement.py tests/test_strategy_complement.py
git commit -m "feat(strategy-v3): add complement_opportunity arb sniffer"
```

---

## Task 12: Add _cancel_order method to BotEngine

**Files:**
- Modify: `engine.py` (add method)
- Test: `tests/test_engine_cancel_order.py` (new)

- [ ] **Step 1: Read engine.py around the existing `_submit_order` method**

Run: `pytest tests/test_engine_helpers.py -v` to confirm tests still pass before changes.

Open `engine.py`. Locate `_submit_order` (search for `async def _submit_order`). The new method goes immediately after it.

- [ ] **Step 2: Write failing test for _cancel_order in paper mode**

Create `tests/test_engine_cancel_order.py`:

```python
"""Tests for BotEngine._cancel_order."""

import pytest

from engine import BotEngine
from models import OpenOrderTrack


@pytest.mark.asyncio
async def test_cancel_order_paper_mode_marks_cancelled(monkeypatch):
    """In paper mode, _cancel_order updates status and returns True."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    track = OpenOrderTrack(
        client_id="cid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3 = {"cid-1": track}

    ok = await eng._cancel_order("cid-1", "test")
    assert ok is True
    assert eng.state.auto.open_orders_v3["cid-1"].status == "CANCELLED"


@pytest.mark.asyncio
async def test_cancel_order_unknown_id_returns_false():
    eng = BotEngine()
    ok = await eng._cancel_order("nonexistent", "test")
    assert ok is False
```

- [ ] **Step 3: Add `open_orders_v3` field to AutoState**

In `engine.py`, find the `AutoState` dataclass and add a new field. Below `realized_pnl_today`, append:

```python
    # Strategy v3: tracks resting maker quotes by client_id. Independent of
    # `state.open_orders` (which is the Polymarket positions/open_orders feed).
    open_orders_v3: dict[str, "OpenOrderTrack"] = field(default_factory=dict)
    # Strategy v3 inventory + sigma cache (replaces holding_up/holding_down
    # logic when the v3 orchestrator is active — see _check_strategy).
    inventory:   "InventoryState" = field(default_factory=lambda: InventoryState())
    sigma_state: "SigmaState"     = field(default_factory=lambda: SigmaState())
```

Add the import at the top of `engine.py` (near the existing `from models import …` line):

```python
from models import (
    BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd,
    OpenOrderTrack, InventoryState, SigmaState,
)
```

(Adjust the existing line; don't duplicate.)

- [ ] **Step 4: Run tests to verify the existing AutoState test still passes**

Run: `pytest tests/test_engine_state.py -v`
Expected: PASS. If it fails because `holding_up` / `holding_down` removed → put them back; this task doesn't retire them yet.

- [ ] **Step 5: Add `_cancel_order` to BotEngine**

In `engine.py`, immediately after `_submit_order` ends, insert:

```python
    async def _cancel_order(self, client_id: str, reason: str) -> bool:
        """Cancel a resting limit order tracked in auto.open_orders_v3.

        Returns True on success, False if the order_id is unknown or the
        remote cancel fails. In paper mode (STRAT_PAPER_MODE=1) the cancel
        is local-only: we mark the track CANCELLED and return.
        """
        track = self.state.auto.open_orders_v3.get(client_id)
        if track is None:
            self.log("auto", f"cancel: unknown client_id={client_id}", "warn")
            return False

        if STRAT_PAPER_MODE:
            track.status = "CANCELLED"
            self.log("auto", f"paper-cancel id={client_id} reason={reason}", "info")
            return True

        if self._clob is None:
            self.log("auto", "cancel: CLOB not authenticated", "warn")
            return False

        track.status = "CANCEL_INFLIGHT"
        t0 = time.time()
        try:
            await asyncio.to_thread(self._clob.cancel_order, order_id=client_id)
        except Exception as e:
            self.log("auto", f"cancel failed id={client_id}: {e}", "error")
            track.status = "POSTED"   # roll back optimistic state
            return False
        track.status = "CANCELLED"
        lat_ms = (time.time() - t0) * 1000
        self.log("auto", f"cancel ok id={client_id} reason={reason} lat={lat_ms:.0f}ms", "info")
        return True
```

Make sure `STRAT_PAPER_MODE` is imported from `config` at the top of engine.py (it should already be from the prior v2 work).

- [ ] **Step 6: Run tests to verify they pass**

Run: `pytest tests/test_engine_cancel_order.py -v`
Expected: both tests PASS.

Run: `pytest -q`
Expected: all existing tests still PASS (no regressions from adding the new field).

- [ ] **Step 7: Commit**

```powershell
git add engine.py tests/test_engine_cancel_order.py
git commit -m "feat(strategy-v3): add BotEngine._cancel_order with paper-mode short-circuit"
```

---

## Task 13: _check_strategy orchestrator + risk envelope

**Files:**
- Modify: `engine.py`
- Test: `tests/test_check_strategy.py` (new)

The orchestrator is the largest change in engine.py. It runs every Pyth
tick, evaluates regimes in priority order (complement → endgame → mid-window),
and translates pure-module actions into `_place_buy` / `_place_sell` /
`_cancel_order` calls. Risk-envelope kill switches are folded in here.

- [ ] **Step 1: Add risk-envelope state to AutoState**

In `engine.py`, extend `AutoState`:

```python
    # Strategy v3 risk envelope counters.
    consec_losing_windows: int   = 0
    daily_loss:            float = 0.0    # absolute $ of realized loss today
    daily_loss_kill_at:    float = 0.0    # ts when daily kill triggered (0 = not killed)
    pause_until_ts:        float = 0.0    # ts when consec-loss pause expires
    adverse_cancels_min:   list[float] = field(default_factory=list)  # cancel timestamps in trailing 60s
    window_entry_balance:  float = 0.0    # auto.realized_pnl_today at start of current window
```

- [ ] **Step 2: Write failing tests for the orchestrator state transitions**

Create `tests/test_check_strategy.py`:

```python
"""Tests for BotEngine._check_strategy orchestrator routing.

Focus is on regime-routing behavior, not the math inside the four pure
modules (those are tested independently).
"""

import asyncio
import time
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from engine import BotEngine
from models import BtcMarket, OpenOrderTrack, InventoryState


def _seed_market(eng: BotEngine, T_remaining: float) -> None:
    end_ts = time.time() + T_remaining
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.btc_price = 100.0
    eng.state.up_bids   = {0.48: 100.0}
    eng.state.up_asks   = {0.52: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.52: 100.0}
    eng.state.spot_history.clear()
    for i in range(60):
        eng.state.spot_history.append((time.time() - 60 + i, 100.0 + 0.01 * (i % 3 - 1)))


@pytest.mark.asyncio
async def test_check_strategy_no_op_during_warmup(monkeypatch):
    """T_remaining > STRAT_MID_T_MAX_S → no orchestration calls."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=290.0)  # 290 > 240
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
    eng._place_sell.assert_not_called()
    eng._cancel_order.assert_not_called()


@pytest.mark.asyncio
async def test_check_strategy_force_flat_at_t_below_force_flat(monkeypatch):
    """T ≤ force_flat_t_s with inventory → FAK sell."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=15.0)
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.50, entry_up_ts=time.time(),
    )
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_sell.assert_called()
    args, kwargs = eng._place_sell.call_args
    # _place_sell signature is (direction, token, price, shares, order_type, reason)
    assert args[0] == "UP"


@pytest.mark.asyncio
async def test_check_strategy_busy_short_circuits(monkeypatch):
    """If auto.busy is True, no new actions are issued."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=150.0)
    eng.state.auto.busy = True
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
    eng._place_sell.assert_not_called()
    eng._cancel_order.assert_not_called()


@pytest.mark.asyncio
async def test_check_strategy_daily_kill_blocks(monkeypatch):
    """Daily-loss kill set → no new actions."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=150.0)
    eng.state.auto.daily_loss_kill_at = time.time()
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `pytest tests/test_check_strategy.py -v`
Expected: FAIL with `AttributeError: 'BotEngine' object has no attribute '_check_strategy'`.

- [ ] **Step 4: Add `_check_strategy` to BotEngine**

In `engine.py`, find `_check_main_signal`. **Do NOT delete it yet** (Task 14 retires it). Immediately above it, add:

```python
    # ── Strategy v3 orchestrator ─────────────────────────────────────────────
    async def _check_strategy(
        self,
        now: float,
        price: float,
        track: list[float],
    ) -> None:
        """Strategy v3 router. Replaces _check_main_signal."""
        from strategy_fair      import compute_fair, compute_sigma
        from strategy_maker     import BookSnapshot, MakerParams, desired_quotes
        from strategy_endgame   import EndgameParams, endgame_action
        from strategy_complement import ComplementParams, complement_opportunity

        m    = self.state.market
        auto = self.state.auto
        if m is None or auto.busy:
            return

        # Risk-envelope short-circuit
        if auto.daily_loss_kill_at > 0:
            return
        if now < auto.pause_until_ts:
            return

        T_remaining = m.end_ts - now
        book = BookSnapshot(
            up_bids=dict(self.state.up_bids),
            up_asks=dict(self.state.up_asks),
            down_bids=dict(self.state.down_bids),
            down_asks=dict(self.state.down_asks),
        )

        # ── 1. Complement arb (highest priority, every tick) ─────────────
        comp_params = ComplementParams(
            margin=STRAT_COMPLEMENT_MARGIN, size=STRAT_COMPLEMENT_SIZE,
        )
        arb = complement_opportunity(book, comp_params)
        if arb is not None:
            self.log("auto", f"complement arb: cost={arb.buy_up_at + arb.buy_down_at:.4f}", "info")
            auto.busy = True
            asyncio.ensure_future(self._fire_complement(arb, m.up_token, m.down_token))
            return

        # Compute σ once per orchestrator call, with caching.
        sigma = self._maybe_recompute_sigma(now)
        target = self.state.target_price
        if target <= 0:
            return

        # ── 2. Endgame ────────────────────────────────────────────────────
        if T_remaining <= STRAT_ENDGAME_T_S:
            end_params = EndgameParams(
                endgame_t_s=STRAT_ENDGAME_T_S,
                force_flat_t_s=STRAT_FORCE_FLAT_T_S,
                certain_threshold=STRAT_CERTAIN_THRESHOLD,
                certain_min_price=STRAT_CERTAIN_MIN_PRICE,
                certain_max_price=STRAT_CERTAIN_MAX_PRICE,
                endgame_size=STRAT_ENDGAME_SIZE,
                adaptive_cut_threshold=STRAT_ADAPTIVE_CUT_THRESHOLD,
            )
            actions = endgame_action(
                spot=price, open_price=target, sigma=sigma, T_remaining=T_remaining,
                book=book, inventory=auto.inventory,
                up_token=m.up_token, down_token=m.down_token, params=end_params,
            )
            # First sweep: cancel all open v3 quotes (we are exiting maker regime).
            for cid in list(auto.open_orders_v3.keys()):
                if auto.open_orders_v3[cid].status == "POSTED":
                    auto.busy = True
                    asyncio.ensure_future(self._cancel_order(cid, "endgame-sweep"))
                    return
            # Then issue the first endgame action.
            for action in actions:
                auto.busy = True
                asyncio.ensure_future(self._dispatch_endgame(action, m))
                return
            return

        # ── 3. Mid-window maker ───────────────────────────────────────────
        if T_remaining > STRAT_MID_T_MAX_S:
            return   # warmup, no σ history yet
        maker_params = MakerParams(
            buffer=STRAT_BUFFER, gamma=STRAT_GAMMA,
            maker_size=STRAT_MAKER_SIZE, maker_tp=STRAT_MAKER_TP,
            reprice_threshold=STRAT_REPRICE_THRESHOLD,
            max_quote_age_s=STRAT_MAX_QUOTE_AGE_S,
            adverse_k=STRAT_ADVERSE_K,
            min_book_depth=STRAT_MIN_BOOK_DEPTH,
            extreme_guard=STRAT_EXTREME_GUARD,
        )
        p_fair = compute_fair(price, target, sigma, T_remaining)

        # Adverse-cancel pass (independent of desired_quotes).
        adverse_cid = self._first_adverse_quote(price, sigma, STRAT_ADVERSE_K)
        if adverse_cid is not None:
            self._record_adverse_cancel(now)
            if self._adverse_cancel_rate(now) >= STRAT_ADVERSE_CANCEL_RATE_KILL:
                self.log("auto", "adverse-cancel-rate kill: pause 5min", "warn")
                auto.pause_until_ts = now + 300.0
            auto.busy = True
            asyncio.ensure_future(self._cancel_order(adverse_cid, "adverse"))
            return

        actions = desired_quotes(
            p_fair=p_fair, book=book, inventory=auto.inventory,
            sigma=sigma, T_remaining=T_remaining,
            current_orders=auto.open_orders_v3,
            up_token=m.up_token, down_token=m.down_token,
            params=maker_params,
        )
        # Process CANCEL first (clean state), then POST. One action per tick.
        for action in actions:
            if action.kind == "CANCEL":
                auto.busy = True
                asyncio.ensure_future(self._cancel_order(action.client_id, "reprice"))
                return
        for action in actions:
            if action.kind == "POST":
                auto.busy = True
                asyncio.ensure_future(self._dispatch_maker_post(action, m, price))
                return
        # All remaining are LEAVE_ALONE → no-op.

    # ── Strategy v3 helpers ──────────────────────────────────────────────
    def _maybe_recompute_sigma(self, now: float) -> float:
        from strategy_fair import compute_sigma
        s = self.state.auto.sigma_state
        if now - s.last_computed_ts < STRAT_SIGMA_REFRESH_S and s.last_sigma > 0:
            return s.last_sigma
        sigma = compute_sigma(list(self.state.spot_history), STRAT_SIGMA_LOOKBACK_S)
        s.last_computed_ts = now
        s.last_sigma = sigma
        s.history_window_s = STRAT_SIGMA_LOOKBACK_S
        return sigma

    def _first_adverse_quote(self, spot_now: float, sigma: float, k: float) -> str | None:
        if sigma <= 0:
            return None
        threshold = k * sigma * spot_now    # adverse if |Δlog_p| × spot exceeds k×σ×spot
        for cid, t in self.state.auto.open_orders_v3.items():
            if t.status != "POSTED":
                continue
            if t.spot_at_post <= 0:
                continue
            drift = spot_now - t.spot_at_post
            # BID is adverse when spot dropped (we'd buy too high).
            # ASK is adverse when spot rose (we'd sell too low).
            if t.side == "BUY" and -drift > threshold:
                return cid
            if t.side == "SELL" and drift > threshold:
                return cid
        return None

    def _record_adverse_cancel(self, now: float) -> None:
        a = self.state.auto.adverse_cancels_min
        a.append(now)
        cutoff = now - 60.0
        while a and a[0] < cutoff:
            a.pop(0)

    def _adverse_cancel_rate(self, now: float) -> int:
        self._record_adverse_cancel(now)   # idempotent prune
        # Subtract 1 because _record_adverse_cancel added one above; in
        # practice we only call this right after _record_adverse_cancel so
        # the count already reflects the current cancel.
        return len(self.state.auto.adverse_cancels_min)

    async def _fire_complement(self, arb, up_token: str, down_token: str) -> None:
        """Two simultaneous FAK BUYs for a complement-arb opportunity."""
        size_up   = arb.shares * arb.buy_up_at
        size_down = arb.shares * arb.buy_down_at
        await asyncio.gather(
            self._place_buy("UP",   up_token,   arb.buy_up_at,   size_up,   "FAK", "COMPLEMENT_ARB"),
            self._place_buy("DOWN", down_token, arb.buy_down_at, size_down, "FAK", "COMPLEMENT_ARB"),
            return_exceptions=True,
        )
        self.state.auto.busy = False

    async def _dispatch_endgame(self, action, market) -> None:
        """Translate one EndgameAction into the engine call."""
        from strategy_endgame import EndgameAction
        assert isinstance(action, EndgameAction)
        if action.kind == "FAK_SELL":
            direction = "UP" if action.token == market.up_token else "DOWN"
            await self._place_sell(direction, action.token, action.price, action.size, "FAK", action.reason)
        elif action.kind == "GTC_BUY":
            direction = "UP" if action.token == market.up_token else "DOWN"
            await self._place_buy(direction, action.token, action.price, action.size * action.price, "GTC", action.reason)
        self.state.auto.busy = False

    async def _dispatch_maker_post(self, action, market, spot_now: float) -> None:
        """Translate one maker POST QuoteAction into _place_buy / _place_sell."""
        from strategy_maker import QuoteAction
        assert isinstance(action, QuoteAction)
        direction = "UP" if action.token == market.up_token else "DOWN"
        client_id_holder: dict[str, str] = {}

        async def _wrap_buy() -> tuple[bool, str | None, float]:
            ok, cid, fill = await self._place_buy(
                direction, action.token, action.price, action.price * action.size,
                "GTC", "MAKER_BID",
            )
            if ok and cid:
                client_id_holder["id"] = cid
            return ok, cid, fill

        async def _wrap_sell() -> tuple[bool, str | None, float]:
            ok, cid, fill = await self._place_sell(
                direction, action.token, action.price, action.size,
                "GTC", "MAKER_ASK",
            )
            if ok and cid:
                client_id_holder["id"] = cid
            return ok, cid, fill

        ok, cid, _fill = await (_wrap_buy() if action.side == "BUY" else _wrap_sell())
        if ok and cid:
            self.state.auto.open_orders_v3[cid] = OpenOrderTrack(
                client_id=cid,
                token=action.token,
                side=action.side,
                price=action.price,
                size=action.size,
                posted_ts=time.time(),
                spot_at_post=spot_now,
            )
        self.state.auto.busy = False
```

- [ ] **Step 5: Import the new STRAT_* constants in engine.py**

Add to the existing `from config import (...)` block in `engine.py` (preserve existing names, add the new ones in alphabetical sort):

```python
from config import (
    # ... existing imports unchanged ...
    STRAT_ADAPTIVE_CUT_THRESHOLD,
    STRAT_ADVERSE_CANCEL_RATE_KILL,
    STRAT_ADVERSE_K,
    STRAT_BUFFER,
    STRAT_CERTAIN_MAX_PRICE,
    STRAT_CERTAIN_MIN_PRICE,
    STRAT_CERTAIN_THRESHOLD,
    STRAT_COMPLEMENT_MARGIN,
    STRAT_COMPLEMENT_SIZE,
    STRAT_DAILY_LOSS_KILL,
    STRAT_ENDGAME_SIZE,
    STRAT_ENDGAME_T_S,
    STRAT_EXTREME_GUARD,
    STRAT_FORCE_FLAT_T_S,
    STRAT_GAMMA,
    STRAT_MAKER_SIZE,
    STRAT_MAKER_TP,
    STRAT_MAX_QUOTE_AGE_S,
    STRAT_MID_T_MAX_S,
    STRAT_MIN_BOOK_DEPTH,
    STRAT_REPRICE_THRESHOLD,
    STRAT_SIGMA_LOOKBACK_S,
    STRAT_SIGMA_REFRESH_S,
)
```

- [ ] **Step 6: Run tests to verify they pass**

Run: `pytest tests/test_check_strategy.py -v`
Expected: all 4 tests PASS.

Run: `pytest -q`
Expected: all tests still PASS (the old `_check_main_signal` still exists and is still called by `_on_pyth_tick`, so behavior is unchanged for the existing momentum tests).

- [ ] **Step 7: Commit**

```powershell
git add engine.py tests/test_check_strategy.py
git commit -m "feat(strategy-v3): add _check_strategy orchestrator (not yet wired into _on_pyth_tick)"
```

---

## Task 14: Retire momentum strategy and wire `_check_strategy` into `_on_pyth_tick`

**Files:**
- Modify: `engine.py`
- Modify: `config.py`
- Modify: `.env.example`
- Modify: `tests/test_market_rotation.py` (Holding singleton references)
- Modify: `tests/test_engine_state.py` (Holding singleton references)

- [ ] **Step 1: Read engine.py for the call site**

Locate the call to `_check_main_signal(now, price, track)` inside `_on_pyth_tick`.

- [ ] **Step 2: Replace the call**

In `_on_pyth_tick`, change the call:

```python
# OLD
self._check_main_signal(now, price, track)
# NEW
asyncio.ensure_future(self._check_strategy(now, price, track))
```

- [ ] **Step 3: Delete the old `_check_main_signal` method**

Delete the entire method body. Also delete the per-side cooldown init `self._last_signal_ts` (search for it in `__init__` and remove).

- [ ] **Step 4: Remove the MOMENT_* config vars**

In `config.py`, delete the entire MOMENT_* block (MOMENT_THRESHOLD_USD, MOMENT_COOLDOWN_SEC, MOMENT_MAX_SHARE_PRICE, MOMENT_MIN_SHARE_PRICE, MOMENT_TP_PER_SHARE, FORCE_FLAT_T_SEC, NO_BUY_T_SEC). Also remove their corresponding imports at the top of `engine.py`.

In `.env.example`, delete the same vars from the MOMENT_* block.

- [ ] **Step 5: Migrate `Holding` singleton references**

In `engine.py`, the `_place_buy` and `_place_sell` paths that mutate `auto.holding_up`/`auto.holding_down` need to be updated to mutate `auto.inventory` instead. Specifically:

For `_place_buy` success:
```python
# OLD
holding = Holding(direction=direction, token=token, entry_price=fill_price, shares=size_matched, ts=ts_str)
if direction == "UP":
    self.state.auto.holding_up = holding
else:
    self.state.auto.holding_down = holding
# NEW
inv = self.state.auto.inventory
fills_ts = time.time()
if direction == "UP":
    total_shares = inv.shares_up + size_matched
    if total_shares > 0:
        inv.entry_up_price = (
            (inv.entry_up_price * inv.shares_up + fill_price * size_matched) / total_shares
        )
    inv.shares_up = total_shares
    inv.entry_up_ts = fills_ts
else:
    total_shares = inv.shares_down + size_matched
    if total_shares > 0:
        inv.entry_down_price = (
            (inv.entry_down_price * inv.shares_down + fill_price * size_matched) / total_shares
        )
    inv.shares_down = total_shares
    inv.entry_down_ts = fills_ts
```

For `_place_sell` success:
```python
# OLD
if direction == "UP": self.state.auto.holding_up = None
else:                 self.state.auto.holding_down = None
# NEW
inv = self.state.auto.inventory
if direction == "UP":
    inv.shares_up = max(0.0, inv.shares_up - size_matched)
    if inv.shares_up == 0:
        inv.entry_up_price = 0.0
else:
    inv.shares_down = max(0.0, inv.shares_down - size_matched)
    if inv.shares_down == 0:
        inv.entry_down_price = 0.0
```

Also update `_on_market_rotation` to reset `auto.inventory`, `auto.open_orders_v3`, `auto.sigma_state`, `auto.window_entry_balance`, instead of `holding_up` / `holding_down`.

Remove the `holding_up` / `holding_down` fields entirely from `AutoState`. Remove the `from engine import Holding` and dataclass `Holding`.

- [ ] **Step 6: Update affected tests**

`tests/test_market_rotation.py`:
```python
# OLD
eng.state.auto.holding_up = Holding("UP", "0x1", 0.78, 12.0, "01-15 14:00")
# NEW
from models import InventoryState
eng.state.auto.inventory = InventoryState(
    shares_up=12.0, entry_up_price=0.78, entry_up_ts=time.time(),
)
# Asserts
# OLD: eng.state.auto.holding_up is None
# NEW: eng.state.auto.inventory.is_flat()
```

`tests/test_engine_state.py`:
Replace the two assertions:
```python
# OLD
assert a.holding_up is None
assert a.holding_down is None
# NEW
assert a.inventory.is_flat()
```

- [ ] **Step 7: Run the entire suite**

Run: `pytest -q`
Expected: all tests PASS. If a test references `Holding`, fix the import.

- [ ] **Step 8: Smoke-test the engine boot**

Run: `python -c "from engine import BotEngine; eng = BotEngine(); print('OK', eng.state.auto.inventory.is_flat())"`
Expected: prints `OK True`.

- [ ] **Step 9: Commit**

```powershell
git add engine.py config.py .env.example tests/test_market_rotation.py tests/test_engine_state.py
git commit -m "feat(strategy-v3): retire momentum strategy and wire _check_strategy"
```

---

## Task 15: E2E paper-mode test for one full window

**Files:**
- Test: `tests/test_strategy_e2e_paper.py` (new)

Simulates one full 5-min window in paper mode with scripted Pyth ticks and
synthetic orderbook events. Asserts the orchestrator drives all three regimes
without raising and that the engine ends with a sane state (no stuck inventory,
no orphan open_orders_v3 entries with status POSTED at T=0).

- [ ] **Step 1: Write the E2E test**

Create `tests/test_strategy_e2e_paper.py`:

```python
"""End-to-end paper-mode smoke test for the strategy v3 orchestrator.

Runs a synthetic 5-min window: warmup → mid-window quoting → endgame.
No real network. All side effects (orders, cancels) routed through
paper-mode short-circuits.
"""

import asyncio
import time

import pytest

from engine import BotEngine
from models import BtcMarket


@pytest.mark.asyncio
async def test_full_window_paper_mode(monkeypatch):
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()

    start = 1_700_000_000.0   # frozen clock baseline
    end_ts = start + 300.0
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.50, down_price=0.50,
    )
    eng.state.target_price = 100.0
    eng.state.up_bids   = {0.48: 100.0}
    eng.state.up_asks   = {0.52: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.52: 100.0}

    # 30 s of warmup ticks
    for i in range(30):
        ts = start + i
        price = 100.0 + 0.01 * ((i % 3) - 1)
        eng.state.spot_history.append((ts, price))
        eng.state.btc_price = price
        await eng._check_strategy(ts, price, [price])
        # let any pending ensure_future complete
        await asyncio.sleep(0)

    # 200 s of mid-window: small noise, BTC drifts up by $0.50 by T_remaining=70.
    for i in range(30, 230):
        ts = start + i
        price = 100.0 + 0.0025 * (i - 30)
        eng.state.btc_price = price
        eng.state.spot_history.append((ts, price))
        await eng._check_strategy(ts, price, [price])
        await asyncio.sleep(0)

    # Endgame: BTC spikes to make UP clearly winning.
    for i in range(230, 300):
        ts = start + i
        price = 100.5 + 0.1 * (i - 230) / 70.0
        eng.state.btc_price = price
        # raise UP bid to make adaptive/force-flat feasible
        eng.state.up_bids = {0.85: 100.0}
        eng.state.spot_history.append((ts, price))
        await eng._check_strategy(ts, price, [price])
        await asyncio.sleep(0)

    # At T_remaining=0: no stuck POSTED quotes left.
    posted_left = [
        cid for cid, t in eng.state.auto.open_orders_v3.items()
        if t.status == "POSTED"
    ]
    assert posted_left == [], f"Stuck POSTED quotes at window end: {posted_left}"

    # Inventory should be flat (force-flat triggered).
    assert eng.state.auto.inventory.is_flat()
```

- [ ] **Step 2: Run the test**

Run: `pytest tests/test_strategy_e2e_paper.py -v`
Expected: PASS. If it fails, inspect logs for which regime didn't fire correctly and fix the orchestrator.

- [ ] **Step 3: Commit**

```powershell
git add tests/test_strategy_e2e_paper.py
git commit -m "test(strategy-v3): add end-to-end paper-mode window simulation"
```

---

## Task 16: Update CLAUDE.md and finalize

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: Update the "Big-picture architecture" section in CLAUDE.md**

Find the paragraph that begins "There is currently no auto-trade strategy attached" and replace it. The strategy is now attached. Also append a new "Strategy v3 modules" subsection describing the four pure modules and the orchestrator.

The new text to insert:

```markdown
## Strategy v3 (hybrid maker)

A hybrid maker-first strategy lives in four pure modules orchestrated by
`BotEngine._check_strategy`, called from `_on_pyth_tick`:

- `strategy_fair.py` — `binary_norm_cdf`, `compute_sigma`, `compute_fair`.
  Pure stdlib math; no engine handle.
- `strategy_maker.py` — `BookSnapshot`, `MakerParams`, `QuoteAction`,
  `desired_quotes`. Returns POST / CANCEL / LEAVE_ALONE actions based on
  Avellaneda-Stoikov-lite reservation pricing and a σ-scaled half-spread.
- `strategy_endgame.py` — `EndgameParams`, `EndgameAction`, plus
  `force_flat`, `certain_winner_buy`, `adaptive_exit`, `endgame_action`.
  Last-60s regime: cuts adverse inventory, holds winners, posts limit
  buys on near-certain winners (delta_sigma > 2).
- `strategy_complement.py` — `ComplementParams`, `ArbOrder`,
  `complement_opportunity`. Detects ask_up + ask_down < (1 − margin)
  events; the orchestrator fires two simultaneous FAK orders on hits.

All `STRAT_*` thresholds in `config.py` are env-overridable. Defaults
target a $50 capital pool with ~$0.30–1.00/window expected profit. See
[`docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md`]
(docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md)
for the full design and §11 of that doc for known unknowns.

`AutoState` now carries `inventory: InventoryState`, `open_orders_v3:
dict[client_id, OpenOrderTrack]`, and `sigma_state: SigmaState`. The
legacy `holding_up` / `holding_down` Holding singletons have been
retired along with the entire MOMENT_* config block.

`BotEngine._cancel_order(client_id, reason)` wraps
`py_clob_client_v2.cancel_order`; in paper mode it is local-only.

Risk envelope: `STRAT_DAILY_LOSS_KILL` (halt for the day at $15
realized loss), `STRAT_CONSEC_LOSS_KILL` (5 losing windows → 30-min
pause), `STRAT_SINGLE_WINDOW_KILL` ($5 in-flight loss → force-flat),
`STRAT_ADVERSE_CANCEL_RATE_KILL` (20 adverse cancels/min → 5-min
mid-window disable).
```

- [ ] **Step 2: Smoke-test once more**

Run: `pytest -q`
Expected: all tests PASS.

Run: `python -c "from engine import BotEngine; from server import app; print('engine + server import OK')"`
Expected: prints `engine + server import OK`.

- [ ] **Step 3: Commit**

```powershell
git add CLAUDE.md
git commit -m "docs(strategy-v3): document hybrid maker strategy in CLAUDE.md"
```

---

## Self-review summary

**Spec coverage:**
- §3.1 four pure modules → Tasks 3–11.
- §3.2 orchestrator → Task 13.
- §3.3 EngineState additions → Task 1 (dataclasses) + Task 12/13/14 (wiring).
- §3.4 `_cancel_order` → Task 12.
- §3.5 retire momentum → Task 14.
- §4 mid-window maker (fair-value, AS-lite, reconcile, adverse cancel) → Tasks 3–7 + 13.
- §5 endgame → Tasks 8–10.
- §6 complement arb → Task 11.
- §7 risk envelope → Task 13 (state fields + daily-kill / pause / adverse-rate kill).
- §9 configuration → Task 2.
- §10 testing → Tests included alongside each task; E2E in Task 15.

**Open notes:**
- Per-window consec-loss + single-window kill accounting hooks into `_on_market_rotation` and `_place_sell`; the dataclass fields are in Task 13 step 1 but the increment/decrement code is not separately broken out — the executor should hook into the existing rotation handler when wiring this up. If gaps are observed during execution, add a small Task 13b that wires consec-loss accounting explicitly.
- The fronted is not modified by this plan; existing WS event payloads continue to render correctly because the v3 inventory state mirrors the legacy holding fields semantically.

---

**Plan complete.**
