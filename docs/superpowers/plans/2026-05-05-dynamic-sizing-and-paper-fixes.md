# Dynamic Sizing + Paper-Mode Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace fixed-$1.50 entries with a 4-tier edge-based sizing function, add book-walking paper-mode fill simulation with weighted-average fill price + 1 % latency rejects, log resolution exits to the daily file, clean up dead Strategy v1 env vars, and tune two defaults.

**Architecture:** Pure-function module pattern (mirrors `strategy_pricing.py` / `strategy_signals.py`). New `strategy_sizing.py` exposes `compute_size()`. `_submit_order` widens to `(ok, err, fill_price)` and the paper path walks the live book. No semantic change to live trading beyond the sizing function and tuned defaults.

**Tech Stack:** Python 3.13, pytest (with `pytest-asyncio`), FastAPI/asyncio engine, py_clob_client, Vite/React frontend (no FE changes in this plan).

**Spec:** [docs/superpowers/specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md](../specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md)

---

## Task 1: Add new config vars + bump 2 defaults

**Files:**
- Modify: `config.py:17-29` (Strategy v2 block)

- [ ] **Step 1: Add sizing tier vars and paper reject prob**

Open [config.py](config.py). After the existing `STRAT_DAILY_KILL_USD` line (around line 27), add:

```python
# ── Strategy v2 — dynamic sizing tiers ────────────────────────────────
# `STRAT_AUTO_SIZE_BASE` is the tier-1 (smallest) entry size. It also
# acts as the back-compat fallback for the old `STRAT_AUTO_SIZE` env var.
STRAT_AUTO_SIZE_BASE = float(os.getenv("STRAT_AUTO_SIZE_BASE",
                              os.getenv("STRAT_AUTO_SIZE", "1.50")))
STRAT_SIZE_T2_EDGE   = float(os.getenv("STRAT_SIZE_T2_EDGE",   "0.06"))
STRAT_SIZE_T2_USD    = float(os.getenv("STRAT_SIZE_T2_USD",    "3.00"))
STRAT_SIZE_T3_EDGE   = float(os.getenv("STRAT_SIZE_T3_EDGE",   "0.09"))
STRAT_SIZE_T3_USD    = float(os.getenv("STRAT_SIZE_T3_USD",    "5.00"))
STRAT_SIZE_T4_EDGE   = float(os.getenv("STRAT_SIZE_T4_EDGE",   "0.13"))
STRAT_SIZE_T4_USD    = float(os.getenv("STRAT_SIZE_T4_USD",    "8.00"))
STRAT_SIZE_FAIR_MAX  = float(os.getenv("STRAT_SIZE_FAIR_MAX",  "0.92"))

# Paper-mode realism — random FOK reject probability (latency simulation).
STRAT_PAPER_REJECT_PROB = float(os.getenv("STRAT_PAPER_REJECT_PROB", "0.01"))
```

Find the line `STRAT_AUTO_SIZE = float(os.getenv("STRAT_AUTO_SIZE", "1.50"))` and **delete** it (the back-compat is now folded into `STRAT_AUTO_SIZE_BASE`).

- [ ] **Step 2: Bump `STRAT_T_ENTRY_MAX` and `STRAT_SIGMA_CEIL` defaults**

In `config.py`, change:

```python
STRAT_T_ENTRY_MAX        = float(os.getenv("STRAT_T_ENTRY_MAX",        "280"))
```

to

```python
STRAT_T_ENTRY_MAX        = float(os.getenv("STRAT_T_ENTRY_MAX",        "240"))
```

and change:

```python
STRAT_SIGMA_CEIL         = float(os.getenv("STRAT_SIGMA_CEIL",         "20.0"))
```

to

```python
STRAT_SIGMA_CEIL         = float(os.getenv("STRAT_SIGMA_CEIL",         "40.0"))
```

- [ ] **Step 3: Verify config imports cleanly**

```bash
python -c "import config; print(config.STRAT_AUTO_SIZE_BASE, config.STRAT_SIZE_T4_USD, config.STRAT_T_ENTRY_MAX, config.STRAT_SIGMA_CEIL)"
```

Expected output: `1.5 8.0 240.0 40.0`

- [ ] **Step 4: Commit**

```bash
git add config.py
git commit -m "Add Strategy v2 sizing-tier config vars and bump defaults"
```

---

## Task 2: Create `strategy_sizing.py` with `SizeTiers` dataclass

**Files:**
- Create: `strategy_sizing.py`
- Test: `tests/test_strategy_sizing.py`

- [ ] **Step 1: Write failing test for `SizeTiers` construction**

Create `tests/test_strategy_sizing.py`:

