# Paper Strategy v4 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a paper-mode rule-based strategy that runs on the live Binance + Polymarket feeds with two entry strategies (mean-confirmed trend, sustained breakout), an 8¢ take-profit exit, a let-winners-ride / cut-losers window-end policy, and per-side one-position-at-a-time guard. No real CLOB orders.

**Architecture:** Pure-function signal module (`strategy.py`) called by a new `_worker_strategy` task on every Binance tick. Engine maintains strategy state, runs the paper-fill simulator (`_apply_paper_action`), and force-flushes held positions at market rotation. All strategy constants read from env via `config.py`.

**Tech Stack:** Python 3.13 (`dataclasses`, `asyncio.Event`, `deque`), pytest + pytest-asyncio. No new dependencies. Frontend touch is one color line in `LogPanel.tsx`.

**Reference spec:** [`docs/superpowers/specs/2026-05-24-paper-strategy-v4-design.md`](../specs/2026-05-24-paper-strategy-v4-design.md).

---

## Task 1: Add `PaperPosition` dataclass to `models.py`

**Files:**
- Modify: `models.py`
- Test: `tests/test_models.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_models.py`:

```python
from models import PaperPosition


def test_paper_position_construction():
    p = PaperPosition(
        side="up",
        entry_price=0.45,
        size_shares=11.111,
        entry_ts=1000.0,
        trigger="strat_a",
    )
    assert p.side == "up"
    assert p.entry_price == 0.45
    assert p.size_shares == 11.111
    assert p.entry_ts == 1000.0
    assert p.trigger == "strat_a"
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_models.py -v`
Expected: FAIL — `ImportError: cannot import name 'PaperPosition' from 'models'`.

- [ ] **Step 3: Add `PaperPosition` to `models.py`**

Append below the `OpenOrder` dataclass:

```python
@dataclass
class PaperPosition:
    side:        str      # "up" | "down"
    entry_price: float    # share price we "filled" at
    size_shares: float    # STRAT_SIZE_USD / entry_price
    entry_ts:    float
    trigger:     str      # "strat_a" | "strat_b"
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/test_models.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add models.py tests/test_models.py
git commit -m "feat(models): add PaperPosition dataclass for strategy v4"
```

---

## Task 2: Add strategy state fields to `EngineState`

**Files:**
- Modify: `engine.py:40-67` (the `EngineState` dataclass)
- Test: `tests/test_engine_state.py`

- [ ] **Step 1: Extend the existing test**

Edit `tests/test_engine_state.py`. After the existing assertions, append:

```python
    # Strategy v4 state
    from collections import deque
    assert isinstance(s.last_10_prices, deque)
    assert s.last_10_prices.maxlen == 10
    assert list(s.last_10_prices) == []
    assert s.paper_up is None
    assert s.paper_down is None
    assert s.btc_above_band_since == 0.0
    assert s.btc_below_band_since == 0.0
    assert s.paper_realized_pnl == 0.0
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_engine_state.py -v`
Expected: FAIL — `AttributeError: 'EngineState' object has no attribute 'last_10_prices'`.

- [ ] **Step 3: Add the fields**

In `engine.py`, modify the import line `from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd` to also import `PaperPosition`:

```python
from models import BtcMarket, OpenOrder, PaperPosition, Position, _btc_slug, _fmt_usd
```

Then in `EngineState`, after the `open_orders` field, add:

```python
    # ── Strategy v4 (paper) ─────────────────────────────────────────────────
    last_10_prices:        deque[float] = field(
        default_factory=lambda: deque(maxlen=10)
    )
    paper_up:              Optional[PaperPosition] = None
    paper_down:            Optional[PaperPosition] = None
    btc_above_band_since:  float = 0.0
    btc_below_band_since:  float = 0.0
    paper_realized_pnl:    float = 0.0
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/test_engine_state.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_state.py
git commit -m "feat(engine): add strategy v4 paper state fields"
```

---

## Task 3: Create `strategy.py` with `Action` types and `StratCfg`

**Files:**
- Create: `strategy.py`
- Test: `tests/test_strategy.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_strategy.py`:

```python
from dataclasses import FrozenInstanceError

import pytest

from strategy import BuyUp, BuyDown, SellUp, SellDown, StratCfg


def test_action_types_are_frozen_dataclasses():
    a = BuyUp(trigger="strat_a")
    assert a.trigger == "strat_a"
    with pytest.raises(FrozenInstanceError):
        a.trigger = "strat_b"  # type: ignore[misc]


def test_all_four_actions_exist():
    BuyUp(trigger="strat_a")
    BuyDown(trigger="strat_b")
    SellUp(reason="take_profit")
    SellDown(reason="flush_loser")
    SellUp(reason="resolution")


def test_stratcfg_defaults_match_spec():
    c = StratCfg()
    assert c.avg_gap == 5.0
    assert c.target_gap_a == 10.0
    assert c.target_gap_b == 50.0
    assert c.b_sustain_seconds == 10.0
    assert c.take_profit == 0.08
    assert c.max_entry_price == 0.90
    assert c.min_time_to_close == 30.0
    assert c.dead_zone == 10.0
    assert c.flush_window_s == 10.0
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_strategy.py -v`
Expected: FAIL — `ModuleNotFoundError: No module named 'strategy'`.

- [ ] **Step 3: Create `strategy.py`**

```python
"""Pure-function strategy module.

No I/O. No state mutation. No logging. Engine imports `compute_actions`
and dispatches the returned actions through its paper-fill simulator.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Union

Trigger = Literal["strat_a", "strat_b"]
ExitReason = Literal["take_profit", "flush_loser", "resolution"]


@dataclass(frozen=True)
class BuyUp:
    trigger: Trigger


@dataclass(frozen=True)
class BuyDown:
    trigger: Trigger


@dataclass(frozen=True)
class SellUp:
    reason: ExitReason


@dataclass(frozen=True)
class SellDown:
    reason: ExitReason


Action = Union[BuyUp, BuyDown, SellUp, SellDown]


@dataclass(frozen=True)
class StratCfg:
    avg_gap:           float = 5.0
    target_gap_a:      float = 10.0
    target_gap_b:      float = 50.0
    b_sustain_seconds: float = 10.0
    take_profit:       float = 0.08
    max_entry_price:   float = 0.90
    min_time_to_close: float = 30.0
    dead_zone:         float = 10.0
    flush_window_s:    float = 10.0
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): add Action types and StratCfg dataclass"
```

---

## Task 4: Add `compute_actions` skeleton + shared test fixture

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing test**

Append to `tests/test_strategy.py`:

