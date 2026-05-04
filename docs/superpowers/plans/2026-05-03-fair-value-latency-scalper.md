# Fair-Value Latency Scalper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the current Δ/momentum/last-window strategy in `strategy.py` with a fair-value latency scalper that exploits the ~1s lag between Pyth BTC ticks and Polymarket orderbook reactions, targeting $50–100/day on $50 capital with strict per-trade and daily risk limits.

**Architecture:** New pure modules `strategy_pricing.py` (Black-Scholes-style binary fair value + rolling-σ estimator) and `strategy_risk.py` (DailyPnL kill-switch + consecutive-loss circuit breaker). `strategy.py` keeps order-submission plumbing unchanged but the signal logic (`_check_main_signal`) is rewritten as a small orchestrator over `should_enter` / `should_exit` pure functions. Five new helper methods on `BotEngine` (`_preflight_ok`, `_iter_holdings_with_bids`, `_top_ask_with_depth`, `_side_eligible`, `_book_sane`) bridge engine state to the pure-function decision layer.

**Tech Stack:** Python 3.13 stdlib only (`math.erf` for normal CDF — no scipy), `pytest` + `pytest-asyncio` for tests. No new dependencies.

**Spec:** [strategy.md](../../../strategy.md)

---

## File Structure

| File | Action | Responsibility |
|---|---|---|
| `config.py` | Modify (append) | Add `STRAT_*` v2 constants. Keep old constants (unused after switch) for now; deletion in final cleanup task. |
| `strategy_pricing.py` | Create | Pure functions `binary_norm_cdf`, `compute_fair`, `compute_sigma`. No imports from project. |
| `strategy_risk.py` | Create | `DailyPnL` and `CircuitBreaker` classes. UTC date helper. No imports from project. |
| `strategy_signals.py` | Create | Pure functions `should_enter`, `should_exit`. Takes plain values (no engine handle). |
| `engine.py` | Modify | Add 4 telemetry fields to `AutoState`. Add 5 helper methods to `BotEngine`. Wire `DailyPnL` + `CircuitBreaker` instances into `__init__`. |
| `strategy.py` | Modify | Rewrite `_check_main_signal`. Add P&L hook in `_place_sell`. Keep all other methods byte-identical. Remove unused config imports. |
| `tests/test_strategy_pricing.py` | Create | TDD coverage of all 3 pricing functions. |
| `tests/test_strategy_risk.py` | Create | TDD coverage of `DailyPnL` and `CircuitBreaker`. |
| `tests/test_strategy_signals.py` | Create | Decision-table tests for `should_enter` / `should_exit`. |
| `tests/test_engine_helpers.py` | Create | Tests for the 5 new `BotEngine` helper methods using synthetic state. |

**Old strategy code removal** is the last task — kept in place during development so the engine remains runnable between commits.

---

## Task 1: Add v2 config constants

**Files:**
- Modify: [config.py](config.py)

- [ ] **Step 1: Append the new constants block to `config.py` after the existing strategy parameters block**

Append at the end of the `# ── Strategy parameters ──` block (after line 22, before the `# ── Server ──` block):

```python
# ── Strategy v2 (fair-value latency scalper) ─────────────────────────────────
STRAT_AUTO_SIZE          = float(os.getenv("STRAT_AUTO_SIZE",          "1.50"))
STRAT_TP_PER_SHARE       = float(os.getenv("STRAT_TP_PER_SHARE",       "0.10"))
STRAT_SL_PER_SHARE       = float(os.getenv("STRAT_SL_PER_SHARE",       "0.067"))
STRAT_DEEP_ITM_THRESHOLD = float(os.getenv("STRAT_DEEP_ITM_THRESHOLD", "0.92"))
STRAT_MIN_EDGE           = float(os.getenv("STRAT_MIN_EDGE",           "0.04"))
STRAT_MAX_ENTRY_PRICE    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",    "0.85"))
STRAT_MIN_BOOK_DEPTH     = float(os.getenv("STRAT_MIN_BOOK_DEPTH",     "1.50"))
STRAT_T_ENTRY_MIN        = float(os.getenv("STRAT_T_ENTRY_MIN",        "10"))
STRAT_T_ENTRY_MAX        = float(os.getenv("STRAT_T_ENTRY_MAX",        "280"))
STRAT_T_TIMEOUT_EXIT     = float(os.getenv("STRAT_T_TIMEOUT_EXIT",     "8"))
STRAT_DAILY_KILL_USD     = float(os.getenv("STRAT_DAILY_KILL_USD",     "20"))
STRAT_CONSEC_LOSS_LIMIT  = int(  os.getenv("STRAT_CONSEC_LOSS_LIMIT",  "5"))
STRAT_BREAKER_PAUSE_SEC  = float(os.getenv("STRAT_BREAKER_PAUSE_SEC",  "60"))
STRAT_SIGMA_LOOKBACK_SEC = float(os.getenv("STRAT_SIGMA_LOOKBACK_SEC", "60"))
STRAT_SIGMA_FLOOR        = float(os.getenv("STRAT_SIGMA_FLOOR",        "2.0"))
STRAT_SIGMA_CEIL         = float(os.getenv("STRAT_SIGMA_CEIL",         "20.0"))
STRAT_SIGMA_FALLBACK     = float(os.getenv("STRAT_SIGMA_FALLBACK",     "5.0"))
STRAT_BOOK_PAR_MIN       = float(os.getenv("STRAT_BOOK_PAR_MIN",       "0.96"))
STRAT_BOOK_PAR_MAX       = float(os.getenv("STRAT_BOOK_PAR_MAX",       "1.10"))
STRAT_OUTLIER_SIGMA_MUL  = float(os.getenv("STRAT_OUTLIER_SIGMA_MUL",  "5.0"))
STRAT_PAPER_MODE         = os.getenv("STRAT_PAPER_MODE", "0") == "1"
```

- [ ] **Step 2: Verify import works**

Run: `python -c "import config; print(config.STRAT_AUTO_SIZE, config.STRAT_PAPER_MODE)"`
Expected: `1.5 False`

- [ ] **Step 3: Commit**

```bash
git add config.py
git commit -m "Add Strategy v2 config constants (fair-value scalper)"
```

---

## Task 2: Create `strategy_pricing.py` — `binary_norm_cdf`

**Files:**
- Create: `strategy_pricing.py`
- Test: `tests/test_strategy_pricing.py`

- [ ] **Step 1: Write failing tests for `binary_norm_cdf`**

Create `tests/test_strategy_pricing.py`:

```python
import math

import pytest

from strategy_pricing import binary_norm_cdf


def test_binary_norm_cdf_at_zero_is_half():
    assert binary_norm_cdf(0.0) == pytest.approx(0.5, abs=1e-9)


def test_binary_norm_cdf_large_positive_is_one():
    assert binary_norm_cdf(10.0) == pytest.approx(1.0, abs=1e-9)


def test_binary_norm_cdf_large_negative_is_zero():
    assert binary_norm_cdf(-10.0) == pytest.approx(0.0, abs=1e-9)


def test_binary_norm_cdf_at_one_matches_known_value():
    # Φ(1) ≈ 0.8413447
    assert binary_norm_cdf(1.0) == pytest.approx(0.8413447, abs=1e-5)


def test_binary_norm_cdf_symmetric_about_zero():
    for d in (0.5, 1.0, 1.5, 2.0):
        assert binary_norm_cdf(d) + binary_norm_cdf(-d) == pytest.approx(1.0, abs=1e-9)


def test_binary_norm_cdf_monotone_increasing():
    vals = [binary_norm_cdf(d) for d in (-2.0, -1.0, 0.0, 1.0, 2.0)]
    assert vals == sorted(vals)
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_pricing.py -v`
Expected: All 6 tests FAIL with `ModuleNotFoundError: No module named 'strategy_pricing'`