```python
"""Tests for strategy_sizing.compute_size and SizeTiers."""
from __future__ import annotations

import pytest

from strategy_sizing import SizeTiers, compute_size


def make_tiers() -> SizeTiers:
    """Default tiers matching config.py defaults."""
    return SizeTiers(
        base=1.50,
        t2_edge=0.06, t2_usd=3.00,
        t3_edge=0.09, t3_usd=5.00,
        t4_edge=0.13, t4_usd=8.00,
        fair_max=0.92,
    )


def test_size_tiers_construction():
    t = make_tiers()
    assert t.base == 1.50
    assert t.t4_usd == 8.00
    assert t.fair_max == 0.92
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_strategy_sizing.py -v
```

Expected: FAIL with `ModuleNotFoundError: No module named 'strategy_sizing'`.

- [ ] **Step 3: Create the module with `SizeTiers` only**

Create `strategy_sizing.py`:

```python
"""Strategy v2 sizing — pure functions, no project imports, no I/O."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class SizeTiers:
    """Edge-based sizing tiers in USD.

    `base` applies for edge in [STRAT_MIN_EDGE, t2_edge).
    `t2_usd` for edge in [t2_edge, t3_edge), and so on.
    `fair_max` is a fair-value override: if fair >= fair_max, jump
    straight to t4_usd regardless of edge magnitude.
    """
    base:     float
    t2_edge:  float
    t2_usd:   float
    t3_edge:  float
    t3_usd:   float
    t4_edge:  float
    t4_usd:   float
    fair_max: float


def compute_size(*, edge: float, fair: float, tiers: SizeTiers) -> float:
    """Map (edge, fair) -> USD size via discrete tiers. Pure function."""
    raise NotImplementedError
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pytest tests/test_strategy_sizing.py::test_size_tiers_construction -v
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_sizing.py tests/test_strategy_sizing.py
git commit -m "Add SizeTiers dataclass scaffolding for Strategy v2 sizing"
```

---

## Task 3: Implement `compute_size` tier mapping

**Files:**
- Modify: `strategy_sizing.py`
- Modify: `tests/test_strategy_sizing.py`

- [ ] **Step 1: Append failing tier-mapping tests**

Add to `tests/test_strategy_sizing.py` (after `test_size_tiers_construction`):

```python
@pytest.mark.parametrize("edge, expected", [
    (0.04,  1.50),   # min edge -> base
    (0.05,  1.50),   # mid base
    (0.0599, 1.50),  # just below t2 boundary
    (0.06,  3.00),   # t2 lower boundary
    (0.08,  3.00),   # mid t2
    (0.0899, 3.00),  # just below t3
    (0.09,  5.00),   # t3 lower boundary
    (0.12,  5.00),   # mid t3
    (0.1299, 5.00),  # just below t4
    (0.13,  8.00),   # t4 lower boundary
    (0.20,  8.00),   # well into t4
])
def test_compute_size_tier_boundaries(edge, expected):
    """Tier boundaries: half-open intervals [lo, hi)."""
    assert compute_size(edge=edge, fair=0.5, tiers=make_tiers()) == expected


def test_compute_size_fair_max_override_jumps_to_t4():
    """fair >= fair_max forces t4 even when edge is below all tier breakpoints."""
    t = make_tiers()
    # Edge of 0.01 alone would map to `base`; fair of 0.95 forces t4.
    assert compute_size(edge=0.01, fair=0.95, tiers=t) == t.t4_usd


def test_compute_size_fair_max_boundary_inclusive():
    """fair == fair_max triggers the override (>= comparison)."""
    t = make_tiers()
    assert compute_size(edge=0.04, fair=0.92, tiers=t) == t.t4_usd


def test_compute_size_negative_edge_returns_base():
    """Defensive: negative edge maps to base (entry gate already prevents this upstream)."""
    assert compute_size(edge=-0.01, fair=0.5, tiers=make_tiers()) == 1.50
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_sizing.py -v
```

Expected: 4+ tests FAIL with `NotImplementedError`.

- [ ] **Step 3: Implement `compute_size`**

Replace the body of `compute_size` in `strategy_sizing.py`:

```python
def compute_size(*, edge: float, fair: float, tiers: SizeTiers) -> float:
    """Map (edge, fair) -> USD size via discrete tiers.

    Priority: fair_max override > t4 > t3 > t2 > base.
    Half-open intervals: edge in [t2_edge, t3_edge) -> t2_usd, etc.
    """
    if fair >= tiers.fair_max:    return tiers.t4_usd
    if edge >= tiers.t4_edge:     return tiers.t4_usd
    if edge >= tiers.t3_edge:     return tiers.t3_usd
    if edge >= tiers.t2_edge:     return tiers.t2_usd
    return tiers.base
```

- [ ] **Step 4: Run all sizing tests to verify pass**