```python
from collections import deque

from engine import EngineState
from models import BtcMarket
from strategy import compute_actions


def _state_for_window(
    *,
    btc: float,
    target: float,
    last_10: list[float] | None = None,
    up_asks: dict[float, float] | None = None,
    up_bids: dict[float, float] | None = None,
    down_asks: dict[float, float] | None = None,
    down_bids: dict[float, float] | None = None,
    paper_up=None,
    paper_down=None,
    btc_above_band_since: float = 0.0,
    btc_below_band_since: float = 0.0,
    end_ts: float = 1_000_000.0,
) -> EngineState:
    """Build an EngineState pinned for strategy tests."""
    s = EngineState()
    s.btc_price = btc
    s.target_price = target
    s.last_10_prices = deque(last_10 or [], maxlen=10)
    s.up_asks = up_asks or {}
    s.up_bids = up_bids or {}
    s.down_asks = down_asks or {}
    s.down_bids = down_bids or {}
    s.paper_up = paper_up
    s.paper_down = paper_down
    s.btc_above_band_since = btc_above_band_since
    s.btc_below_band_since = btc_below_band_since
    s.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=end_ts,
    )
    return s


def test_compute_actions_empty_state_returns_no_actions():
    s = EngineState()
    out = compute_actions(s, StratCfg(), now=0.0)
    assert out == []


def test_compute_actions_no_market_returns_no_actions():
    s = _state_for_window(btc=100_000, target=100_000)
    s.market = None
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 100)
    assert out == []
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pytest tests/test_strategy.py -v`
Expected: FAIL — `ImportError: cannot import name 'compute_actions' from 'strategy'`.

- [ ] **Step 3: Add skeleton `compute_actions`**

Append to `strategy.py`:

```python
def compute_actions(state, cfg: StratCfg, now: float) -> list[Action]:
    """Evaluate strategy rules against current state. Pure function.

    Args:
        state: EngineState — read only. Never mutated.
        cfg:   StratCfg — frozen tuning constants.
        now:   current epoch seconds. Injected for testability.

    Returns:
        Zero or more actions in the order they were evaluated.
        Engine dispatches each through _apply_paper_action.
    """
    if state.market is None:
        return []
    return []
```

The `state` parameter is intentionally untyped to avoid a circular import (`engine.py` imports `strategy.py`, so `strategy.py` can't import `EngineState` from `engine.py`). Tests pass real `EngineState` instances; the function is duck-typed.

- [ ] **Step 4: Run test to verify it passes**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (5 tests total now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): add compute_actions skeleton + test fixture"
```

---

## Task 5: Implement Strategy A entry — UP side

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_strategy.py`:

```python
def test_strat_a_up_fires_under_canonical_conditions():
    s = _state_for_window(
        btc=107_500,                        # 7 above avg (102), 10+ above target+10
        target=107_400,                     # avg-target gap = 92 (way > 10)
        last_10=[107_493] * 10,             # avg = 107_493 (5+ below btc)
        up_asks={0.50: 100.0},              # under 0.90
        end_ts=1_000_000.0,
    )
    # time_to_close = 200s (> 30), abs(btc-target)=100 (>= 10)
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 200)
    assert out == [BuyUp(trigger="strat_a")]


def test_strat_a_up_blocked_by_warmup():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 9,              # only 9 entries, not 10
        up_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_dead_zone():
    s = _state_for_window(
        btc=107_405, target=107_400,        # gap = 5, < 10 = dead zone
        last_10=[107_400] * 10,
        up_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_max_entry_price():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.95: 100.0},              # > 0.90
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_min_time_to_close():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.50: 100.0},
    )
    # t_remaining = 20s < 30s
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 20) == []


def test_strat_a_up_blocked_by_existing_position():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.50: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_999.0, "strat_a"),
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_when_no_ask_liquidity():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={},                          # empty book
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "strat_a_up"`
Expected: FAIL on `test_strat_a_up_fires_under_canonical_conditions` (returns `[]` instead of `[BuyUp(...)]`).

- [ ] **Step 3: Implement Strategy A UP entry**

Replace the body of `compute_actions` in `strategy.py`. Note the `up_pending` / `down_pending` running flags — they ensure that when later strategies (B) are added, only one buy per side can be queued per tick:

```python
def compute_actions(state, cfg: StratCfg, now: float) -> list[Action]:
    """Evaluate strategy rules against current state. Pure function."""
    if state.market is None:
        return []

    actions: list[Action] = []
    t_remaining = state.market.end_ts - now
    btc = state.btc_price
    target = state.target_price
    in_dead_zone = abs(btc - target) < cfg.dead_zone

    # Running per-side mutex: once any entry is queued for a side in this
    # tick (or a position is already held), no further entry for that side
    # may fire. Implements the spec's "dispatch first evaluated, skip the
    # second" precedence for Strategy A vs B on the same side.
    up_pending = state.paper_up is not None
    down_pending = state.paper_down is not None

    # Shared entry-side gates (apply to both A and B entries).
    common_gates = (not in_dead_zone) and (t_remaining > cfg.min_time_to_close)

    # ── Strategy A (UP) ────────────────────────────────────────────────────
    if (not up_pending
            and common_gates
            and len(state.last_10_prices) == 10
            and state.up_asks):
        avg = sum(state.last_10_prices) / 10
        best_ask = min(state.up_asks.keys())
        if (btc > avg + cfg.avg_gap
                and avg > target + cfg.target_gap_a
                and best_ask <= cfg.max_entry_price):
            actions.append(BuyUp(trigger="strat_a"))
            up_pending = True

    return actions
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (all 12 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): Strategy A (mean-confirmed trend) UP entry"
```

---

## Task 6: Implement Strategy A entry — DOWN side (mirror)

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_strategy.py`:

```python
def test_strat_a_down_fires_under_canonical_conditions():
    s = _state_for_window(
        btc=107_300,                        # 7 below avg (107)
        target=107_400,
        last_10=[107_307] * 10,             # avg = 107_307 (10+ below target-10)
        down_asks={0.50: 100.0},
    )
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 200)
    assert out == [BuyDown(trigger="strat_a")]