- [ ] **Step 3: Implement `binary_norm_cdf`**

Create `strategy_pricing.py`:

```python
"""Strategy v2 pricing functions — pure, no project imports, no I/O."""
from __future__ import annotations

import math


def binary_norm_cdf(d: float) -> float:
    """Standard normal CDF. Φ(d) = 0.5 * (1 + erf(d / sqrt(2)))."""
    return 0.5 * (1.0 + math.erf(d / math.sqrt(2.0)))
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_pricing.py -v`
Expected: All 6 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_pricing.py tests/test_strategy_pricing.py
git commit -m "Add binary_norm_cdf pure function for Strategy v2"
```

---

## Task 3: `strategy_pricing.compute_fair`

**Files:**
- Modify: `strategy_pricing.py`
- Modify: `tests/test_strategy_pricing.py`

- [ ] **Step 1: Append failing tests for `compute_fair`**

Append to `tests/test_strategy_pricing.py`:

```python
from strategy_pricing import compute_fair


def test_compute_fair_at_target_is_half():
    # BTC == target → P(UP) = 0.5 regardless of T or σ
    assert compute_fair(60_000, 60_000, T=150.0, sigma=5.0) == pytest.approx(0.5, abs=1e-9)
    assert compute_fair(60_000, 60_000, T=10.0,  sigma=2.0) == pytest.approx(0.5, abs=1e-9)


def test_compute_fair_above_target_more_likely_up():
    p = compute_fair(60_030, 60_000, T=150.0, sigma=5.0)
    assert 0.5 < p < 1.0


def test_compute_fair_below_target_less_likely_up():
    p = compute_fair(59_970, 60_000, T=150.0, sigma=5.0)
    assert 0.0 < p < 0.5


def test_compute_fair_late_window_with_lead_approaches_one():
    # 30s left, +$60 lead, σ=$5/√sec → d = 60/(5*√30) ≈ 2.19 → ~0.986
    p = compute_fair(60_060, 60_000, T=30.0, sigma=5.0)
    assert p == pytest.approx(0.9857, abs=1e-3)


def test_compute_fair_early_window_with_small_lead_near_half():
    # 250s left, +$10 lead, σ=$5 → d = 10/(5*√250) ≈ 0.126 → ~0.550
    p = compute_fair(60_010, 60_000, T=250.0, sigma=5.0)
    assert 0.50 < p < 0.56


def test_compute_fair_T_zero_returns_half_when_at_target():
    # Edge case: T=0 must not raise; degenerate to 0.5 if BTC==target.
    assert compute_fair(60_000, 60_000, T=0.0, sigma=5.0) == pytest.approx(0.5, abs=1e-9)


def test_compute_fair_T_zero_returns_one_above_target():
    # T=0 with BTC > target → P(UP) = 1.0 (already settled).
    assert compute_fair(60_010, 60_000, T=0.0, sigma=5.0) == pytest.approx(1.0, abs=1e-9)


def test_compute_fair_T_zero_returns_zero_below_target():
    assert compute_fair(59_990, 60_000, T=0.0, sigma=5.0) == pytest.approx(0.0, abs=1e-9)


def test_compute_fair_negative_T_treated_as_zero():
    # Defensive: negative T (shouldn't happen but) treated as resolved.
    assert compute_fair(60_010, 60_000, T=-5.0, sigma=5.0) == pytest.approx(1.0, abs=1e-9)
    assert compute_fair(59_990, 60_000, T=-5.0, sigma=5.0) == pytest.approx(0.0, abs=1e-9)


def test_compute_fair_zero_sigma_treated_as_resolved():
    # σ=0 means no expected movement → outcome already determined by sign.
    assert compute_fair(60_010, 60_000, T=100.0, sigma=0.0) == pytest.approx(1.0, abs=1e-9)
    assert compute_fair(59_990, 60_000, T=100.0, sigma=0.0) == pytest.approx(0.0, abs=1e-9)
    assert compute_fair(60_000, 60_000, T=100.0, sigma=0.0) == pytest.approx(0.5, abs=1e-9)
```

- [ ] **Step 2: Run new tests to verify they fail**

Run: `pytest tests/test_strategy_pricing.py -v -k compute_fair`
Expected: All 10 `compute_fair` tests FAIL with `ImportError`.

- [ ] **Step 3: Implement `compute_fair`**

Append to `strategy_pricing.py`:

```python
def compute_fair(btc: float, target: float, T: float, sigma: float) -> float:
    """Fair-value of UP-side binary outcome at window close.

    Uses a Black-Scholes-style normal CDF on the standardized lead:
        F_up = N( (BTC - target) / (sigma * sqrt(T)) )

    sigma carries units of $ / sqrt(sec) (per-second standard deviation
    of BTC price increments). T is seconds remaining until close.

    Edge cases:
      - T <= 0 or sigma == 0 → outcome is already determined by sign of (btc - target).
      - btc == target with T <= 0 or sigma == 0 → 0.5 (true coin flip).
    """
    diff = btc - target
    if T <= 0.0 or sigma <= 0.0:
        if diff > 0.0: return 1.0
        if diff < 0.0: return 0.0
        return 0.5
    d = diff / (sigma * math.sqrt(T))
    return binary_norm_cdf(d)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_pricing.py -v`
Expected: All tests (binary_norm_cdf + compute_fair) PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_pricing.py tests/test_strategy_pricing.py
git commit -m "Add compute_fair binary pricing for Strategy v2"
```

---

## Task 4: `strategy_pricing.compute_sigma`

**Files:**
- Modify: `strategy_pricing.py`
- Modify: `tests/test_strategy_pricing.py`

- [ ] **Step 1: Append failing tests for `compute_sigma`**

Append to `tests/test_strategy_pricing.py`:

```python
from strategy_pricing import compute_sigma


def test_compute_sigma_empty_history_returns_fallback():
    assert compute_sigma([], lookback_secs=60, now=100.0,
                         fallback=5.0, floor=2.0, ceil=20.0) == 5.0


def test_compute_sigma_too_few_points_returns_fallback():
    # 9 points (< minimum 10) → fallback
    pts = [(t, 60_000.0 + t) for t in range(9)]
    assert compute_sigma(pts, lookback_secs=60, now=8.0,
                         fallback=5.0, floor=2.0, ceil=20.0) == 5.0


def test_compute_sigma_constant_price_returns_floor():
    # 30 ticks, price never moves → σ=0 → clamped up to floor.
    pts = [(float(t) * 0.4, 60_000.0) for t in range(30)]
    sigma = compute_sigma(pts, lookback_secs=60, now=12.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 2.0


def test_compute_sigma_outside_lookback_window_filtered_out():
    # Old points (older than lookback) must be ignored.
    old = [(t * 0.4, 60_000.0 + t * 100.0) for t in range(20)]      # t=[0..7.6]
    fresh = [(100.0 + t * 0.4, 60_000.0) for t in range(30)]        # t=[100..111.6]
    pts = old + fresh
    # now=112, lookback=60 → only fresh remains → constant → floor.
    sigma = compute_sigma(pts, lookback_secs=60.0, now=112.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 2.0


def test_compute_sigma_large_jumps_clamped_to_ceil():
    # 30 ticks, $50 swings at 0.4s intervals → σ ≈ 50/√0.4 ≈ $79/√sec → clamped to ceil=20.
    import itertools
    pts = []
    t = 0.0
    for i, base in enumerate(itertools.cycle([60_000.0, 60_050.0])):
        if i >= 30: break
        pts.append((t, base))
        t += 0.4
    sigma = compute_sigma(pts, lookback_secs=60.0, now=12.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 20.0


def test_compute_sigma_brownian_synthetic_recovers_known_sigma():
    # Synthetic random walk with known σ_per_sec=4.
    # Increments at dt=0.4 should have stddev = 4*sqrt(0.4) ≈ 2.53.
    # After dividing by sqrt(0.4) → recover σ ≈ 4.
    import random
    rng = random.Random(42)
    dt = 0.4
    sigma_true = 4.0
    increments = [rng.gauss(0.0, sigma_true * math.sqrt(dt)) for _ in range(150)]
    pts = [(0.0, 60_000.0)]
    p = 60_000.0
    t = 0.0
    for inc in increments:
        t += dt
        p += inc
        pts.append((t, p))
    sigma = compute_sigma(pts, lookback_secs=60.0, now=t,
                          fallback=5.0, floor=0.5, ceil=20.0)
    # Within 25% of true σ at this sample size.
    assert sigma == pytest.approx(sigma_true, rel=0.25)
```