```bash
pytest tests/test_strategy_sizing.py -v
```

Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_sizing.py tests/test_strategy_sizing.py
git commit -m "Implement compute_size tier mapping with fair_max override"
```

---

## Task 4: Wire `compute_size` into `_check_main_signal`

**Files:**
- Modify: `strategy.py:11-35` (imports), `strategy.py:213-217` (entry point)

- [ ] **Step 1: Add config imports**

Open [strategy.py](strategy.py). In the `from config import (...)` block (around line 11), add:

```python
    STRAT_AUTO_SIZE_BASE,
    STRAT_SIZE_T2_EDGE, STRAT_SIZE_T2_USD,
    STRAT_SIZE_T3_EDGE, STRAT_SIZE_T3_USD,
    STRAT_SIZE_T4_EDGE, STRAT_SIZE_T4_USD,
    STRAT_SIZE_FAIR_MAX,
    STRAT_PAPER_REJECT_PROB,
```

and **remove** `STRAT_AUTO_SIZE,` from the same import block (it no longer exists in config.py).

- [ ] **Step 2: Add sizing module import + module-level `SIZE_TIERS`**

After the existing `from strategy_signals import (...)` block (around line 41), add:

```python
from strategy_sizing import SizeTiers, compute_size

SIZE_TIERS = SizeTiers(
    base=STRAT_AUTO_SIZE_BASE,
    t2_edge=STRAT_SIZE_T2_EDGE, t2_usd=STRAT_SIZE_T2_USD,
    t3_edge=STRAT_SIZE_T3_EDGE, t3_usd=STRAT_SIZE_T3_USD,
    t4_edge=STRAT_SIZE_T4_EDGE, t4_usd=STRAT_SIZE_T4_USD,
    fair_max=STRAT_SIZE_FAIR_MAX,
)
```

- [ ] **Step 3: Wire `compute_size` into the candidate-selection block**

In `_check_main_signal` (around line 213), find:

```python
        # ── 6. Pick highest-edge side and enter ─────────────────────────
        side, edge, ask, token_id = max(candidates, key=lambda c: c[1])
        label = f"FV+{edge*100:.1f}c"
        await self._place_buy(
            side, token_id, ask, STRAT_AUTO_SIZE, "FOK", label,
        )
```

Replace with:

```python
        # ── 6. Pick highest-edge side, size by confidence, and enter ─────
        side, edge, ask, token_id = max(candidates, key=lambda c: c[1])
        fair = fair_up if side == "UP" else fair_dn
        size = compute_size(edge=edge, fair=fair, tiers=SIZE_TIERS)
        label = f"FV+{edge*100:.1f}c x ${size:.2f}"
        await self._place_buy(
            side, token_id, ask, size, "FOK", label,
        )
```

- [ ] **Step 4: Update `engine.py` balance-gate to use new constant**

Open [engine.py](engine.py). Find lines 172, 178 (the `_preflight_ok` balance gate). Currently:

```python
        from config import STRAT_AUTO_SIZE, STRAT_PAPER_MODE
        ...
        if not STRAT_PAPER_MODE and self.state.balance < STRAT_AUTO_SIZE:
```

Replace with:

```python
        from config import STRAT_AUTO_SIZE_BASE, STRAT_PAPER_MODE
        ...
        if not STRAT_PAPER_MODE and self.state.balance < STRAT_AUTO_SIZE_BASE:
```

- [ ] **Step 5: Update test_engine_helpers.py to use new constant**

Open [tests/test_engine_helpers.py](tests/test_engine_helpers.py). Find:

```python
    from config import STRAT_AUTO_SIZE
    ...
    eng.state.balance = STRAT_AUTO_SIZE - 0.01
```

Replace with:

```python
    from config import STRAT_AUTO_SIZE_BASE
    ...
    eng.state.balance = STRAT_AUTO_SIZE_BASE - 0.01
```

- [ ] **Step 6: Run full test suite to verify nothing broke**

```bash
pytest -x
```

Expected: all PASS.

- [ ] **Step 7: Commit**

```bash
git add strategy.py engine.py tests/test_engine_helpers.py
git commit -m "Wire compute_size into _check_main_signal; rename STRAT_AUTO_SIZE -> STRAT_AUTO_SIZE_BASE"
```

---

## Task 5: Create `_simulate_paper_fill` helper — happy paths

**Files:**
- Modify: `strategy.py` (add `_simulate_paper_fill` method)
- Test: `tests/test_paper_fill.py`

- [ ] **Step 1: Write failing tests for `_simulate_paper_fill` happy paths**

Create `tests/test_paper_fill.py`:

```python
"""Tests for paper-mode book-walk fill simulator (strategy._simulate_paper_fill)."""
from __future__ import annotations

import pytest

import config
from engine import BotEngine
from py_clob_client.order_builder.constants import BUY, SELL


@pytest.fixture
def eng(monkeypatch):
    """Clean BotEngine with paper-mode enabled and deterministic RNG."""
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    e = BotEngine()
    # Deterministic RNG for the latency-reject probability gate.
    e._paper_rng = staticmethod(lambda: 0.5)   # type: ignore[method-assign]
    return e