def test_strat_a_down_blocked_by_dead_zone():
    s = _state_for_window(
        btc=107_395, target=107_400,        # gap = 5, < 10 = dead zone
        last_10=[107_400] * 10,
        down_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_down_blocked_by_existing_position():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_300, target=107_400,
        last_10=[107_307] * 10,
        down_asks={0.50: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_999.0, "strat_a"),
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "strat_a_down"`
Expected: FAIL — DOWN entry returns `[]`.

- [ ] **Step 3: Implement Strategy A DOWN entry**

In `strategy.py`, after the Strategy A UP block in `compute_actions`, add:

```python
    # ── Strategy A (DOWN) ──────────────────────────────────────────────────
    if (not down_pending
            and common_gates
            and len(state.last_10_prices) == 10
            and state.down_asks):
        avg = sum(state.last_10_prices) / 10
        best_ask = min(state.down_asks.keys())
        if (btc < avg - cfg.avg_gap
                and avg < target - cfg.target_gap_a
                and best_ask <= cfg.max_entry_price):
            actions.append(BuyDown(trigger="strat_a"))
            down_pending = True
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (15 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): Strategy A DOWN entry (mirror)"
```

---

## Task 7: Implement Strategy B entry — UP side (sustained breakout)

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_strategy.py`:

```python
def test_strat_b_up_fires_after_10s_continuous_above_band():
    s = _state_for_window(
        btc=107_460,                        # above target+50
        target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
    )
    # now=999_911 → 11s since first crossing (>= 10)
    out = compute_actions(s, StratCfg(), now=999_911.0)
    # Strat A also might fire here if last_10 is empty — but warmup gate blocks it.
    assert BuyUp(trigger="strat_b") in out


def test_strat_b_up_does_not_fire_at_9s():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_902.0,
    )
    # now=999_911 → 9s since first crossing (< 10)
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_does_not_fire_if_band_since_is_zero():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=0.0,           # never crossed (or reset)
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_existing_position():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
        paper_up=PaperPosition("up", 0.50, 10.0, 999_900.0, "strat_b"),
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_max_entry_price():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.95: 100.0},              # > 0.90
        btc_above_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_min_time_to_close():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_870.0,
        end_ts=999_900.0,
    )
    # t_remaining = 11s (< 30s)
    out = compute_actions(s, StratCfg(), now=999_889.0)
    assert BuyUp(trigger="strat_b") not in out


def test_only_one_buy_up_when_both_strategies_would_fire():
    """During a strong sustained breakout both A and B can match.
    The spec mandates A wins (first evaluated)."""
    s = _state_for_window(
        btc=107_460,                        # also > avg+5
        target=107_400,                     # also avg > target+10 below
        last_10=[107_450] * 10,             # avg = 107_450
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    up_buys = [a for a in out if isinstance(a, BuyUp)]
    assert up_buys == [BuyUp(trigger="strat_a")]
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "strat_b_up"`
Expected: FAIL on `test_strat_b_up_fires_after_10s_continuous_above_band`.

- [ ] **Step 3: Implement Strategy B UP**

In `strategy.py`, after the Strategy A DOWN block, add:

```python
    # ── Strategy B (UP) — sustained breakout ────────────────────────────────
    if (not up_pending
            and common_gates
            and state.up_asks
            and state.btc_above_band_since > 0
            and now - state.btc_above_band_since >= cfg.b_sustain_seconds):
        best_ask = min(state.up_asks.keys())
        if best_ask <= cfg.max_entry_price:
            actions.append(BuyUp(trigger="strat_b"))
            up_pending = True
```

Note: the engine maintains `btc_above_band_since` in `_on_spot_tick` (set the first time BTC ≥ target+50, reset to 0 the moment BTC < target+50). Tests pin the value directly. The `up_pending` flag is critical here — if Strategy A already queued a BuyUp this tick, Strategy B is suppressed.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (21 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): Strategy B (sustained breakout) UP entry"
```

---

## Task 8: Implement Strategy B entry — DOWN side (mirror)

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing test**

Append to `tests/test_strategy.py`:

```python
def test_strat_b_down_fires_after_10s_continuous_below_band():
    s = _state_for_window(
        btc=107_340,                        # target-60, below target-50
        target=107_400,
        down_asks={0.70: 100.0},
        btc_below_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyDown(trigger="strat_b") in out


def test_strat_b_down_does_not_fire_at_9s():
    s = _state_for_window(
        btc=107_340, target=107_400,
        down_asks={0.70: 100.0},
        btc_below_band_since=999_902.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyDown(trigger="strat_b") not in out
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "strat_b_down"`
Expected: FAIL on the canonical-fire test.

- [ ] **Step 3: Implement Strategy B DOWN**

In `strategy.py`, after the Strategy B UP block, add:

```python
    # ── Strategy B (DOWN) — sustained breakout ──────────────────────────────
    if (not down_pending
            and common_gates
            and state.down_asks
            and state.btc_below_band_since > 0
            and now - state.btc_below_band_since >= cfg.b_sustain_seconds):
        best_ask = min(state.down_asks.keys())
        if best_ask <= cfg.max_entry_price:
            actions.append(BuyDown(trigger="strat_b"))
            down_pending = True
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (23 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): Strategy B DOWN entry (mirror)"
```

---

## Task 9: Implement take-profit exits (both sides)

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_strategy.py`:

```python
def test_take_profit_up_fires_when_bid_reaches_entry_plus_8c():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_450, target=107_400,
        up_bids={0.53: 100.0, 0.52: 50.0},  # best bid 0.53
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") in out


def test_take_profit_up_does_not_fire_below_threshold():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_450, target=107_400,
        up_bids={0.52: 100.0},              # 0.52 < 0.45 + 0.08
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") not in out


def test_take_profit_up_ignores_dead_zone():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_405, target=107_400,        # in dead zone
        up_bids={0.53: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") in out


def test_take_profit_down_fires_when_bid_reaches_entry_plus_8c():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_350, target=107_400,
        down_bids={0.53: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellDown(reason="take_profit") in out
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "take_profit"`
Expected: FAIL on the canonical-fire tests.

- [ ] **Step 3: Implement take-profit exits**

In `strategy.py`, after the Strategy B DOWN block, add:

```python
    # ── Exit: take profit (UP) ──────────────────────────────────────────────
    if state.paper_up is not None and state.up_bids:
        best_bid = max(state.up_bids.keys())
        if best_bid >= state.paper_up.entry_price + cfg.take_profit:
            actions.append(SellUp(reason="take_profit"))

    # ── Exit: take profit (DOWN) ────────────────────────────────────────────
    if state.paper_down is not None and state.down_bids:
        best_bid = max(state.down_bids.keys())
        if best_bid >= state.paper_down.entry_price + cfg.take_profit:
            actions.append(SellDown(reason="take_profit"))
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (27 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): take-profit exit at entry+8c (both sides)"
```

---

## Task 10: Implement window-end flush-loser exits

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_strategy.py`:

```python
def test_flush_loser_up_fires_at_window_end_when_underwater():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.40: 100.0},              # best bid 0.40 < entry 0.45
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
        end_ts=1_000_000.0,
    )
    # t_remaining = 5s (< 10s flush window)
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellUp(reason="flush_loser") in out


def test_flush_loser_up_does_not_fire_when_winning():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.46: 100.0},              # best bid 0.46 >= entry 0.45
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellUp(reason="flush_loser") not in out