- [ ] **Step 2: Run new tests to verify they fail**

Run: `pytest tests/test_strategy_pricing.py -v -k compute_sigma`
Expected: All 6 `compute_sigma` tests FAIL with `ImportError`.

- [ ] **Step 3: Implement `compute_sigma`**

Append to `strategy_pricing.py`:

```python
from statistics import stdev
from typing import Sequence


def compute_sigma(
    spot_history: Sequence[tuple[float, float]],
    *,
    lookback_secs: float,
    now: float,
    fallback: float,
    floor: float,
    ceil: float,
    min_points: int = 10,
) -> float:
    """Per-second standard deviation of BTC price increments, in $/sqrt(sec).

    Uses Brownian-motion normalization: a price increment ΔP over time Δt
    has stddev = σ·sqrt(Δt), so dividing each increment by sqrt(Δt) yields
    iid samples with stddev = σ_per_sec.

    Returns `fallback` if fewer than `min_points` samples fall within the
    lookback window. Always clamped to [floor, ceil].
    """
    cutoff = now - lookback_secs
    pts = [(t, p) for t, p in spot_history if t >= cutoff]
    if len(pts) < min_points:
        return fallback

    norm_incs: list[float] = []
    for (t1, p1), (t2, p2) in zip(pts, pts[1:]):
        dt = max(t2 - t1, 1e-3)
        norm_incs.append((p2 - p1) / math.sqrt(dt))

    if len(norm_incs) < 2:
        return fallback

    sd = stdev(norm_incs)
    if sd < floor: return floor
    if sd > ceil:  return ceil
    return sd
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_pricing.py -v`
Expected: All 22 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_pricing.py tests/test_strategy_pricing.py
git commit -m "Add compute_sigma rolling vol estimator for Strategy v2"
```

---

## Task 5: `strategy_risk.DailyPnL`

**Files:**
- Create: `strategy_risk.py`
- Create: `tests/test_strategy_risk.py`

- [ ] **Step 1: Write failing tests for `DailyPnL`**

Create `tests/test_strategy_risk.py`:

```python
from strategy_risk import DailyPnL


def test_daily_pnl_starts_at_zero():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    assert p.realized == 0.0
    assert p.killed() is False


def test_daily_pnl_accumulates_within_day():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    p.add(0.30)
    p.add(-0.20)
    p.add(0.50)
    assert p.realized == pytest.approx(0.60, abs=1e-9)


def test_daily_pnl_killed_at_threshold():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    for _ in range(99):
        p.add(-0.20)         # -19.80
    assert p.killed() is False
    p.add(-0.20)             # -20.00 → killed (≤ -threshold)
    assert p.killed() is True


def test_daily_pnl_resets_on_day_change():
    today = ["2026-05-03"]
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: today[0])
    p.add(-25.0)
    assert p.killed() is True
    today[0] = "2026-05-04"      # day rolled over
    p.add(-1.0)                   # this triggers reset before adding
    assert p.realized == pytest.approx(-1.0, abs=1e-9)
    assert p.killed() is False


def test_daily_pnl_killed_returns_bool_not_truthy_value():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    assert p.killed() is False
    p.add(-21.0)
    assert p.killed() is True


import pytest  # placed at bottom so this file is concise
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_risk.py -v`
Expected: All 5 tests FAIL with `ModuleNotFoundError: No module named 'strategy_risk'`.

- [ ] **Step 3: Implement `DailyPnL`**

Create `strategy_risk.py`:

```python
"""Strategy v2 risk-state classes — small, stateful, no I/O, no project imports."""
from __future__ import annotations

import time as _time
from datetime import datetime, timezone
from typing import Callable


def utc_today_str() -> str:
    """Current UTC date as 'YYYY-MM-DD'."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


class DailyPnL:
    """Cumulative realized P&L for the current UTC day with kill-switch.

    `today_fn` is injected so tests can simulate day boundaries.
    `kill_threshold` is a positive USD value; killed() returns True when
    realized <= -kill_threshold.
    """

    def __init__(
        self,
        kill_threshold: float,
        today_fn: Callable[[], str] = utc_today_str,
    ) -> None:
        self.kill_threshold = float(kill_threshold)
        self._today_fn = today_fn
        self._day = today_fn()
        self.realized = 0.0

    def _maybe_roll(self) -> None:
        cur = self._today_fn()
        if cur != self._day:
            self._day = cur
            self.realized = 0.0

    def add(self, pnl_usd: float) -> None:
        self._maybe_roll()
        self.realized += float(pnl_usd)

    def killed(self) -> bool:
        self._maybe_roll()
        return self.realized <= -self.kill_threshold
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_risk.py -v`
Expected: All 5 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_risk.py tests/test_strategy_risk.py
git commit -m "Add DailyPnL kill-switch class for Strategy v2"
```

---

## Task 6: `strategy_risk.CircuitBreaker`

**Files:**
- Modify: `strategy_risk.py`
- Modify: `tests/test_strategy_risk.py`

- [ ] **Step 1: Append failing tests for `CircuitBreaker`**

Append to `tests/test_strategy_risk.py` (above the bottom-placed `import pytest`):

```python
from strategy_risk import CircuitBreaker


def test_breaker_starts_unpaused():
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: 1000.0)
    assert b.paused() is False


def test_breaker_winners_reset_consec_count():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(4):
        b.on_close(-0.20)
    b.on_close(+0.50)        # winner → reset
    b.on_close(-0.20)        # only 1 consec loss now
    assert b.paused() is False


def test_breaker_trips_at_exactly_loss_limit():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(4):
        b.on_close(-0.20)
    assert b.paused() is False
    b.on_close(-0.20)        # 5th consec loss → trip
    assert b.paused() is True


def test_breaker_pause_clears_after_pause_secs():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(5):
        b.on_close(-0.20)
    assert b.paused() is True
    t[0] = 1059.9
    assert b.paused() is True
    t[0] = 1060.1
    assert b.paused() is False


def test_breaker_resets_consec_after_tripping():
    # After trip, consec count resets so we don't immediately re-trip.
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(5):
        b.on_close(-0.20)    # trips
    t[0] = 1100.0            # past pause
    assert b.paused() is False
    b.on_close(-0.20)
    assert b.paused() is False    # only 1 consec since trip
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_risk.py -v -k breaker`
Expected: All 5 breaker tests FAIL with `ImportError`.

- [ ] **Step 3: Implement `CircuitBreaker`**

Append to `strategy_risk.py`:

```python
class CircuitBreaker:
    """Pauses trading after N consecutive losses, for `pause_secs`.

    `time_fn` is injected so tests can simulate the clock without sleeping.
    Any winning close resets `consec_losses` to 0. After tripping,
    `consec_losses` resets so we don't immediately re-trip on the next loss.
    """

    def __init__(
        self,
        loss_limit: int,
        pause_secs: float,
        time_fn: Callable[[], float] = _time.time,
    ) -> None:
        self.loss_limit = int(loss_limit)
        self.pause_secs = float(pause_secs)
        self._time_fn = time_fn
        self.consec_losses = 0
        self.pause_until = 0.0

    def on_close(self, pnl_usd: float) -> None:
        if pnl_usd < 0:
            self.consec_losses += 1
            if self.consec_losses >= self.loss_limit:
                self.pause_until = self._time_fn() + self.pause_secs
                self.consec_losses = 0
        else:
            self.consec_losses = 0

    def paused(self) -> bool:
        return self._time_fn() < self.pause_until
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_risk.py -v`
Expected: All 10 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_risk.py tests/test_strategy_risk.py
git commit -m "Add CircuitBreaker for consecutive-loss pause"
```

---

## Task 7: `strategy_signals.should_enter`

**Files:**
- Create: `strategy_signals.py`
- Create: `tests/test_strategy_signals.py`

- [ ] **Step 1: Write failing tests for `should_enter`**

Create `tests/test_strategy_signals.py`:

```python
from dataclasses import dataclass

import pytest

from strategy_signals import EntryGates, should_enter


def gates(**overrides):
    """Build an EntryGates with sensible defaults; overrides per-test."""
    base = dict(
        min_edge=0.04,
        max_entry_price=0.85,
        min_book_depth=1.50,
        t_entry_min=10.0,
        t_entry_max=280.0,
    )
    base.update(overrides)
    return EntryGates(**base)


def test_enter_fires_on_clear_edge():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is True


def test_enter_blocked_when_edge_below_min():
    # 0.70 - 0.67 = 0.03 < 0.04
    assert should_enter(
        fair=0.70, ask=0.67, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_holding_this_side():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=150.0,
        has_this_side=True, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_holding_other_side_hedge_off():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=True,
        gates=gates(),
    ) is False


def test_enter_blocked_when_T_too_small():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=9.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_T_too_large():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=281.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_ask_above_max_price():
    assert should_enter(
        fair=0.95, ask=0.86, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_book_depth_too_low():
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=1.49, T=150.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_blocked_when_ask_zero_or_none():
    assert should_enter(
        fair=0.70, ask=0.0, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=False,
        gates=gates(),
    ) is False


def test_enter_at_exact_T_boundaries_inclusive():
    # T_min and T_max are inclusive bounds.
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=10.0,
        has_this_side=False, has_other_side=False, gates=gates(),
    ) is True
    assert should_enter(
        fair=0.70, ask=0.65, depth_usd=5.0, T=280.0,
        has_this_side=False, has_other_side=False, gates=gates(),
    ) is True


def test_enter_at_exact_min_edge_boundary_passes():
    # edge == min_edge (0.04) → pass (>= comparison)
    assert should_enter(
        fair=0.69, ask=0.65, depth_usd=5.0, T=150.0,
        has_this_side=False, has_other_side=False, gates=gates(),
    ) is True
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_signals.py -v`
Expected: All 11 tests FAIL with `ModuleNotFoundError: No module named 'strategy_signals'`.

- [ ] **Step 3: Implement `should_enter` and `EntryGates`**

Create `strategy_signals.py`:

```python
"""Strategy v2 decision functions — pure, no engine handle, no I/O."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class EntryGates:
    """Tunable thresholds for the entry rule. Built once from config."""
    min_edge:        float
    max_entry_price: float
    min_book_depth:  float
    t_entry_min:     float
    t_entry_max:     float