def test_paper_fill_buy_single_level(eng):
    """BUY against a single-level ask book fills at exactly that level."""
    eng.state.up_asks = {0.45: 100.0}                 # 100 shares @ $0.45
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, token_id="UP_TOKEN", direction="UP",
        requested_usd=4.50, requested_shares=None,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.45)


def test_paper_fill_buy_walks_book(eng):
    """BUY consumes top level then walks to next-best ask."""
    eng.state.up_asks = {0.45: 5.0, 0.46: 100.0}      # top is small
    # Buy $5 USD: top level = 5 shares * $0.45 = $2.25; remaining $2.75 at $0.46.
    # Total shares: 5 + 2.75/0.46 ≈ 5 + 5.978 = 10.978
    # Avg price: 5 / 10.978 ≈ 0.4554
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, token_id="UP_TOKEN", direction="UP",
        requested_usd=5.00, requested_shares=None,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.4554, abs=0.001)


def test_paper_fill_sell_single_level(eng):
    """SELL against a single-level bid book fills at exactly that level."""
    eng.state.up_bids = {0.55: 100.0}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, token_id="UP_TOKEN", direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.55)


def test_paper_fill_sell_walks_book(eng):
    """SELL consumes top bid then walks to next-best bid."""
    eng.state.up_bids = {0.55: 3.0, 0.54: 100.0}      # top has only 3 shares
    # Sell 10 shares: 3 @ $0.55 + 7 @ $0.54
    # Avg = (3*0.55 + 7*0.54) / 10 = (1.65 + 3.78) / 10 = 0.543
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, token_id="UP_TOKEN", direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.543)
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_paper_fill.py -v
```

Expected: FAIL with `AttributeError: 'BotEngine' object has no attribute '_simulate_paper_fill'`.

- [ ] **Step 3: Implement `_simulate_paper_fill` in `strategy.py`**

Add to `StrategyMixin` class (place after the existing `_emit_trade` method, around line 70):

```python
    # ── Paper-mode book-walking fill simulator ───────────────────────────────
    def _simulate_paper_fill(
        self, *, side: str, token_id: str, direction: str,
        requested_usd: Optional[float], requested_shares: Optional[float],
    ) -> tuple[bool, Optional[str], float]:
        """Walk the visible book to estimate a realistic FOK fill.

        Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure.

        BUY: walks ask book ascending; consume until consumed_usd >= requested_usd.
        SELL: walks bid book descending; consume until consumed_shares >= requested_shares.

        Failure modes (all return ok=False):
          - "no_liq"           — book is empty
          - "insufficient_liq" — cumulative liquidity at any price < requested
        """
        if side == _BUY:
            book = self.state.up_asks if direction == "UP" else self.state.down_asks
            levels = sorted(book.items(), key=lambda kv: kv[0])             # asks ascending
            if not levels:
                return False, "no_liq", 0.0
            assert requested_usd is not None, "BUY requires requested_usd"
            target_usd = float(requested_usd)
            consumed_usd, consumed_shares = 0.0, 0.0
            for price, shares_at_level in levels:
                level_usd = price * shares_at_level
                remaining_usd = target_usd - consumed_usd
                if remaining_usd <= level_usd:
                    take_shares = remaining_usd / price
                    consumed_shares += take_shares
                    consumed_usd += take_shares * price
                    break
                consumed_usd += level_usd
                consumed_shares += shares_at_level
            else:
                return False, "insufficient_liq", 0.0
            avg_price = consumed_usd / consumed_shares if consumed_shares > 0 else 0.0
            return True, None, avg_price

        # SELL
        book = self.state.up_bids if direction == "UP" else self.state.down_bids
        levels = sorted(book.items(), key=lambda kv: kv[0], reverse=True)   # bids descending
        if not levels:
            return False, "no_liq", 0.0
        assert requested_shares is not None, "SELL requires requested_shares"
        target_shares = float(requested_shares)
        consumed_usd, consumed_shares = 0.0, 0.0
        for price, shares_at_level in levels:
            remaining_shares = target_shares - consumed_shares
            if remaining_shares <= shares_at_level:
                consumed_shares += remaining_shares
                consumed_usd += remaining_shares * price
                break
            consumed_shares += shares_at_level
            consumed_usd += shares_at_level * price
        else:
            return False, "insufficient_liq", 0.0
        avg_price = consumed_usd / consumed_shares if consumed_shares > 0 else 0.0
        return True, None, avg_price
```

- [ ] **Step 4: Run tests to verify they pass**

```bash
pytest tests/test_paper_fill.py -v
```

Expected: all 4 PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_paper_fill.py
git commit -m "Add paper-mode book-walking fill simulator (happy paths)"
```

---

## Task 6: Add `_simulate_paper_fill` failure-path tests

**Files:**
- Modify: `tests/test_paper_fill.py`

- [ ] **Step 1: Append failure-path tests**