def test_flush_loser_up_does_not_fire_outside_window():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.40: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    # t_remaining = 20s (> 10s flush window)
    out = compute_actions(s, StratCfg(), now=999_980.0)
    assert SellUp(reason="flush_loser") not in out


def test_flush_loser_down_fires_at_window_end_when_underwater():
    from models import PaperPosition
    s = _state_for_window(
        btc=107_400, target=107_400,
        down_bids={0.40: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellDown(reason="flush_loser") in out
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_strategy.py -v -k "flush_loser"`
Expected: FAIL on the canonical-fire tests.

- [ ] **Step 3: Implement flush-loser exits**

In `strategy.py`, insert immediately after the take-profit blocks (and before the existing `return actions` line — do NOT add another return):

```python
    # ── Exit: window-end flush losers (UP) ──────────────────────────────────
    if (state.paper_up is not None
            and state.up_bids
            and t_remaining <= cfg.flush_window_s):
        best_bid = max(state.up_bids.keys())
        if best_bid < state.paper_up.entry_price:
            actions.append(SellUp(reason="flush_loser"))

    # ── Exit: window-end flush losers (DOWN) ────────────────────────────────
    if (state.paper_down is not None
            and state.down_bids
            and t_remaining <= cfg.flush_window_s):
        best_bid = max(state.down_bids.keys())
        if best_bid < state.paper_down.entry_price:
            actions.append(SellDown(reason="flush_loser"))
```

The single `return actions` at the bottom of `compute_actions` stays as it was — it remains the only exit point.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_strategy.py -v`
Expected: PASS (31 tests now).

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy.py
git commit -m "feat(strategy): window-end flush-loser exit (both sides)"
```

---

## Task 11: Wire `STRAT_*` env reads into `config.py`

**Files:**
- Modify: `config.py`
- Test: `tests/test_config_strategy.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_config_strategy.py`:

```python
"""Verify config.py reads strategy env vars with the right defaults."""
import importlib

import pytest


def _reload_config(monkeypatch, **env):
    for k, v in env.items():
        if v is None:
            monkeypatch.delenv(k, raising=False)
        else:
            monkeypatch.setenv(k, v)
    import config
    return importlib.reload(config)


def test_strat_defaults(monkeypatch):
    # Clear any that might be set in the user's actual .env
    for k in [
        "STRAT_ENABLED", "STRAT_SIZE_USD",
        "STRAT_AVG_GAP", "STRAT_TARGET_GAP_A", "STRAT_TARGET_GAP_B",
        "STRAT_B_SUSTAIN_S", "STRAT_TAKE_PROFIT", "STRAT_FLUSH_WINDOW_S",
        "STRAT_MAX_ENTRY_PRICE", "STRAT_MIN_TIME_TO_CLOSE_S", "STRAT_DEAD_ZONE",
    ]:
        monkeypatch.delenv(k, raising=False)
    cfg = _reload_config(monkeypatch)
    assert cfg.STRAT_ENABLED is False
    assert cfg.STRAT_SIZE_USD == 5.0
    assert cfg.STRAT_CFG.avg_gap == 5.0
    assert cfg.STRAT_CFG.target_gap_a == 10.0
    assert cfg.STRAT_CFG.target_gap_b == 50.0
    assert cfg.STRAT_CFG.b_sustain_seconds == 10.0
    assert cfg.STRAT_CFG.take_profit == 0.08
    assert cfg.STRAT_CFG.max_entry_price == 0.90
    assert cfg.STRAT_CFG.min_time_to_close == 30.0
    assert cfg.STRAT_CFG.dead_zone == 10.0
    assert cfg.STRAT_CFG.flush_window_s == 10.0


def test_strat_overrides(monkeypatch):
    cfg = _reload_config(
        monkeypatch,
        STRAT_ENABLED="1",
        STRAT_SIZE_USD="7.50",
        STRAT_AVG_GAP="3.0",
        STRAT_TAKE_PROFIT="0.10",
    )
    assert cfg.STRAT_ENABLED is True
    assert cfg.STRAT_SIZE_USD == 7.50
    assert cfg.STRAT_CFG.avg_gap == 3.0
    assert cfg.STRAT_CFG.take_profit == 0.10
    # untouched defaults stay
    assert cfg.STRAT_CFG.target_gap_b == 50.0
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_config_strategy.py -v`
Expected: FAIL — `AttributeError: module 'config' has no attribute 'STRAT_ENABLED'`.

- [ ] **Step 3: Add the env reads to `config.py`**

Append to `config.py` (after the existing `OUTCOME_TOKEN_DECIMALS` line):

```python
# ── Strategy v4 (paper) ──────────────────────────────────────────────────────
# StratCfg is imported from strategy.py; it's a pure dataclass with no I/O.
from strategy import StratCfg

STRAT_ENABLED  = os.getenv("STRAT_ENABLED", "0") == "1"
STRAT_SIZE_USD = float(os.getenv("STRAT_SIZE_USD", "5.0"))

STRAT_CFG = StratCfg(
    avg_gap            = float(os.getenv("STRAT_AVG_GAP",             "5.0")),
    target_gap_a       = float(os.getenv("STRAT_TARGET_GAP_A",        "10.0")),
    target_gap_b       = float(os.getenv("STRAT_TARGET_GAP_B",        "50.0")),
    b_sustain_seconds  = float(os.getenv("STRAT_B_SUSTAIN_S",         "10.0")),
    take_profit        = float(os.getenv("STRAT_TAKE_PROFIT",         "0.08")),
    max_entry_price    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",     "0.90")),
    min_time_to_close  = float(os.getenv("STRAT_MIN_TIME_TO_CLOSE_S", "30.0")),
    dead_zone          = float(os.getenv("STRAT_DEAD_ZONE",           "10.0")),
    flush_window_s     = float(os.getenv("STRAT_FLUSH_WINDOW_S",      "10.0")),
)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_config_strategy.py -v`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add config.py tests/test_config_strategy.py
git commit -m "feat(config): env-tunable STRAT_* constants for strategy v4"
```

---

## Task 12: Update `.env.example`

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Append the strategy block**

At the end of `.env.example`, add (one blank line before the new section):

```

# ── Strategy v4 (paper) ──────────────────────────────────────────────────────
# Master enable. 0 = engine ignores strategy entirely. Paper-mode fills only
# in this build — no real CLOB orders are placed regardless of this setting.
STRAT_ENABLED=0

# Dollar size per entry. Polymarket min order is $5.
STRAT_SIZE_USD=5.0

# Strategy A — mean-confirmed trend
STRAT_AVG_GAP=5.0                 # $: |btc - average| threshold (current vs short-term mean)
STRAT_TARGET_GAP_A=10.0           # $: |average - target| threshold (mean vs window-open snapshot)

# Strategy B — sustained breakout
STRAT_TARGET_GAP_B=50.0           # $: |btc - target| threshold
STRAT_B_SUSTAIN_S=10.0            # s: required continuous duration above/below the band

# Exit
STRAT_TAKE_PROFIT=0.08            # share-price gain (best_bid - entry_price) that triggers sell
STRAT_FLUSH_WINDOW_S=10.0         # s: at T<=this, flush underwater positions; winners hold to resolution

# Entry filters
STRAT_MAX_ENTRY_PRICE=0.90        # don't enter above this share price
STRAT_MIN_TIME_TO_CLOSE_S=30.0    # s: don't enter inside the last N seconds of the window
STRAT_DEAD_ZONE=10.0              # $: don't enter if |btc - target| is smaller than this
```

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "docs(env): document STRAT_* knobs"
```

---

## Task 13: Maintain strategy state in `_on_spot_tick`

**Files:**
- Modify: `engine.py` (the `_on_spot_tick` method around line 141, and `BotEngine.__init__`)
- Test: `tests/test_engine_strategy_state.py` (new)

- [ ] **Step 1: Write the failing tests**

Create `tests/test_engine_strategy_state.py`:

```python
import pytest

from engine import BotEngine
from models import BtcMarket


def _market(end_ts: float = 1_000_000.0) -> BtcMarket:
    return BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=end_ts,
    )


def test_on_spot_tick_appends_to_last_10_prices():
    eng = BotEngine()
    for p in [107_000, 107_010, 107_020]:
        eng._on_spot_tick(p)
    assert list(eng.state.last_10_prices) == [107_000, 107_010, 107_020]


def test_on_spot_tick_trims_last_10_prices_to_10_entries():
    eng = BotEngine()
    for i in range(15):
        eng._on_spot_tick(100_000 + i)
    assert len(eng.state.last_10_prices) == 10
    assert list(eng.state.last_10_prices) == list(range(100_005, 100_015))


def test_on_spot_tick_sets_above_band_timer_when_btc_crosses(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)              # crosses target+50
    assert eng.state.btc_above_band_since == 500.0


def test_on_spot_tick_does_not_reset_above_band_while_still_above(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)
    first = eng.state.btc_above_band_since
    monkeypatch.setattr("engine.time.time", lambda: 505.0)
    eng._on_spot_tick(100_070)              # still above
    assert eng.state.btc_above_band_since == first


def test_on_spot_tick_resets_above_band_when_btc_drops(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)
    assert eng.state.btc_above_band_since == 500.0
    eng._on_spot_tick(100_040)              # back below target+50
    assert eng.state.btc_above_band_since == 0.0


def test_on_spot_tick_sets_below_band_timer_when_btc_crosses(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(99_940)               # crosses target-50
    assert eng.state.btc_below_band_since == 500.0


@pytest.mark.asyncio
async def test_on_spot_tick_sets_tick_event():
    eng = BotEngine()
    eng._on_spot_tick(107_000)
    assert eng._tick_event.is_set()
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_engine_strategy_state.py -v`
Expected: FAIL — most likely `AttributeError: 'BotEngine' object has no attribute '_tick_event'`.

- [ ] **Step 3: Add `_tick_event` in `__init__` and modify `_on_spot_tick`**

In `engine.py`'s `BotEngine.__init__`, after the existing `self._ob_flusher_task: Optional[asyncio.Task] = None`, add:

```python
        self._tick_event = asyncio.Event()
```

Then modify `_on_spot_tick` to add strategy-state maintenance. The function currently looks like:

```python
def _on_spot_tick(self, price: float) -> None:
    prev = self.state.btc_price or price
    self.state.btc_prev  = prev
    self.state.btc_price = price

    now = time.time()
    sh = self.state.spot_history
    sh.append((now, price))
    cutoff = now - 310
    while sh and sh[0][0] < cutoff:
        sh.popleft()

    # Cold-start / late-rotation fallback: if we haven't captured the
    # window-open target yet but the boundary is now in our history,
    # lock it in. Steady state captures it in _on_market_rotation.
    if (self.state.target_price == 0.0
            and self.state.target_ts > 0
            and now >= self.state.target_ts):
        self._capture_target_from_history()

    self.broadcast({
        "type": "btc_tick",
        "ts":   now,
        "data": {"price": price, "prev": prev},
    })
```

Replace it with:

```python
def _on_spot_tick(self, price: float) -> None:
    prev = self.state.btc_price or price
    self.state.btc_prev  = prev
    self.state.btc_price = price

    now = time.time()
    sh = self.state.spot_history
    sh.append((now, price))
    cutoff = now - 310
    while sh and sh[0][0] < cutoff:
        sh.popleft()

    # Cold-start / late-rotation fallback: if we haven't captured the
    # window-open target yet but the boundary is now in our history,
    # lock it in. Steady state captures it in _on_market_rotation.
    if (self.state.target_price == 0.0
            and self.state.target_ts > 0
            and now >= self.state.target_ts):
        self._capture_target_from_history()

    # ── Strategy v4 state maintenance ───────────────────────────────────────
    self.state.last_10_prices.append(price)
    if self.state.market is not None and self.state.target_price > 0:
        tp = self.state.target_price
        if price >= tp + STRAT_CFG.target_gap_b:
            if self.state.btc_above_band_since == 0.0:
                self.state.btc_above_band_since = now
        else:
            self.state.btc_above_band_since = 0.0
        if price <= tp - STRAT_CFG.target_gap_b:
            if self.state.btc_below_band_since == 0.0:
                self.state.btc_below_band_since = now
        else:
            self.state.btc_below_band_since = 0.0
    self._tick_event.set()

    self.broadcast({
        "type": "btc_tick",
        "ts":   now,
        "data": {"price": price, "prev": prev},
    })
```

Then add `STRAT_CFG` to the `from config import (...)` block at the top of `engine.py`:

```python
from config import (
    BINANCE_WS_URL,
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    OpenOrderParams,
    POLY_WS_URL,
    PRIVATE_KEY,
    SIG_TYPE,
    STRAT_CFG,
    WALLET_ADDR,
)
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `pytest tests/test_engine_strategy_state.py -v`
Expected: PASS (7 tests).

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_strategy_state.py
git commit -m "feat(engine): maintain strategy state in _on_spot_tick"
```

---

## Task 14: Implement `_apply_paper_action` paper-fill simulator

**Files:**
- Modify: `engine.py`
- Test: `tests/test_paper_fill.py` (new)

- [ ] **Step 1: Write the failing tests**

Create `tests/test_paper_fill.py`:

```python
import pytest

from engine import BotEngine
from models import PaperPosition
from strategy import BuyUp, BuyDown, SellUp, SellDown


def test_apply_buy_up_fills_at_best_ask(monkeypatch):
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0, 0.51: 200.0}
    monkeypatch.setattr("engine.time.time", lambda: 1234.5)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)

    eng._apply_paper_action(BuyUp(trigger="strat_a"))

    pos = eng.state.paper_up
    assert pos is not None
    assert pos.side == "up"
    assert pos.entry_price == 0.50
    assert pos.size_shares == pytest.approx(10.0)
    assert pos.entry_ts == 1234.5
    assert pos.trigger == "strat_a"