def should_enter(
    *,
    fair:           float,
    ask:            float,
    depth_usd:      float,
    T:              float,
    has_this_side:  bool,
    has_other_side: bool,   # hedge OFF in v1 → blocks if True
    gates:          EntryGates,
) -> bool:
    """True iff this side passes every entry gate. Pure function."""
    if has_this_side:                                  return False
    if has_other_side:                                 return False    # hedge OFF
    if T < gates.t_entry_min or T > gates.t_entry_max: return False
    if ask <= 0.0 or ask > gates.max_entry_price:      return False
    if depth_usd < gates.min_book_depth:               return False
    if (fair - ask) < gates.min_edge:                  return False
    return True
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_signals.py -v`
Expected: All 11 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_signals.py tests/test_strategy_signals.py
git commit -m "Add should_enter pure function for Strategy v2"
```

---

## Task 8: `strategy_signals.should_exit`

**Files:**
- Modify: `strategy_signals.py`
- Modify: `tests/test_strategy_signals.py`

- [ ] **Step 1: Append failing tests for `should_exit`**

Append to `tests/test_strategy_signals.py`:

```python
from strategy_signals import ExitGates, ExitDecision, should_exit


def exit_gates(**overrides):
    base = dict(
        tp_per_share=0.10,
        sl_per_share=0.067,
        deep_itm_threshold=0.92,
        t_timeout_exit=8.0,
    )
    base.update(overrides)
    return ExitGates(**base)


def test_exit_returns_none_when_no_bid():
    d = should_exit(entry_price=0.50, top_bid=0.0, T=150.0, gates=exit_gates())
    assert d is None


def test_exit_take_profit_fires_at_tp_threshold():
    # entry 0.50, bid 0.60 → +0.10 → TP
    d = should_exit(entry_price=0.50, top_bid=0.60, T=150.0, gates=exit_gates())
    assert d == ExitDecision(reason="TP", sell_price=0.60)


def test_exit_take_profit_above_threshold_also_fires():
    d = should_exit(entry_price=0.50, top_bid=0.65, T=150.0, gates=exit_gates())
    assert d == ExitDecision(reason="TP", sell_price=0.65)


def test_exit_deep_itm_hold_when_T_low_and_bid_high():
    # entry 0.85, bid 0.93 → +0.08/sh < TP (0.10), but bid >= 0.92 and T <= 30
    d = should_exit(entry_price=0.85, top_bid=0.93, T=25.0, gates=exit_gates())
    assert d is None    # HOLD


def test_exit_TP_wins_over_deep_itm_hold_when_both_apply():
    # entry 0.82, bid 0.93 → +0.11/sh ≥ TP, bid ≥ 0.92, T ≤ 30 → TP wins (design pick 4a).
    d = should_exit(entry_price=0.82, top_bid=0.93, T=25.0, gates=exit_gates())
    assert d == ExitDecision(reason="TP", sell_price=0.93)


def test_exit_timeout_at_T_threshold():
    # T <= 8 and not deep-ITM and not TP → Timeout
    d = should_exit(entry_price=0.50, top_bid=0.52, T=8.0, gates=exit_gates())
    assert d == ExitDecision(reason="Timeout", sell_price=0.52)


def test_exit_timeout_wins_over_SL():
    # SL would otherwise fire (-0.10/sh) but T <= 8 → Timeout (priority over SL).
    d = should_exit(entry_price=0.50, top_bid=0.40, T=7.0, gates=exit_gates())
    assert d == ExitDecision(reason="Timeout", sell_price=0.40)


def test_exit_stop_loss_fires_at_sl_threshold():
    # entry 0.50, bid 0.433 → -0.067/sh → SL
    d = should_exit(entry_price=0.50, top_bid=0.433, T=150.0, gates=exit_gates())
    assert d == ExitDecision(reason="SL", sell_price=0.433)


def test_exit_holds_when_in_neutral_zone():
    # Small drawdown but not at SL, no TP, no timeout, not deep-ITM.
    d = should_exit(entry_price=0.50, top_bid=0.48, T=150.0, gates=exit_gates())
    assert d is None


def test_exit_deep_itm_at_exact_T_boundary():
    # T == 30 (boundary inclusive) and bid == 0.92 → hold (not TP since +0.07 < 0.10).
    d = should_exit(entry_price=0.85, top_bid=0.92, T=30.0, gates=exit_gates())
    assert d is None
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy_signals.py -v -k exit`
Expected: All 10 exit tests FAIL with `ImportError`.

- [ ] **Step 3: Implement `should_exit`, `ExitGates`, `ExitDecision`**

Append to `strategy_signals.py`:

```python
from typing import Optional


@dataclass(frozen=True)
class ExitGates:
    tp_per_share:       float
    sl_per_share:       float    # positive USD value (e.g. 0.067 for -6.7c)
    deep_itm_threshold: float    # bid level that locks the hold-to-resolution branch
    t_timeout_exit:     float


@dataclass(frozen=True)
class ExitDecision:
    reason:     str          # "TP" | "SL" | "Timeout"
    sell_price: float


# T_DEEP_ITM_MAX is the T-window in which deep-ITM hold can suppress non-TP exits.
T_DEEP_ITM_MAX = 30.0


def should_exit(
    *,
    entry_price: float,
    top_bid:     float,
    T:           float,
    gates:       ExitGates,
) -> Optional[ExitDecision]:
    """Returns ExitDecision to sell, or None to hold.

    Priority (per design pick 4a):
      1. Take Profit  (always wins when triggered)
      2. Deep-ITM hold (T <= 30 and bid >= 0.92)  → suppresses Timeout/SL
      3. Timeout      (T <= t_timeout_exit)        → flatten before close
      4. Stop Loss
    """
    if top_bid <= 0.0:
        return None

    pnl_per_share = top_bid - entry_price

    # 1. Take profit
    if pnl_per_share >= gates.tp_per_share:
        return ExitDecision(reason="TP", sell_price=top_bid)

    # 2. Deep-ITM hold
    if T <= T_DEEP_ITM_MAX and top_bid >= gates.deep_itm_threshold:
        return None

    # 3. Time-stop
    if T <= gates.t_timeout_exit:
        return ExitDecision(reason="Timeout", sell_price=top_bid)

    # 4. Stop loss
    if pnl_per_share <= -gates.sl_per_share:
        return ExitDecision(reason="SL", sell_price=top_bid)

    return None
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy_signals.py -v`
Expected: All 21 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_signals.py tests/test_strategy_signals.py
git commit -m "Add should_exit pure function for Strategy v2"
```

---

## Task 9: Add telemetry fields to `AutoState` and risk-state to `BotEngine.__init__`

**Files:**
- Modify: [engine.py](engine.py)
- Test: `tests/test_strategy_risk.py` (extend with engine-construction smoke test)

- [ ] **Step 1: Add telemetry fields to `AutoState`**

In `engine.py`, replace the `AutoState` dataclass (currently lines 48-57) with:

```python
@dataclass
class AutoState:
    enabled:        bool  = False
    size:           float = AUTO_SIZE_DEFAULT
    order_type:     str   = "FOK"
    busy:           bool  = False
    signal_pending: bool  = False
    buy_count:      int   = 0
    holding_up:     Optional[Holding] = None
    holding_down:   Optional[Holding] = None
    # ── Strategy v2 telemetry ────────────────────────────────────────────
    realized_pnl_today: float = 0.0
    daily_killed:       bool  = False
    sigma_per_sec:      float = 0.0
    last_fair_up:       float = 0.0
    last_fair_dn:       float = 0.0
```

- [ ] **Step 2: Wire `DailyPnL` and `CircuitBreaker` into `BotEngine.__init__`**

Find the `BotEngine.__init__` method in `engine.py` and add at the end of `__init__` (after existing field initializations):

```python
        # ── Strategy v2 risk state ──────────────────────────────────────
        from config import (
            STRAT_DAILY_KILL_USD,
            STRAT_CONSEC_LOSS_LIMIT,
            STRAT_BREAKER_PAUSE_SEC,
        )
        from strategy_risk import DailyPnL, CircuitBreaker
        self._daily_pnl = DailyPnL(kill_threshold=STRAT_DAILY_KILL_USD)
        self._breaker   = CircuitBreaker(
            loss_limit=STRAT_CONSEC_LOSS_LIMIT,
            pause_secs=STRAT_BREAKER_PAUSE_SEC,
        )
```

If `__init__` doesn't yet exist (StrategyMixin has no `__init__`), find the class definition and add the import + initialization in the natural place. Verify by running:

```bash
python -c "from engine import BotEngine; e = BotEngine(); print(type(e._daily_pnl).__name__, type(e._breaker).__name__)"
```

Expected: `DailyPnL CircuitBreaker`

- [ ] **Step 3: Add a smoke test confirming engine construction wires risk state**

Append to `tests/test_strategy_risk.py`:

```python
def test_engine_init_creates_risk_state():
    from engine import BotEngine
    eng = BotEngine()
    assert hasattr(eng, "_daily_pnl")
    assert hasattr(eng, "_breaker")
    assert eng._daily_pnl.realized == 0.0
    assert eng._breaker.consec_losses == 0
    # Telemetry defaults present on AutoState
    assert eng.state.auto.realized_pnl_today == 0.0
    assert eng.state.auto.daily_killed is False
    assert eng.state.auto.sigma_per_sec == 0.0
```

- [ ] **Step 4: Run tests**

Run: `pytest tests/test_strategy_risk.py tests/test_market_rotation.py -v`
Expected: All previous tests PASS + new smoke test PASSES + market-rotation test still PASSES.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_strategy_risk.py
git commit -m "Wire DailyPnL + CircuitBreaker + telemetry fields into BotEngine"
```

---

## Task 10: Add 5 helper methods to `BotEngine`

**Files:**
- Modify: [engine.py](engine.py)
- Create: `tests/test_engine_helpers.py`

- [ ] **Step 1: Write failing tests for the 5 helpers**

Create `tests/test_engine_helpers.py`:

```python
import time as _time

import pytest

from engine import BotEngine, Holding
from models import BtcMarket


def _make_engine_with_market(end_offset=200.0):
    eng = BotEngine()
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-1234",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=_time.time() + end_offset,
    )
    eng.state.target_price = 60_000.0
    eng.state.balance = 50.0
    eng.state.auto.enabled = True
    eng._clob = object()       # truthy stand-in (no auth in test)
    return eng


def test_preflight_ok_passes_with_full_state():
    eng = _make_engine_with_market()
    # Need >= 30s of spot history
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0 + i * 0.1) for i in range(40)]
    assert eng._preflight_ok() is True


def test_preflight_blocks_without_clob():
    eng = _make_engine_with_market()
    eng._clob = None
    assert eng._preflight_ok() is False


def test_preflight_blocks_without_market():
    eng = _make_engine_with_market()
    eng.state.market = None
    assert eng._preflight_ok() is False


def test_preflight_blocks_without_target():
    eng = _make_engine_with_market()
    eng.state.target_price = 0.0
    assert eng._preflight_ok() is False


def test_preflight_blocks_when_balance_below_size():
    from config import STRAT_AUTO_SIZE
    eng = _make_engine_with_market()
    eng.state.balance = STRAT_AUTO_SIZE - 0.01
    assert eng._preflight_ok() is False


def test_top_ask_with_depth_returns_min_ask_and_dollar_depth():
    eng = _make_engine_with_market()
    eng.state.up_asks = {0.65: 10.0, 0.70: 5.0}    # top ask = 0.65
    price, depth = eng._top_ask_with_depth("UP")
    assert price == 0.65
    assert depth == pytest.approx(0.65 * 10.0, abs=1e-9)


def test_top_ask_with_depth_returns_zero_when_book_empty():
    eng = _make_engine_with_market()
    eng.state.down_asks = {}
    price, depth = eng._top_ask_with_depth("DOWN")
    assert price == 0.0 and depth == 0.0


def test_iter_holdings_with_bids_pairs_holdings_with_top_bid():
    eng = _make_engine_with_market()
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-01 00:00")
    eng.state.up_bids = {0.55: 100.0, 0.50: 50.0}      # top bid = 0.55
    pairs = list(eng._iter_holdings_with_bids())
    assert len(pairs) == 1
    holding, bid = pairs[0]
    assert holding.direction == "UP" and bid == 0.55


def test_iter_holdings_skips_when_no_holding():
    eng = _make_engine_with_market()
    assert list(eng._iter_holdings_with_bids()) == []


def test_iter_holdings_yields_zero_bid_when_book_empty():
    # Test still must yield the holding so caller's exit logic gets a chance.
    eng = _make_engine_with_market()
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.50, 3.0, "01-01 00:00")
    eng.state.down_bids = {}
    pairs = list(eng._iter_holdings_with_bids())
    assert len(pairs) == 1
    assert pairs[0][1] == 0.0


def test_book_sane_passes_for_normal_book():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.50: 10.0}
    eng.state.down_asks = {0.50: 10.0}    # sum = 1.00, in range
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is True


def test_book_sane_rejects_par_sum_too_low():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.40: 10.0}
    eng.state.down_asks = {0.50: 10.0}    # sum = 0.90 < 0.96
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is False


def test_book_sane_rejects_par_sum_too_high():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.60: 10.0}
    eng.state.down_asks = {0.55: 10.0}    # sum = 1.15 > 1.10
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is False


def test_book_sane_rejects_when_history_too_short():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.50: 10.0}
    eng.state.down_asks = {0.50: 10.0}
    now = _time.time()
    # Only 20s of history (< 30s)
    eng.state.spot_history = [(now - 20 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is False


def test_side_eligible_passes():
    eng = _make_engine_with_market()
    eng.state.up_asks = {0.65: 10.0}
    assert eng._side_eligible("UP", 0.65, 6.5, 150.0) is True


def test_side_eligible_blocks_when_holding_this_side():
    eng = _make_engine_with_market()
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-01 00:00")
    assert eng._side_eligible("UP", 0.65, 6.5, 150.0) is False
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_engine_helpers.py -v`
Expected: All 16 tests FAIL with `AttributeError: 'BotEngine' object has no attribute '_preflight_ok'`.