Append to `tests/test_paper_fill.py`:

```python
def test_paper_fill_buy_empty_book_returns_no_liq(eng):
    eng.state.up_asks = {}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, token_id="UP_TOKEN", direction="UP",
        requested_usd=1.50, requested_shares=None,
    )
    assert ok is False
    assert err == "no_liq"
    assert avg_price == 0.0


def test_paper_fill_buy_insufficient_liq(eng):
    """Total ask liquidity < requested USD -> insufficient_liq."""
    eng.state.up_asks = {0.45: 1.0}                    # only $0.45 of liquidity
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, token_id="UP_TOKEN", direction="UP",
        requested_usd=10.00, requested_shares=None,
    )
    assert ok is False
    assert err == "insufficient_liq"
    assert avg_price == 0.0


def test_paper_fill_sell_empty_book(eng):
    eng.state.up_bids = {}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, token_id="UP_TOKEN", direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is False
    assert err == "no_liq"
    assert avg_price == 0.0


def test_paper_fill_sell_insufficient_liq(eng):
    eng.state.up_bids = {0.55: 5.0}                    # only 5 shares of bid
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, token_id="UP_TOKEN", direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is False
    assert err == "insufficient_liq"
    assert avg_price == 0.0


def test_paper_fill_buy_down_uses_down_asks(eng):
    """Direction='DOWN' walks down_asks, not up_asks."""
    eng.state.up_asks   = {0.45: 100.0}
    eng.state.down_asks = {0.55: 100.0}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, token_id="DOWN_TOKEN", direction="DOWN",
        requested_usd=4.50, requested_shares=None,
    )
    assert ok is True
    assert avg_price == pytest.approx(0.55)
```

- [ ] **Step 2: Run tests to verify all pass**

```bash
pytest tests/test_paper_fill.py -v
```

Expected: all 9 PASS (4 happy + 5 failure).

- [ ] **Step 3: Commit**

```bash
git add tests/test_paper_fill.py
git commit -m "Cover paper-fill failure paths (empty book, insufficient liq, direction routing)"
```

---

## Task 7: Widen `_submit_order` return type to include `fill_price`

**Files:**
- Modify: `strategy.py` (`_submit_order` body, signature, and call sites in `_place_buy`/`_place_sell`)

- [ ] **Step 1: Add `_paper_rng` injection point + `random` import**

In `strategy.py`, near the top imports (after `import time`), add:

```python
import random
```

In the `StrategyMixin` class body (top of class, before `_emit_trade`), add:

```python
    # Injection point for tests: monkeypatch to a deterministic value.
    _paper_rng = staticmethod(random.random)
```

- [ ] **Step 2: Replace `_submit_order` body**

Find the existing `_submit_order` method (around line 391). Replace the entire method body (paper-mode block + live-mode block) with:

```python
    # ── Order submission (sync, runs in thread) — returns (ok, err_msg, fill_price) ──
    def _submit_order(
        self, token_id: str, direction: str, order_type: str,
        price: Optional[float], size: float, side: str,
    ) -> tuple[bool, Optional[str], float]:
        from config import STRAT_PAPER_MODE

        # ── Paper mode: book-walk simulation with optional latency reject ──
        if STRAT_PAPER_MODE:
            side_label = "BUY" if side == _BUY else "SELL"
            sz_log = f"${size:.2f}" if side == _BUY else f"{size:.6f} sh"

            if self._paper_rng() < STRAT_PAPER_REJECT_PROB:
                self.log("auto", f"📝 PAPER {side_label} {direction} REJECTED — paper_latency_reject")
                self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  FAILED (paper_latency_reject)")
                return False, "paper_latency_reject", 0.0

            ok, err, avg_price = self._simulate_paper_fill(
                side=side, token_id=token_id, direction=direction,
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

        # ── Live mode (unchanged behavior, widened return) ─────────────────
        side_label = "BUY" if side == _BUY else "SELL"
        work_size  = size
        for attempt in range(2):
            try:
                if order_type == "FOK":
                    args = MarketOrderArgs(token_id=token_id, amount=work_size, side=side)
                    signed = self._clob.create_market_order(args)
                    resp = self._clob.post_order(signed, OrderType.FOK)
                else:
                    args = OrderArgs(token_id=token_id, price=price, size=work_size, side=side)
                    signed = self._clob.create_order(args)
                    resp = self._clob.post_order(signed, OrderType.GTC)
                if resp.get("success"):
                    return True, None, 0.0
                err_msg = str(resp.get("errorMsg") or resp)
                # Existing balance-error retry: shrink size and retry once.
                raw = self._parse_raw_balance_from_clob_error(err_msg)
                if attempt == 0 and raw is not None and side == _SELL:
                    on_chain = raw / (10 ** OUTCOME_TOKEN_DECIMALS)
                    if on_chain > 0:
                        work_size = math.floor(on_chain * 0.998 * 1_000_000) / 1_000_000
                        continue
                return False, err_msg, 0.0
            except Exception as exc:
                return False, str(exc), 0.0
        return False, "retry exhausted", 0.0
```