def test_apply_buy_up_skipped_when_no_asks():
    eng = BotEngine()
    eng.state.up_asks = {}
    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    assert eng.state.paper_up is None


def test_apply_sell_up_realizes_pnl_and_clears_position():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.45, 10.0, 1.0, "strat_a")
    eng.state.up_bids = {0.53: 100.0, 0.52: 50.0}  # best 0.53

    eng._apply_paper_action(SellUp(reason="take_profit"))

    assert eng.state.paper_up is None
    # PnL = (0.53 - 0.45) * 10 = 0.80
    assert eng.state.paper_realized_pnl == pytest.approx(0.80)


def test_apply_sell_up_skipped_when_no_position():
    eng = BotEngine()
    eng.state.up_bids = {0.53: 100.0}
    eng._apply_paper_action(SellUp(reason="take_profit"))
    assert eng.state.paper_realized_pnl == 0.0


def test_apply_sell_up_skipped_when_no_bids():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.45, 10.0, 1.0, "strat_a")
    eng.state.up_bids = {}
    eng._apply_paper_action(SellUp(reason="take_profit"))
    # Position untouched, no realization.
    assert eng.state.paper_up is not None
    assert eng.state.paper_realized_pnl == 0.0


def test_apply_buy_down_and_sell_down_mirror():
    eng = BotEngine()
    eng.state.down_asks = {0.50: 100.0}
    eng._apply_paper_action(BuyDown(trigger="strat_b"))
    assert eng.state.paper_down is not None
    assert eng.state.paper_down.side == "down"

    eng.state.down_bids = {0.60: 100.0}
    eng._apply_paper_action(SellDown(reason="take_profit"))
    assert eng.state.paper_down is None
    # PnL = (0.60 - 0.50) * (5.0/0.50) = 0.10 * 10 = 1.00
    assert eng.state.paper_realized_pnl == pytest.approx(1.00)
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_paper_fill.py -v`
Expected: FAIL — `AttributeError: 'BotEngine' object has no attribute '_apply_paper_action'`.

- [ ] **Step 3: Add `STRAT_SIZE_USD` to the engine import block**

In `engine.py`, extend the `from config import (...)` block to include `STRAT_SIZE_USD` and `STRAT_ENABLED`:

```python
from config import (
    BINANCE_WS_URL,
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    OpenOrderParams,
    POLY_WS_URL,
    PRIVATE_KEY,
    SIG_TYPE,
    STRAT_CFG,
    STRAT_ENABLED,
    STRAT_SIZE_USD,
    WALLET_ADDR,
)
```

Add to the `from strategy import ...` block — actually, no existing import for strategy yet. Add:

```python
from strategy import Action, BuyDown, BuyUp, SellDown, SellUp, compute_actions
```

(Add it directly below `from models import ...` near the top of `engine.py`.)

- [ ] **Step 4: Implement `_apply_paper_action`**

In `engine.py`, immediately after the `_capture_target_from_history` method, add:

```python
def _apply_paper_action(self, a: Action) -> None:
    """Simulate fills for a strategy action against the live order book.

    Buys hit the best ask; sells hit the best bid. If the relevant side
    of the book is empty, the action is silently skipped — the next tick
    will re-evaluate. Logs every fill under the 'strategy' source.
    """
    now = time.time()

    if isinstance(a, BuyUp):
        if not self.state.up_asks:
            return
        best_ask = min(self.state.up_asks.keys())
        size_shares = STRAT_SIZE_USD / best_ask
        self.state.paper_up = PaperPosition(
            side="up",
            entry_price=best_ask,
            size_shares=size_shares,
            entry_ts=now,
            trigger=a.trigger,
        )
        self.log(
            "strategy",
            f"Paper BUY UP @ {best_ask:.4f} size {size_shares:.2f}sh "
            f"(${STRAT_SIZE_USD:.2f}) [{a.trigger}]",
        )
        return

    if isinstance(a, BuyDown):
        if not self.state.down_asks:
            return
        best_ask = min(self.state.down_asks.keys())
        size_shares = STRAT_SIZE_USD / best_ask
        self.state.paper_down = PaperPosition(
            side="down",
            entry_price=best_ask,
            size_shares=size_shares,
            entry_ts=now,
            trigger=a.trigger,
        )
        self.log(
            "strategy",
            f"Paper BUY DOWN @ {best_ask:.4f} size {size_shares:.2f}sh "
            f"(${STRAT_SIZE_USD:.2f}) [{a.trigger}]",
        )
        return

    if isinstance(a, SellUp):
        pos = self.state.paper_up
        if pos is None or not self.state.up_bids:
            return
        best_bid = max(self.state.up_bids.keys())
        pnl = (best_bid - pos.entry_price) * pos.size_shares
        self.state.paper_realized_pnl += pnl
        self.state.paper_up = None
        sign = "+" if pnl >= 0 else ""
        cum = self.state.paper_realized_pnl
        cum_sign = "+" if cum >= 0 else ""
        self.log(
            "strategy",
            f"Paper SELL UP @ {best_bid:.4f} size {pos.size_shares:.2f}sh "
            f"[{a.reason}] PnL {sign}${pnl:.2f} cum {cum_sign}${cum:.2f}",
        )
        return

    if isinstance(a, SellDown):
        pos = self.state.paper_down
        if pos is None or not self.state.down_bids:
            return
        best_bid = max(self.state.down_bids.keys())
        pnl = (best_bid - pos.entry_price) * pos.size_shares
        self.state.paper_realized_pnl += pnl
        self.state.paper_down = None
        sign = "+" if pnl >= 0 else ""
        cum = self.state.paper_realized_pnl
        cum_sign = "+" if cum >= 0 else ""
        self.log(
            "strategy",
            f"Paper SELL DOWN @ {best_bid:.4f} size {pos.size_shares:.2f}sh "
            f"[{a.reason}] PnL {sign}${pnl:.2f} cum {cum_sign}${cum:.2f}",
        )
        return
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pytest tests/test_paper_fill.py -v`
Expected: PASS (6 tests).

- [ ] **Step 6: Commit**

```bash
git add engine.py tests/test_paper_fill.py
git commit -m "feat(engine): paper-fill simulator for strategy actions"
```

---

## Task 15: Add `_worker_strategy` worker + spawn it in `start()`

**Files:**
- Modify: `engine.py`
- Test: extend `tests/test_paper_fill.py`

- [ ] **Step 1: Write the failing test**

Append to `tests/test_paper_fill.py`:

```python
import asyncio
from unittest.mock import patch