- [ ] **Step 3: Add the 5 helper methods to `BotEngine`**

In `engine.py`, find the `BotEngine` class and add these methods inside it (anywhere after `__init__`):

```python
    # ── Strategy v2 helper methods ──────────────────────────────────────
    def _preflight_ok(self) -> bool:
        from config import STRAT_AUTO_SIZE
        if self._clob is None:                  return False
        if self.state.market is None:           return False
        if self.state.target_price <= 0:        return False
        if self.state.balance < STRAT_AUTO_SIZE: return False
        return True

    def _top_ask_with_depth(self, side: str) -> tuple[float, float]:
        book = self.state.up_asks if side == "UP" else self.state.down_asks
        if not book:
            return (0.0, 0.0)
        price = min(book.keys())
        size  = book[price]
        return (price, price * size)

    def _top_bid(self, side: str) -> float:
        book = self.state.up_bids if side == "UP" else self.state.down_bids
        return max(book.keys()) if book else 0.0

    def _iter_holdings_with_bids(self):
        if self.state.auto.holding_up is not None:
            yield (self.state.auto.holding_up, self._top_bid("UP"))
        if self.state.auto.holding_down is not None:
            yield (self.state.auto.holding_down, self._top_bid("DOWN"))

    def _book_sane(self) -> bool:
        from config import STRAT_BOOK_PAR_MIN, STRAT_BOOK_PAR_MAX
        up_ask, _ = self._top_ask_with_depth("UP")
        dn_ask, _ = self._top_ask_with_depth("DOWN")
        if up_ask <= 0.0 or dn_ask <= 0.0:
            return False
        par = up_ask + dn_ask
        if par < STRAT_BOOK_PAR_MIN or par > STRAT_BOOK_PAR_MAX:
            return False
        # Need >= 30s of spot history for vol estimator.
        if len(self.state.spot_history) < 2:
            return False
        first_ts = self.state.spot_history[0][0]
        last_ts  = self.state.spot_history[-1][0]
        if (last_ts - first_ts) < 30.0:
            return False
        return True

    def _side_eligible(self, side: str, ask: float, depth_usd: float, T: float) -> bool:
        from config import (
            STRAT_MAX_ENTRY_PRICE, STRAT_MIN_BOOK_DEPTH,
            STRAT_T_ENTRY_MIN, STRAT_T_ENTRY_MAX,
        )
        if side == "UP" and self.state.auto.holding_up is not None:    return False
        if side == "DOWN" and self.state.auto.holding_down is not None: return False
        # Hedge OFF: holding the other side blocks new entry.
        if side == "UP" and self.state.auto.holding_down is not None:  return False
        if side == "DOWN" and self.state.auto.holding_up is not None:  return False
        if ask <= 0.0 or ask > STRAT_MAX_ENTRY_PRICE:                  return False
        if depth_usd < STRAT_MIN_BOOK_DEPTH:                           return False
        if T < STRAT_T_ENTRY_MIN or T > STRAT_T_ENTRY_MAX:             return False
        return True
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_engine_helpers.py -v`
Expected: All 16 tests PASS.

- [ ] **Step 5: Run full test suite to make sure nothing else broke**

Run: `pytest -v`
Expected: All tests PASS.

- [ ] **Step 6: Commit**

```bash
git add engine.py tests/test_engine_helpers.py
git commit -m "Add 5 BotEngine helper methods for Strategy v2 signal layer"
```

---

## Task 11: Rewrite `_check_main_signal` and wire P&L into `_place_sell`

**Files:**
- Modify: [strategy.py](strategy.py)

This is the biggest single change. We replace `_check_main_signal` entirely, and add a small P&L hook to the existing `_place_sell`. All other methods (`_place_buy`, `_submit_order`, `_emit_trade`, `toggle_auto`, etc.) stay byte-identical.

- [ ] **Step 1: Update imports at the top of `strategy.py`**

Replace the `from config import (...)` block (currently lines 11-30) with:

```python
from config import (
    AssetType,
    BalanceAllowanceParams,
    CLOB_OK,
    MarketOrderArgs,
    OrderArgs,
    OrderType,
    OUTCOME_TOKEN_DECIMALS,
    STRAT_AUTO_SIZE,
    STRAT_DEEP_ITM_THRESHOLD,
    STRAT_MIN_EDGE,
    STRAT_MAX_ENTRY_PRICE,
    STRAT_MIN_BOOK_DEPTH,
    STRAT_SIGMA_CEIL,
    STRAT_SIGMA_FALLBACK,
    STRAT_SIGMA_FLOOR,
    STRAT_SIGMA_LOOKBACK_SEC,
    STRAT_SL_PER_SHARE,
    STRAT_TP_PER_SHARE,
    STRAT_T_ENTRY_MAX,
    STRAT_T_ENTRY_MIN,
    STRAT_T_TIMEOUT_EXIT,
    _BUY,
    _SELL,
)

from strategy_pricing import compute_fair, compute_sigma
from strategy_signals import (
    EntryGates, ExitGates, ExitDecision,
    should_enter, should_exit,
)
```

- [ ] **Step 2: Replace `_check_main_signal`**

Locate the existing `_check_main_signal` method (currently lines 100-203) and **replace its entire body** with:

```python
    async def _check_main_signal(self, btc_price: float, _change_2s_unused: float) -> None:
        """Strategy v2: fair-value latency scalper. Per-tick orchestrator."""
        import time
        self.state.auto.signal_pending = False

        if not self.state.auto.enabled:
            return
        if not CLOB_OK:
            return
        if not self._preflight_ok():
            return

        m = self.state.market
        T = m.end_ts - time.time()
        if T <= 0:
            return

        # ── 1. Compute σ and fair values ────────────────────────────────
        now = time.time()
        sigma = compute_sigma(
            self.state.spot_history,
            lookback_secs=STRAT_SIGMA_LOOKBACK_SEC,
            now=now,
            fallback=STRAT_SIGMA_FALLBACK,
            floor=STRAT_SIGMA_FLOOR,
            ceil=STRAT_SIGMA_CEIL,
        )
        fair_up = compute_fair(btc_price, self.state.target_price, T, sigma)
        fair_dn = 1.0 - fair_up
        self.state.auto.sigma_per_sec = sigma
        self.state.auto.last_fair_up  = fair_up
        self.state.auto.last_fair_dn  = fair_dn

        # ── 2. Check exits FIRST (one action per tick) ───────────────────
        exit_gates = ExitGates(
            tp_per_share=STRAT_TP_PER_SHARE,
            sl_per_share=STRAT_SL_PER_SHARE,
            deep_itm_threshold=STRAT_DEEP_ITM_THRESHOLD,
            t_timeout_exit=STRAT_T_TIMEOUT_EXIT,
        )
        for holding, top_bid in self._iter_holdings_with_bids():
            decision = should_exit(
                entry_price=holding.entry_price,
                top_bid=top_bid,
                T=T,
                gates=exit_gates,
            )
            if decision is not None:
                await self._place_sell(
                    holding.direction, holding.token,
                    decision.sell_price, holding.shares,
                    "FOK", decision.reason,
                )
                return

        # ── 3. Risk gates ────────────────────────────────────────────────
        if self._daily_pnl.killed():
            self._auto_stop(f"Daily kill -${self._daily_pnl.kill_threshold:.0f} hit")
            return
        if self._breaker.paused():
            return

        # ── 4. Spread / liquidity sanity ─────────────────────────────────
        if not self._book_sane():
            return

        # ── 5. Compute edges; pick best side ─────────────────────────────
        up_ask, up_depth = self._top_ask_with_depth("UP")
        dn_ask, dn_depth = self._top_ask_with_depth("DOWN")
        entry_gates = EntryGates(
            min_edge=STRAT_MIN_EDGE,
            max_entry_price=STRAT_MAX_ENTRY_PRICE,
            min_book_depth=STRAT_MIN_BOOK_DEPTH,
            t_entry_min=STRAT_T_ENTRY_MIN,
            t_entry_max=STRAT_T_ENTRY_MAX,
        )

        candidates: list[tuple[str, float, float, str]] = []
        if should_enter(
            fair=fair_up, ask=up_ask, depth_usd=up_depth, T=T,
            has_this_side=self.state.auto.holding_up is not None,
            has_other_side=self.state.auto.holding_down is not None,
            gates=entry_gates,
        ):
            candidates.append(("UP", fair_up - up_ask, up_ask, m.up_token))

        if should_enter(
            fair=fair_dn, ask=dn_ask, depth_usd=dn_depth, T=T,
            has_this_side=self.state.auto.holding_down is not None,
            has_other_side=self.state.auto.holding_up is not None,
            gates=entry_gates,
        ):
            candidates.append(("DOWN", fair_dn - dn_ask, dn_ask, m.down_token))

        if not candidates:
            return

        # ── 6. Pick highest-edge side and enter ─────────────────────────
        side, edge, ask, token_id = max(candidates, key=lambda c: c[1])
        label = f"FV+{edge*100:.1f}c"
        await self._place_buy(
            side, token_id, ask, STRAT_AUTO_SIZE, "FOK", label,
        )
```

- [ ] **Step 3: Hook P&L accounting into `_place_sell`**

Locate the existing `_place_sell` method. After the line that confirms a successful sell (currently `if ok:` block, after setting `holding_up`/`holding_down` to `None`), add the P&L accounting. The block to find:

```python
            if ok:
                if direction == "UP":
                    self.state.auto.holding_up = None
                else:
                    self.state.auto.holding_down = None
                if not self.state.auto.holding_up and not self.state.auto.holding_down:
                    self.state.auto.buy_count = 0
                self._broadcast_auto_state()
```

Modify it to:

```python
            if ok:
                # P&L accounting for kill-switch and circuit breaker.
                pnl_usd = (token_price - entry) * size
                self._daily_pnl.add(pnl_usd)
                self._breaker.on_close(pnl_usd)
                self.state.auto.realized_pnl_today = self._daily_pnl.realized
                self.state.auto.daily_killed       = self._daily_pnl.killed()

                if direction == "UP":
                    self.state.auto.holding_up = None
                else:
                    self.state.auto.holding_down = None
                if not self.state.auto.holding_up and not self.state.auto.holding_down:
                    self.state.auto.buy_count = 0
                self._broadcast_auto_state()
```

`token_price`, `entry`, and `size` are already in scope from the `_place_sell` method body.

- [ ] **Step 4: Verify the engine still imports and constructs**

Run: `python -c "from engine import BotEngine; e = BotEngine(); print('OK')"`
Expected: `OK`

- [ ] **Step 5: Run the full test suite**

Run: `pytest -v`
Expected: All tests PASS. (Existing tests don't exercise `_check_main_signal` directly, so this confirms we haven't broken plumbing.)

- [ ] **Step 6: Commit**

```bash
git add strategy.py
git commit -m "Replace _check_main_signal with fair-value scalper; wire P&L hook"
```

---

## Task 12: Add paper-mode short-circuit in `_submit_order`

**Files:**
- Modify: [strategy.py](strategy.py)

- [ ] **Step 1: Add paper-mode short-circuit at the top of `_submit_order`**

Locate the `_submit_order` method. At the very top of the method body (before the `for attempt in range(2):` loop), insert:

```python
        # Paper mode: simulate a successful fill at the requested price.
        from config import STRAT_PAPER_MODE
        if STRAT_PAPER_MODE:
            side_label = "BUY" if side == _BUY else "SELL"
            sz_log = f"${size:.2f}" if side == _BUY else f"{size:.6f} sh"
            self.log("auto", f"📝 PAPER {side_label} {direction} size={sz_log} price={price}")
            self.log_trade(
                f"📝 PAPER {side_label} {direction}  size={sz_log}  price={price}"
            )
            return True, None
```

- [ ] **Step 2: Smoke-test paper mode**

Run:

```bash
python -c "
import os
os.environ['STRAT_PAPER_MODE'] = '1'
from engine import BotEngine
e = BotEngine()
ok, err = e._submit_order('0xtoken', 'UP', 'FOK', 0.55, 1.50, '__buy__')
print('paper result:', ok, err)
"
```