> **Note:** the live-mode block above is a structural rewrite of the existing
> retry loop into the new return-shape. Cross-check it against your current
> [strategy.py:_submit_order](strategy.py#L391) implementation: the **only**
> intentional difference is the third tuple element (`0.0`). Preserve any
> additional retry/backoff logic that exists in the current code.

- [ ] **Step 3: Update call sites in `_place_buy`**

In `_place_buy` (around line 264), find:

```python
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
            )
            if ok:
                shares = round(actual_size / token_price, 6) if token_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                from engine import Holding
                holding = Holding(
                    direction=direction, token=token_id,
                    entry_price=token_price, shares=shares, ts=ts_now,
                )
```

Replace with:

```python
        try:
            ok, err, fill_price = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
            )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                shares = round(actual_size / effective_price, 6) if effective_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                from engine import Holding
                holding = Holding(
                    direction=direction, token=token_id,
                    entry_price=effective_price, shares=shares, ts=ts_now,
                )
```

In the same method, find the two `_emit_trade` calls (around lines 282 and 287):

```python
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="failed", error=err,
                )
```

Replace with:

```python
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=effective_price, size=actual_size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="failed", error=err,
                )
```

(The `failed` branch keeps `token_price` — there was no successful fill so `effective_price` would just be `token_price` anyway, but being explicit helps the reader.)

- [ ] **Step 4: Update call sites in `_place_sell`**

In `_place_sell` (around line 326), find:

```python
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
            )
            if ok:
                # P&L accounting for kill-switch and circuit breaker.
                pnl_usd = (token_price - entry) * size
                self._daily_pnl.add(pnl_usd)
```

Replace with:

```python
        try:
            ok, err, fill_price = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
            )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                # P&L accounting uses the actual realized fill, not the snapshot top-bid.
                pnl_usd = (effective_price - entry) * size
                self._daily_pnl.add(pnl_usd)
```

Find the two `_emit_trade` calls (around lines 344 and 349):

```python
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="failed", error=err,
                )
```

Replace with:

```python
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=effective_price, size=size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="failed", error=err,
                )
```

- [ ] **Step 5: Run full test suite**

```bash
pytest -x
```

Expected: all PASS. If any test breaks because it unpacks `ok, err = _submit_order(...)`, update it to unpack three values: `ok, err, fill_price = ...`.

- [ ] **Step 6: Commit**

```bash
git add strategy.py
git commit -m "Widen _submit_order to return (ok, err, fill_price); use simulated fill in paper P&L"
```

---

## Task 8: Add `_submit_order` paper-path tests

**Files:**
- Modify: `tests/test_paper_fill.py`

- [ ] **Step 1: Append `_submit_order` integration tests**

Append to `tests/test_paper_fill.py`:

```python
def test_submit_order_paper_buy_returns_avg_fill(eng, monkeypatch):
    """In paper mode, _submit_order returns the simulated avg fill price."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_asks = {0.45: 100.0}
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is True
    assert err is None
    assert fill == pytest.approx(0.45)


def test_submit_order_paper_latency_reject(eng, monkeypatch):
    """When _paper_rng returns < STRAT_PAPER_REJECT_PROB, return False."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.10)
    eng._paper_rng = staticmethod(lambda: 0.05)        # below threshold
    eng.state.up_asks = {0.45: 100.0}
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is False
    assert err == "paper_latency_reject"
    assert fill == 0.0


def test_submit_order_paper_no_liq_propagates(eng, monkeypatch):
    """Empty book in paper mode -> (False, 'no_liq', 0.0)."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_asks = {}
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is False
    assert err == "no_liq"
    assert fill == 0.0
```

- [ ] **Step 2: Run tests**

```bash
pytest tests/test_paper_fill.py -v
```

Expected: all 12 PASS.

- [ ] **Step 3: Commit**

```bash
git add tests/test_paper_fill.py
git commit -m "Cover _submit_order paper-mode integration paths"
```

---

## Task 9: Log resolution exits to the daily file

**Files:**
- Modify: `engine.py:340-363` (resolution exit block)

- [ ] **Step 1: Add `log_trade` call in resolution exit handler**

Open [engine.py](engine.py). Find the resolution exit block (around lines 340-363, inside `_on_market_rotation` or similar — search for `resolved`). The existing block:

```python
                outcome = "WIN" if settle_value_per_share > 0.0 else "LOSS"
                self.log(
                    "auto",
                    f"⏰ {holding.direction} resolved {outcome} "
                    f"entry={holding.entry_price:.3f} pnl={pnl_usd:+.2f}",
                )
                self._emit_trade(
                    action="sell",
                    direction=holding.direction,
                    reason="Resolution",
                    price=settle_value_per_share,
                    size=holding.shares,
                    status="confirmed",
                )
```

Insert a `log_trade` call between the `self.log(...)` and `self._emit_trade(...)`:

```python
                outcome = "WIN" if settle_value_per_share > 0.0 else "LOSS"
                self.log(
                    "auto",
                    f"⏰ {holding.direction} resolved {outcome} "
                    f"entry={holding.entry_price:.3f} pnl={pnl_usd:+.2f}",
                )
                self.log_trade(
                    f"⏰ {holding.direction} resolved {outcome}  "
                    f"entry={holding.entry_price:.3f}  "
                    f"settle={settle_value_per_share:.0f}  "
                    f"pnl={pnl_usd:+.2f}"
                )
                self._emit_trade(
                    action="sell",
                    direction=holding.direction,
                    reason="Resolution",
                    price=settle_value_per_share,
                    size=holding.shares,
                    status="confirmed",
                )
```

- [ ] **Step 2: Add a regression test using the existing rotation fixture pattern**

Open [tests/test_market_rotation.py](tests/test_market_rotation.py). Append below the existing rotation tests:

```python
@pytest.mark.asyncio
async def test_market_rotation_settled_holding_calls_log_trade(monkeypatch):
    """Window-resolution exits write a line via log_trade()."""
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_500.0       # UP wins
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    captured: list[str] = []
    monkeypatch.setattr(eng, "log_trade", lambda msg: captured.append(msg))

    await eng._on_market_rotation(_make_market())

    # Exactly one resolution line, formatted with the expected fields.
    assert len(captured) == 1
    line = captured[0]
    assert "resolved WIN" in line
    assert "entry=0.500" in line
    assert "settle=1" in line
    assert "pnl=" in line
    # Sign of pnl: +1.50 for this case
    assert "pnl=+1.50" in line


@pytest.mark.asyncio
async def test_market_rotation_settled_loser_calls_log_trade(monkeypatch):
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 59_500.0       # UP loses
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    captured: list[str] = []
    monkeypatch.setattr(eng, "log_trade", lambda msg: captured.append(msg))

    await eng._on_market_rotation(_make_market())

    assert len(captured) == 1
    assert "resolved LOSS" in captured[0]
    assert "pnl=-1.50" in captured[0]
```

The pattern follows the existing rotation tests at the top of the file
(`_make_market()`, `Holding(...)`, `await eng._on_market_rotation(...)`).
We monkeypatch `log_trade` to a list-appender so we don't write to the
real `logs/` directory in tests — a clean assertion target without
needing `tmp_path` redirection.

- [ ] **Step 3: Run rotation tests**

```bash
pytest tests/test_market_rotation.py -v
```

Expected: all PASS (including the new test).

- [ ] **Step 4: Commit**

```bash
git add engine.py tests/test_market_rotation.py
git commit -m "Log window-resolution exits to daily trade file"
```

---

## Task 10: Clean up dead Strategy v1 vars from `.env`

**Files:**
- Modify: `.env`

- [ ] **Step 1: Delete the 13 dead v1 lines**

Open `.env`. Delete these lines:

```
STRAT_DELTA_THRESHOLD=100
STRAT_MOMENTUM_THRESHOLD=1.5
STRAT_MOMENTUM_WINDOW=2
STRAT_PRICE_CAP=0.85
STRAT_PROFIT_TARGET=0.08
STRAT_LAST_WINDOW_SECS=10
STRAT_LAST_WINDOW_PRICE=0.95
STRAT_IDLE_BELOW_SECS=30
STRAT_STOP_LOSS=0.20
STRAT_MIN_ACCEL_DELTA=8
STRAT_ACCEL_MIN_PRICE=0.45
STRAT_MIN_HOLD_SECS=5
STRAT_STOP_LOSS_MIN_T=30
```

(If any of these vars are referenced anywhere else in the codebase, leave them — but a `grep` should confirm they only appeared in v1 strategy code which has been deleted.)

- [ ] **Step 2: Verify no live code references them**

```bash
grep -rn "STRAT_DELTA_THRESHOLD\|STRAT_MOMENTUM\|STRAT_PRICE_CAP\|STRAT_PROFIT_TARGET\|STRAT_LAST_WINDOW\|STRAT_IDLE_BELOW\|STRAT_STOP_LOSS\|STRAT_MIN_ACCEL\|STRAT_ACCEL_MIN\|STRAT_MIN_HOLD\|STRAT_STOP_LOSS_MIN_T" --include="*.py" .
```

Expected: no matches in `*.py` files. (Matches in `.env.example` are also expected to be absent already.)

- [ ] **Step 3: Restart the bot — sanity check**

`.env` is read at process startup. The user may want to restart manually rather than have the plan touch the running process. **Skip this step in plan execution; flag it as a manual step at handoff.**

- [ ] **Step 4: Commit**

`.env` is typically gitignored; if it is, `git add .env` will be a no-op or warning. Skip the commit step if so. Otherwise:

```bash
git add .env
git commit -m "Remove dead Strategy v1 env vars from .env"
```

If `.env` is gitignored, document the deletion in the PR description / handoff message instead.

---

## Task 11: Update `.env.example`

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Replace `STRAT_AUTO_SIZE` block with sizing tier vars**

Open `.env.example`. Find:

```
# Per-trade USDC size for auto-trades
STRAT_AUTO_SIZE=1.50
```

Replace with:

```
# ── Dynamic per-trade sizing (Strategy v2) ──────────────────────────────
# Edge tiers: as model edge (fair_value - ask) grows, size increases.
# fair_max is a fair-value override: fair >= fair_max forces tier 4.

# Tier 1 base size — used when edge is in [STRAT_MIN_EDGE, T2_EDGE).
STRAT_AUTO_SIZE_BASE=1.50

# Tier 2 — edge in [T2_EDGE, T3_EDGE)
STRAT_SIZE_T2_EDGE=0.06
STRAT_SIZE_T2_USD=3.00

# Tier 3 — edge in [T3_EDGE, T4_EDGE)
STRAT_SIZE_T3_EDGE=0.09
STRAT_SIZE_T3_USD=5.00

# Tier 4 — edge >= T4_EDGE OR fair >= STRAT_SIZE_FAIR_MAX
STRAT_SIZE_T4_EDGE=0.13
STRAT_SIZE_T4_USD=8.00
STRAT_SIZE_FAIR_MAX=0.92

# Paper-mode realism — random FOK reject probability per submit (0.01 = 1 %).
STRAT_PAPER_REJECT_PROB=0.01
```

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "Document dynamic sizing config in .env.example"
```

---

## Task 12: End-to-end smoke test

**Files:**
- (none — runtime verification only)

- [ ] **Step 1: Run full pytest suite**

```bash
pytest
```

Expected: all PASS, no warnings about deprecated config keys.

- [ ] **Step 2: Rebuild frontend (no FE changes, but confirm dist is current)**

```bash
cd web && npm run build
```

Expected: build succeeds.

- [ ] **Step 3: Restart server with paper mode**

Stop the running `python server.py` and re-launch it. Confirm in the startup log that:
- `STRAT_PAPER_MODE=1` is detected
- `STRAT_AUTO_SIZE_BASE=1.5` (or whatever the user has in `.env`, none expected after Task 10)
- `STRAT_T_ENTRY_MAX=240`, `STRAT_SIGMA_CEIL=40`

```bash
python server.py
```

- [ ] **Step 4: Watch for new behaviors in `logs/<today>.log`**

Wait 5-10 minutes. Verify:

1. **Variable sizes appear**: `📝 PAPER BUY UP  size=$3.00  avg_fill=0.4576` and similar (not all $1.50).
2. **Resolution exits log**: at the next 5-min window close while holding, a line `⏰ UP resolved WIN  entry=...  settle=1  pnl=+...` appears.
3. **Occasional latency reject**: roughly one in 100 entries shows `FAILED (paper_latency_reject)`.
4. **Trade event labels carry size**: in the UI / WS frames, `reason` field now reads `FV+5.2c x $3.00`.

- [ ] **Step 5: Final P&L sanity check**

After ~30 minutes of new-mode paper trading, compare `realized_pnl_today` to the prior 30-minute window. Expect a 20-30 % reduction in expectancy/trade due to slippage + 1 % reject; total P&L can still be positive or negative depending on market conditions. **Do not interpret a single 30-minute window as the strategy's true expectancy** — let it run for a few hours before drawing conclusions.

- [ ] **Step 6: Final commit / PR**

If there are no other unstaged changes, this completes the plan. Otherwise:

```bash
git status
git log --oneline main..HEAD
```

Confirm the commit log lists the 11 commits from tasks 1-11. Open the PR or merge the branch per the project's flow.

---

## Out of scope (deferred, separate spec)

- **Regime / time-of-day gate** (only enter in profitable hours)
- **Pyramiding** (add to a winning position) — Strategy v3
- **Tighter SL** (0.067 → 0.05) — wait for new sizing's loss distribution
- **Adverse-selection slippage** (asks retreating on informed flow) — accept ~30 % residual paper-vs-live gap

## Risks (carried from spec)

- **Concentration risk on tier-4 sizes**: $8 / $50 paper bankroll = 16 %. A streak of $8 losers could trip the $20 daily kill in 3 trades.
- **Tier breakpoints overfit current σ regime**: the 4c/6c/9c/13c boundaries were chosen against σ-clamped edges; the new `STRAT_SIGMA_CEIL=40` will shift the edge distribution. Re-tune after a paper run.
- **Paper reject rate (1 %) is a guess**, not a measurement against real Polymarket fill data.