@pytest.mark.asyncio
async def test_worker_strategy_short_circuits_when_disabled(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", False)
    eng = BotEngine()
    # Should return immediately, no exceptions.
    await asyncio.wait_for(eng._worker_strategy(), timeout=1.0)


@pytest.mark.asyncio
async def test_worker_strategy_dispatches_actions_on_tick(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", True)
    eng = BotEngine()
    # Set up state so Strategy A UP fires on the next tick.
    from models import BtcMarket
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test", condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1_000_000.0,
    )
    eng.state.btc_price = 107_500
    eng.state.target_price = 107_400
    eng.state.up_asks = {0.50: 100.0}
    from collections import deque
    eng.state.last_10_prices = deque([107_493] * 10, maxlen=10)

    monkeypatch.setattr("engine.time.time", lambda: 1_000_000.0 - 200)

    # Trigger one iteration then stop the loop.
    eng._tick_event.set()
    task = asyncio.create_task(eng._worker_strategy())
    await asyncio.sleep(0.05)
    eng._stopped = True
    eng._tick_event.set()
    await asyncio.wait_for(task, timeout=1.0)

    # The strategy fired BuyUp(strat_a) → paper_up populated.
    assert eng.state.paper_up is not None
    assert eng.state.paper_up.trigger == "strat_a"
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_paper_fill.py -v -k "worker_strategy"`
Expected: FAIL — `AttributeError: 'BotEngine' object has no attribute '_worker_strategy'`.

- [ ] **Step 3: Implement the worker**

In `engine.py`, immediately after `_apply_paper_action`, add:

```python
async def _worker_strategy(self) -> None:
    """Evaluate the strategy module on every Binance tick, dispatch actions."""
    if not STRAT_ENABLED:
        self.log("strategy", "STRAT_ENABLED=0 — strategy disabled")
        return
    self.log(
        "strategy",
        f"Paper mode, size ${STRAT_SIZE_USD:.2f}, "
        f"avg_gap=${STRAT_CFG.avg_gap:.1f} "
        f"target_gap_a=${STRAT_CFG.target_gap_a:.1f} "
        f"target_gap_b=${STRAT_CFG.target_gap_b:.1f} "
        f"sustain={STRAT_CFG.b_sustain_seconds:.0f}s "
        f"tp={STRAT_CFG.take_profit:.2f} "
        f"max_entry={STRAT_CFG.max_entry_price:.2f} "
        f"min_t={STRAT_CFG.min_time_to_close:.0f}s "
        f"dead_zone=${STRAT_CFG.dead_zone:.1f} "
        f"flush={STRAT_CFG.flush_window_s:.0f}s",
    )
    while not self._stopped:
        await self._tick_event.wait()
        self._tick_event.clear()
        if self._stopped:
            return
        if self.state.market is None:
            continue
        actions = compute_actions(self.state, STRAT_CFG, time.time())
        for a in actions:
            self._apply_paper_action(a)
```

- [ ] **Step 4: Spawn the worker in `start()`**

In `engine.py`'s `start()` method (around line 695-703), add the new task right before `self.log("engine", "BotEngine started")`:

```python
        self._tasks.append(asyncio.create_task(self._worker_strategy(),         name="strategy"))
        self.log("engine", "BotEngine started")
```

- [ ] **Step 5: Run tests to verify they pass**

Run: `pytest tests/test_paper_fill.py -v`
Expected: PASS (8 tests total).

- [ ] **Step 6: Commit**

```bash
git add engine.py tests/test_paper_fill.py
git commit -m "feat(engine): _worker_strategy + start() integration"
```

---

## Task 16: Wire resolution flush into `_on_market_rotation`

**Files:**
- Modify: `engine.py` (the `_on_market_rotation` method around line 229)
- Test: extend `tests/test_market_rotation.py`

- [ ] **Step 1: Write the failing tests**

Append to `tests/test_market_rotation.py`:

```python
from models import PaperPosition


@pytest.mark.asyncio
async def test_rotation_flushes_held_paper_up_at_best_bid():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.50, 10.0, 1.0, "strat_a")
    eng.state.up_bids = {0.95: 100.0, 0.94: 50.0}   # winner pegged near $1

    await eng._on_market_rotation(_make_market())

    assert eng.state.paper_up is None
    # PnL = (0.95 - 0.50) * 10 = 4.50
    assert eng.state.paper_realized_pnl == pytest.approx(4.50)