Expected: `paper result: True None` (the actual `_BUY` constant is `'BUY'` from py_clob_client, but our short-circuit doesn't care about the side value beyond logging).

If `py_clob_client` isn't installed, the imports for `_BUY` will be None — the test fails before reaching `_submit_order`. In that case run:

```bash
python -c "
import os
os.environ['STRAT_PAPER_MODE'] = '1'
import config
config._BUY, config._SELL = 'BUY', 'SELL'
config.CLOB_OK = True
from engine import BotEngine
e = BotEngine()
ok, err = e._submit_order('0xtoken', 'UP', 'FOK', 0.55, 1.50, 'BUY')
print('paper result:', ok, err)
"
```

Expected: `paper result: True None`

- [ ] **Step 3: Run full test suite**

Run: `pytest -v`
Expected: All tests PASS.

- [ ] **Step 4: Commit**

```bash
git add strategy.py
git commit -m "Add STRAT_PAPER_MODE short-circuit in _submit_order"
```

---

## Task 13: Remove unused legacy strategy constants from `config.py`

**Files:**
- Modify: [config.py](config.py)

The new strategy doesn't read `STRAT_DELTA_THRESHOLD`, `STRAT_MOMENTUM_THRESHOLD`, `STRAT_MOMENTUM_WINDOW`, `STRAT_PRICE_CAP`, `STRAT_PROFIT_TARGET`, `STRAT_LAST_WINDOW_SECS`, or `STRAT_LAST_WINDOW_PRICE`. Keep `AUTO_SIZE_DEFAULT` (used by `AutoState.size` default and the manual UI) but remove the rest.

- [ ] **Step 1: Verify no remaining references to the legacy constants**

Run: `grep -nE "STRAT_(DELTA_THRESHOLD|MOMENTUM_THRESHOLD|MOMENTUM_WINDOW|PRICE_CAP|PROFIT_TARGET|LAST_WINDOW_SECS|LAST_WINDOW_PRICE)" *.py tests/*.py`
Expected: Either no output or only matches in `config.py`. If anything else matches, stop and reconcile before continuing.

- [ ] **Step 2: Remove the legacy constants from `config.py`**

In `config.py`, delete these 7 lines from the strategy parameters block:

```python
STRAT_DELTA_THRESHOLD    = float(os.getenv("STRAT_DELTA_THRESHOLD",    "100"))
STRAT_MOMENTUM_THRESHOLD = float(os.getenv("STRAT_MOMENTUM_THRESHOLD", "1.5"))
STRAT_MOMENTUM_WINDOW    = float(os.getenv("STRAT_MOMENTUM_WINDOW",    "2"))
STRAT_PRICE_CAP          = float(os.getenv("STRAT_PRICE_CAP",          "0.85"))
STRAT_PROFIT_TARGET      = float(os.getenv("STRAT_PROFIT_TARGET",      "0.05"))
STRAT_LAST_WINDOW_SECS   = float(os.getenv("STRAT_LAST_WINDOW_SECS",   "10"))
STRAT_LAST_WINDOW_PRICE  = float(os.getenv("STRAT_LAST_WINDOW_PRICE",  "0.93"))
```

- [ ] **Step 3: Check for any remaining import of `STRAT_MOMENTUM_WINDOW` in `engine.py`**

Run: `grep -n STRAT_MOMENTUM_WINDOW engine.py`

If any line matches, edit `engine.py` to remove the import and any usage. The current `engine.py` imports `STRAT_MOMENTUM_WINDOW` at line 32 — remove it. Search for usage and remove anything that references it (likely in `_on_pyth_tick` for the `change_2s` calculation; the calculation can stay, just hard-code the 2-sec window):

If a hard-coded 2.0 is needed, replace `STRAT_MOMENTUM_WINDOW` references with the literal `2.0`.

- [ ] **Step 4: Run full test suite**

Run: `pytest -v`
Expected: All tests PASS.

- [ ] **Step 5: Verify the engine still constructs and starts (do not actually start workers — just import)**

Run: `python -c "from engine import BotEngine; e = BotEngine(); print('OK', type(e._daily_pnl).__name__)"`
Expected: `OK DailyPnL`

- [ ] **Step 6: Commit**

```bash
git add config.py engine.py
git commit -m "Remove legacy Strategy v1 constants now superseded by v2"
```

---

## Task 14: Manual integration smoke test (paper mode, optional but recommended)

**Files:** none (runtime test)

- [ ] **Step 1: Start the server in paper mode**

```bash
$env:STRAT_PAPER_MODE = "1"
python server.py
```

Expected: Server starts on `127.0.0.1:8000`. Logs show Pyth + Polymarket connections coming up. After ~30s, log lines should include the new auto state telemetry (`sigma_per_sec`, `last_fair_up`, `last_fair_dn`).

- [ ] **Step 2: Enable auto-trade via REST**

In another terminal:

```bash
curl -X POST http://127.0.0.1:8000/api/auto/toggle
curl http://127.0.0.1:8000/api/state
```

Expected: `auto.enabled` flips to `true`. Within a few minutes you should see `📝 PAPER BUY UP|DOWN ...` lines in the server log corresponding to entry decisions, and `📝 PAPER SELL ...` lines for exits.

- [ ] **Step 3: Verify P&L accounting**

After at least one paper round-trip (buy + sell), check `/api/state` and confirm `auto.realized_pnl_today` is non-zero.

- [ ] **Step 4: Disable and shut down**

```bash
curl -X POST http://127.0.0.1:8000/api/auto/toggle
# Then Ctrl+C the server.
```

- [ ] **Step 5: No commit needed for this task** — it's a runtime check, not a code change.

---

## Task 15: Update memory and document strategy version

**Files:**
- Create or update: `C:\Users\Administrator\.claude\projects\e--Work-btc-5m\memory\project_strategy_v2.md`
- Modify: `C:\Users\Administrator\.claude\projects\e--Work-btc-5m\memory\MEMORY.md`

- [ ] **Step 1: Write the new memory entry**

Create `C:\Users\Administrator\.claude\projects\e--Work-btc-5m\memory\project_strategy_v2.md`:

```markdown
---
name: Strategy v2 (fair-value latency scalper)
description: Replaced Δ/momentum/last-window with Black-Scholes-style fair value + rolling σ scalper
type: project
---

Strategy v2 ships ~2026-05-03. Replaces strategy.py's Δ/momentum/last-window rules with a fair-value latency scalper.

**Why:** $50 capital, $50-100/day realistic target (initial user goal of $150 was acknowledged as optimistic ceiling). The bot is ~1s ahead of Polymarket orderbook reactions on Pyth ticks; v2 monetizes that lag with continuous fair-value pricing.

**How to apply:**
- Pricing math lives in strategy_pricing.py (compute_fair, compute_sigma, binary_norm_cdf — all pure).
- Risk state lives in strategy_risk.py (DailyPnL, CircuitBreaker — injectable time/date functions for tests).
- Decision rules live in strategy_signals.py (should_enter, should_exit — pure, takes plain values).
- strategy.py is now a small orchestrator over those three modules + existing _place_buy/_place_sell plumbing.
- All v2 thresholds are STRAT_* env-overridable in config.py (see strategy.md §8).
- STRAT_PAPER_MODE=1 short-circuits _submit_order with synthetic fills for dry-run validation.

**Calibration:** Day 1 paper, Day 2 live $1.50, then tune one knob/day per the calibration plan in strategy.md §8.3.

**Spec:** strategy.md at repo root. Plan: docs/superpowers/plans/2026-05-03-fair-value-latency-scalper.md.
```

- [ ] **Step 2: Add the pointer to MEMORY.md**

Append this line to `C:\Users\Administrator\.claude\projects\e--Work-btc-5m\memory\MEMORY.md`:

```markdown
- [Strategy v2 (fair-value latency scalper)](project_strategy_v2.md) — replaced Δ/momentum with fair-value model on 2026-05-03; targets $50-100/day on $50 capital
```

- [ ] **Step 3: Done**

No commit (memory files are outside the repo).

---

## Self-Review (run before handoff)

**Spec coverage:**
- §2 risk envelope → Task 1 (constants), Task 9 (engine wiring), Task 11 (orchestrator)
- §3 fair-value model → Tasks 2, 3, 4
- §4 entry rule → Task 7 + Task 11 step 2
- §5 exit rule → Task 8 + Task 11 step 2
- §6 risk limiters → Tasks 5, 6, 9, 11
- §7 implementation plan → entire plan
- §8 parameters → Task 1
- §9 testing → covered per-task TDD; Task 14 covers paper-mode integration
- §10 future work → noted, not implemented (out of v1)

**Placeholder scan:** No TBDs, TODOs, or "implement later". Each step has the actual code. ✓

**Type consistency:**
- `EntryGates` defined Task 7, used Task 11 — matches.
- `ExitGates` / `ExitDecision` defined Task 8, used Task 11 — matches.
- `compute_sigma` signature: `lookback_secs`, `now`, `fallback`, `floor`, `ceil` — defined Task 4, called Task 11 with same kwargs.
- `DailyPnL.kill_threshold` attribute used in Task 11 step 2 (`f"-${self._daily_pnl.kill_threshold:.0f}"`) — matches Task 5 implementation.
- `_BUY` / `_SELL` imports preserved from existing `strategy.py` — already present.

All consistent.

---

## Plan complete

Two execution options:

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks. Best for catching regressions early on a multi-file rewrite.

**2. Inline Execution** — Execute tasks in this session with checkpoints. Faster, but you see less between-task review.

Which approach?