@pytest.mark.asyncio
async def test_rotation_flushes_held_paper_down_at_best_bid():
    eng = BotEngine()
    eng.state.paper_down = PaperPosition("down", 0.50, 10.0, 1.0, "strat_a")
    eng.state.down_bids = {0.02: 100.0}             # loser pegged near $0

    await eng._on_market_rotation(_make_market())

    assert eng.state.paper_down is None
    # PnL = (0.02 - 0.50) * 10 = -4.80
    assert eng.state.paper_realized_pnl == pytest.approx(-4.80)


@pytest.mark.asyncio
async def test_rotation_with_no_held_positions_is_noop():
    eng = BotEngine()
    await eng._on_market_rotation(_make_market())
    assert eng.state.paper_up is None
    assert eng.state.paper_down is None
    assert eng.state.paper_realized_pnl == 0.0
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pytest tests/test_market_rotation.py -v -k "rotation_flushes"`
Expected: FAIL — held positions aren't being flushed.

- [ ] **Step 3: Add the flush call to `_on_market_rotation`**

The function currently looks like:

```python
async def _on_market_rotation(self, market) -> None:
    async with self._lock:
        self.state.up_bids.clear()
        self.state.up_asks.clear()
        self.state.down_bids.clear()
        self.state.down_asks.clear()
        self.state.target_price = 0.0
        self.state.target_ts    = market.end_ts - 300
        # spot_history is intentionally NOT cleared so the chart line
        # carries continuously across the 5-minute market boundary,
        # and so we can look up the Binance tick at window open below.
    # Capture target_price as the Binance tick closest to window open.
    # If spot_history doesn't yet reach that far (cold start), the next
    # _on_spot_tick at-or-past target_ts will lock it in.
    self._capture_target_from_history()
    # Pre-warm the SDK's per-token caches so the open-orders refresh
    # for the new window doesn't pay the lazy `__ensure_market_info_cached`
    # HTTP GET. Fire-and-forget.
    if self._clob is not None:
        asyncio.create_task(
            asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
            name="prewarm-market-info",
        )
```

Insert the flush BEFORE the `async with self._lock:` block (we need the existing books to be present to flush against — the lock-acquire clears them):

```python
async def _on_market_rotation(self, market) -> None:
    # Strategy v4: any paper position still held at rotation time gets
    # flushed at the current best bid as the held-to-resolution simulation.
    # Must happen BEFORE we clear the old books below.
    if self.state.paper_up is not None:
        self._apply_paper_action(SellUp(reason="resolution"))
    if self.state.paper_down is not None:
        self._apply_paper_action(SellDown(reason="resolution"))

    async with self._lock:
        self.state.up_bids.clear()
        self.state.up_asks.clear()
        self.state.down_bids.clear()
        self.state.down_asks.clear()
        self.state.target_price = 0.0
        self.state.target_ts    = market.end_ts - 300
        # spot_history is intentionally NOT cleared so the chart line
        # carries continuously across the 5-minute market boundary,
        # and so we can look up the Binance tick at window open below.
    # Also reset the Strategy B band timers for the new window.
    self.state.btc_above_band_since = 0.0
    self.state.btc_below_band_since = 0.0
    # Capture target_price as the Binance tick closest to window open.
    # If spot_history doesn't yet reach that far (cold start), the next
    # _on_spot_tick at-or-past target_ts will lock it in.
    self._capture_target_from_history()
    # Pre-warm the SDK's per-token caches so the open-orders refresh
    # for the new window doesn't pay the lazy `__ensure_market_info_cached`
    # HTTP GET. Fire-and-forget.
    if self._clob is not None:
        asyncio.create_task(
            asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
            name="prewarm-market-info",
        )
```

- [ ] **Step 4: Run all market-rotation tests to verify they pass**

Run: `pytest tests/test_market_rotation.py -v`
Expected: PASS (7 tests now — 4 existing + 3 new).

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_market_rotation.py
git commit -m "feat(engine): resolution-flush held paper positions on rotation"
```

---

## Task 17: Add `strategy` color to LogPanel + omit paper fields from snapshot

**Files:**
- Modify: `web/src/components/LogPanel.tsx`
- Modify: `engine.py` (the `snapshot()` method around line 775)

- [ ] **Step 1: Add the color**

In `web/src/components/LogPanel.tsx`, extend the `SOURCE_COLOR` map (currently has binance/poly/clob/market/chainlink/preflight/engine):

```typescript
const SOURCE_COLOR: Record<string, string> = {
  binance: 'text-cyan-400',
  poly: 'text-pink-400',
  clob: 'text-blue-400',
  market: 'text-green-400',
  chainlink: 'text-purple-400',
  preflight: 'text-orange',
  strategy: 'text-yellow-300',
  engine: 'text-text-dim',
};
```

- [ ] **Step 2: Strip strategy state from WS snapshot**

In `engine.py`'s `snapshot()` method, after `state["spot_history"] = list(...)`, add:

```python
        # Strategy v4 state is engine-private; don't pollute the wire
        # surface (FE doesn't read it). Re-emit it later if you ever add
        # a paper-positions UI panel.
        for k in (
            "last_10_prices",
            "paper_up",
            "paper_down",
            "btc_above_band_since",
            "btc_below_band_since",
            "paper_realized_pnl",
        ):
            state.pop(k, None)
```

- [ ] **Step 3: Run full backend test suite**

Run: `pytest -q`
Expected: PASS — all previous tests still green, no new failures.

- [ ] **Step 4: Run full frontend test suite**

Run: `cd web; npm test --silent`
Expected: PASS — 13 tests (unchanged).

- [ ] **Step 5: Commit**

```bash
git add web/src/components/LogPanel.tsx engine.py
git commit -m "feat(ui): strategy log color + hide paper state from snapshot"
```

---

## Task 18: Update CLAUDE.md and final full-suite verification

**Files:**
- Modify: `CLAUDE.md`

- [ ] **Step 1: Update the worker list**

In `CLAUDE.md`, find the line for `_worker_preflight` in the workers list. Immediately after it, add:

```markdown
   - `_worker_strategy` — only spawned when `STRAT_ENABLED=1`. Waits on `_tick_event` (set by every `_on_spot_tick`), then calls `strategy.compute_actions(state, STRAT_CFG, now)` and dispatches each returned `Action` through `_apply_paper_action`. Strategy logic lives in `strategy.py` as a pure function; the engine never imports anything I/O-heavy into the signal path. Paper-mode fills only — there's no `create_order` call anywhere in this build.
```

Also update the "Conventions worth knowing" section by adding a line before the **Read-only mode** bullet:

```markdown
- **Strategy v4 paper mode**: when `STRAT_ENABLED=1`, the engine evaluates rules on every Binance tick and simulates fills locally against the Polymarket order book. No real CLOB orders are placed. All thresholds are env-tunable (`STRAT_AVG_GAP`, `STRAT_TARGET_GAP_A`, `STRAT_TARGET_GAP_B`, `STRAT_B_SUSTAIN_S`, `STRAT_TAKE_PROFIT`, `STRAT_FLUSH_WINDOW_S`, `STRAT_MAX_ENTRY_PRICE`, `STRAT_MIN_TIME_TO_CLOSE_S`, `STRAT_DEAD_ZONE`, `STRAT_SIZE_USD`). Strategy state (`last_10_prices`, `paper_up`, `paper_down`, `paper_realized_pnl`, `btc_above_band_since`, `btc_below_band_since`) is engine-private; the WS snapshot strips it.
```

- [ ] **Step 2: Run the entire backend test suite**

Run: `pytest -q`
Expected: ALL PASS (the count should be roughly: 13 prior + 8 strategy + 3 strategy-state + 7 engine-strategy-state + 6 paper-fill + 2 worker-strategy + 3 rotation-flush + 2 config = ~44 tests passing, 1 skipped).

- [ ] **Step 3: Run the entire frontend test suite**

Run: `cd web; npm test --silent`
Expected: 13 tests passing (no change from before).

- [ ] **Step 4: Smoke-test the engine compiles + imports cleanly**

Run: `python -c "from engine import BotEngine; from strategy import compute_actions, StratCfg; print('ok')"`
Expected: `ok`.

- [ ] **Step 5: Commit**

```bash
git add CLAUDE.md
git commit -m "docs: document strategy v4 paper-mode in CLAUDE.md"
```
