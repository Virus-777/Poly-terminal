# Hybrid Limit-Order Strategy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the removed market-order strategy with a hybrid limit-order strategy: a passive GTC ladder (primary revenue) plus a slippage-protected FAK snipe (latency-arb safety net). Both legs operate per side (UP/DOWN) under a per-side state machine, gated by a strict risk envelope.

**Architecture:** Five new framework-agnostic modules in repo root (`strategy_signals.py`, `strategy_state.py`, `strategy_risk.py`, `strategy_orders.py`, `strategy.py`) wired into `BotEngine` via two new workers (`_worker_strategy`, `_worker_poly_user_ws`). The orchestrator subscribes to engine pub/sub events and drives two independent state machines. A new `strategy_status` WS event surfaces state and PnL to the React UI through a new `StrategyPanel`.

**Tech Stack:** Python 3.13, `asyncio`, `py_clob_client_v2` (sync SDK wrapped in `asyncio.to_thread`), `websockets`, `pytest` + `pytest-asyncio`, FastAPI, React + Zustand + Vite + Vitest.

**Source spec:** [docs/superpowers/specs/2026-05-21-hybrid-limit-order-strategy-design.md](../specs/2026-05-21-hybrid-limit-order-strategy-design.md)

---

## File layout

**New files (repo root):**
- `strategy_signals.py` — pure decision functions, no I/O, no state.
- `strategy_state.py` — `State` enum, `Side` literal, `SideState`, `OrderIntent`, `RestingOrder` dataclasses.
- `strategy_risk.py` — `DailyPnL`, `CircuitBreaker`, `KillSwitch`, `RiskEnvelope`.
- `strategy_orders.py` — `submit_fak`, `submit_gtc`, `cancel_order`, `cancel_all`, paper-mode stub.
- `strategy.py` — `Strategy` orchestrator class.

**New tests:**
- `tests/test_strategy_signals.py`
- `tests/test_strategy_risk.py`
- `tests/test_strategy_state.py`
- `tests/test_strategy_orders.py`
- `tests/test_strategy_orchestrator.py`
- `web/src/components/StrategyPanel.test.tsx`

**Modified:**
- `config.py` — `STRAT_*` env vars + `OrderArgs`/`OrderType` re-export.
- `engine.py` — `_worker_strategy` + `_worker_poly_user_ws` workers; expose strategy handle.
- `server.py` — `POST /api/strategy/kill`, `POST /api/strategy/resume`.
- `web/src/types.ts` — `strategy_status` event + `WireStrategyStatus`.
- `web/src/store.ts` — strategy state slice + reducer.
- `web/src/App.tsx` — render `StrategyPanel`.
- `web/src/components/` — new `StrategyPanel.tsx`.

---

## Task 1: Config — add STRAT_* env vars and re-export OrderArgs/OrderType

**Files:**
- Modify: `config.py`
- Test: `tests/test_config_strategy.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_config_strategy.py`:

```python
"""Verify STRAT_* env vars and py_clob_client_v2 re-exports."""
import importlib
import os

import pytest


def _reload_config(monkeypatch, **env):
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    import config
    return importlib.reload(config)


def test_strat_defaults(monkeypatch):
    # Clear any test-environment leakage so we observe true defaults.
    for k in list(os.environ):
        if k.startswith("STRAT_"):
            monkeypatch.delenv(k, raising=False)
    cfg = _reload_config(monkeypatch)
    assert cfg.STRAT_ENABLED is False
    assert cfg.STRAT_PAPER_MODE is True
    assert cfg.STRAT_KILL is False
    assert cfg.STRAT_DAILY_KILL_USD == 10.0
    assert cfg.STRAT_CONSEC_LOSS_LIMIT == 3
    assert cfg.STRAT_LOSS_PAUSE_SEC == 60
    assert cfg.STRAT_COOLDOWN_SEC == 3
    assert cfg.STRAT_MAX_TRADES_PER_WINDOW == 10
    assert cfg.STRAT_MAX_NOTIONAL_USD == 10.0
    assert cfg.STRAT_NO_TRADE_DELTA_USD == 10.0
    assert cfg.STRAT_MAX_SHARE_PRICE == 0.90
    assert cfg.STRAT_MIN_T_REMAINING_SEC == 30
    assert cfg.STRAT_HARD_FLATTEN_SEC == 10
    assert cfg.STRAT_PASSIVE_DELTA_USD == 20.0
    assert cfg.STRAT_PASSIVE_SIZE == 5
    assert cfg.STRAT_PASSIVE_MIN_SPREAD == 0.02
    assert cfg.STRAT_PASSIVE_REPRICE_BTC == 5.0
    assert cfg.STRAT_PASSIVE_HEARTBEAT_SEC == 2
    assert cfg.STRAT_SNIPE_DELTA_USD == 50.0
    assert cfg.STRAT_SNIPE_STREAK_SEC == 10
    assert cfg.STRAT_SNIPE_AVG_DEV_USD == 5.0
    assert cfg.STRAT_SNIPE_AVG_DELTA_USD == 10.0
    assert cfg.STRAT_SNIPE_BUFFER_CENTS == 1
    assert cfg.STRAT_SNIPE_SIZE == 5
    assert cfg.STRAT_TP_CENTS == 7
    assert cfg.STRAT_STOP_BID_DROP_CENTS == 5
    assert cfg.STRAT_STOP_DELTA_REVERSE_USD == 20.0


def test_strat_overrides(monkeypatch):
    cfg = _reload_config(
        monkeypatch,
        STRAT_ENABLED="1",
        STRAT_PAPER_MODE="0",
        STRAT_DAILY_KILL_USD="25.0",
        STRAT_PASSIVE_SIZE="10",
        STRAT_TP_CENTS="9",
    )
    assert cfg.STRAT_ENABLED is True
    assert cfg.STRAT_PAPER_MODE is False
    assert cfg.STRAT_DAILY_KILL_USD == 25.0
    assert cfg.STRAT_PASSIVE_SIZE == 10
    assert cfg.STRAT_TP_CENTS == 9


def test_order_args_reexport():
    import config
    # When py_clob_client_v2 is installed, OrderArgs and OrderType must be
    # exposed on the config module. Otherwise they should be None (matching
    # the existing pattern for ClobClient et al.) and CLOB_OK should reflect
    # the situation.
    assert hasattr(config, "OrderArgs")
    assert hasattr(config, "OrderType")
    if config.CLOB_OK:
        assert config.OrderArgs is not None
        assert config.OrderType is not None
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_config_strategy.py -v
```

Expected: FAIL with `AttributeError: module 'config' has no attribute 'STRAT_ENABLED'`.

- [ ] **Step 3: Implement minimal changes in `config.py`**

Append below the existing Pyth Pro block, before the optional CLOB client import:

```python
# ── Strategy (hybrid limit-order) ─────────────────────────────────────────────
def _env_bool(name: str, default: str) -> bool:
    return os.getenv(name, default).strip() in ("1", "true", "True", "yes", "YES")


STRAT_ENABLED              = _env_bool("STRAT_ENABLED",     "0")
STRAT_PAPER_MODE           = _env_bool("STRAT_PAPER_MODE",  "1")
STRAT_KILL                 = _env_bool("STRAT_KILL",        "0")
STRAT_DAILY_KILL_USD       = float(os.getenv("STRAT_DAILY_KILL_USD",       "10.0"))
STRAT_CONSEC_LOSS_LIMIT    = int(  os.getenv("STRAT_CONSEC_LOSS_LIMIT",    "3"))
STRAT_LOSS_PAUSE_SEC       = int(  os.getenv("STRAT_LOSS_PAUSE_SEC",       "60"))
STRAT_COOLDOWN_SEC         = int(  os.getenv("STRAT_COOLDOWN_SEC",         "3"))
STRAT_MAX_TRADES_PER_WINDOW = int( os.getenv("STRAT_MAX_TRADES_PER_WINDOW", "10"))
STRAT_MAX_NOTIONAL_USD     = float(os.getenv("STRAT_MAX_NOTIONAL_USD",     "10.0"))
STRAT_NO_TRADE_DELTA_USD   = float(os.getenv("STRAT_NO_TRADE_DELTA_USD",   "10.0"))
STRAT_MAX_SHARE_PRICE      = float(os.getenv("STRAT_MAX_SHARE_PRICE",      "0.90"))
STRAT_MIN_T_REMAINING_SEC  = int(  os.getenv("STRAT_MIN_T_REMAINING_SEC",  "30"))
STRAT_HARD_FLATTEN_SEC     = int(  os.getenv("STRAT_HARD_FLATTEN_SEC",     "10"))
STRAT_PASSIVE_DELTA_USD    = float(os.getenv("STRAT_PASSIVE_DELTA_USD",    "20.0"))
STRAT_PASSIVE_SIZE         = int(  os.getenv("STRAT_PASSIVE_SIZE",         "5"))
STRAT_PASSIVE_MIN_SPREAD   = float(os.getenv("STRAT_PASSIVE_MIN_SPREAD",   "0.02"))
STRAT_PASSIVE_REPRICE_BTC  = float(os.getenv("STRAT_PASSIVE_REPRICE_BTC",  "5.0"))
STRAT_PASSIVE_HEARTBEAT_SEC = int( os.getenv("STRAT_PASSIVE_HEARTBEAT_SEC", "2"))
STRAT_SNIPE_DELTA_USD      = float(os.getenv("STRAT_SNIPE_DELTA_USD",      "50.0"))
STRAT_SNIPE_STREAK_SEC     = int(  os.getenv("STRAT_SNIPE_STREAK_SEC",     "10"))
STRAT_SNIPE_AVG_DEV_USD    = float(os.getenv("STRAT_SNIPE_AVG_DEV_USD",    "5.0"))
STRAT_SNIPE_AVG_DELTA_USD  = float(os.getenv("STRAT_SNIPE_AVG_DELTA_USD",  "10.0"))
STRAT_SNIPE_BUFFER_CENTS   = int(  os.getenv("STRAT_SNIPE_BUFFER_CENTS",   "1"))
STRAT_SNIPE_SIZE           = int(  os.getenv("STRAT_SNIPE_SIZE",           "5"))
STRAT_TP_CENTS             = int(  os.getenv("STRAT_TP_CENTS",             "7"))
STRAT_STOP_BID_DROP_CENTS  = int(  os.getenv("STRAT_STOP_BID_DROP_CENTS",  "5"))
STRAT_STOP_DELTA_REVERSE_USD = float(os.getenv("STRAT_STOP_DELTA_REVERSE_USD", "20.0"))
```

Then extend the existing try/except for `py_clob_client_v2` to also import `OrderArgs` and `OrderType`:

```python
# ── Optional CLOB client (read-only consumers only) ───────────────────────────
try:
    from py_clob_client_v2 import (
        ClobClient,
        AssetType,
        BalanceAllowanceParams,
        OpenOrderParams,
        OrderArgs,
        OrderType,
    )
    CLOB_OK = True
except ImportError:
    CLOB_OK = False
    ClobClient = None           # type: ignore[assignment,misc]
    AssetType = BalanceAllowanceParams = None  # type: ignore[assignment,misc]
    OpenOrderParams = None      # type: ignore[assignment,misc]
    OrderArgs = OrderType = None  # type: ignore[assignment,misc]
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_config_strategy.py -v
```

Expected: all 3 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add config.py tests/test_config_strategy.py
git commit -m "feat(config): add STRAT_* env vars + OrderArgs/OrderType reexport

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 2: strategy_signals.py — pure decision functions

**Files:**
- Create: `strategy_signals.py`
- Test: `tests/test_strategy_signals.py`

- [ ] **Step 1: Write the failing tests**

Create `tests/test_strategy_signals.py`:

```python
"""Boundary tests for strategy_signals (pure functions)."""
import pytest

from strategy_signals import (
    Side,
    should_quote_passive,
    should_snipe,
    should_stop,
    compute_ladder_prices,
    compute_snipe_limit,
    compute_tp_price,
    compute_stop_chain,
)


# Defaults shared across the snipe-trigger tests below.
SNIPE_DEFAULTS = dict(
    btc_avg10=50100.0, target=50000.0, btc_price=50060.0,
    ask=0.60, t_remaining=120.0, streak_above_50=15.0,
    has_position=False,
    no_trade_delta=10.0, max_share_price=0.90, min_t_remaining=30,
    snipe_delta=50.0, snipe_streak=10.0,
    snipe_avg_dev=5.0, snipe_avg_delta=10.0,
)


# ── should_quote_passive ─────────────────────────────────────────────────────
@pytest.mark.parametrize("delta,expected", [
    (19.9, False),   # below threshold
    (20.0, True),    # exactly at
    (20.1, True),    # above
])
def test_passive_delta_boundary(delta, expected):
    assert should_quote_passive(
        side=Side.UP, delta=delta, t_remaining=120.0,
        ask=0.50, spread=0.03, has_position=False,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is expected


@pytest.mark.parametrize("t,expected", [
    (29.9, False),
    (30.0, True),
    (270.0, True),
    (270.1, False),
])
def test_passive_t_window(t, expected):
    assert should_quote_passive(
        side=Side.UP, delta=25.0, t_remaining=t,
        ask=0.50, spread=0.03, has_position=False,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is expected


def test_passive_no_trade_zone():
    assert should_quote_passive(
        side=Side.UP, delta=9.9, t_remaining=120.0,
        ask=0.50, spread=0.03, has_position=False,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is False


def test_passive_spread_too_tight():
    assert should_quote_passive(
        side=Side.UP, delta=25.0, t_remaining=120.0,
        ask=0.50, spread=0.01, has_position=False,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is False


def test_passive_ask_too_high():
    assert should_quote_passive(
        side=Side.UP, delta=25.0, t_remaining=120.0,
        ask=0.91, spread=0.03, has_position=False,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is False


def test_passive_has_position_blocks():
    assert should_quote_passive(
        side=Side.UP, delta=25.0, t_remaining=120.0,
        ask=0.50, spread=0.03, has_position=True,
        no_trade_delta=10.0, passive_delta=20.0,
        min_t_remaining=30, max_t_remaining=270,
        max_share_price=0.90, min_spread=0.02,
    ) is False


# ── should_snipe (the OR-of-two-triggers rule) ───────────────────────────────
def test_snipe_big_move_streak_under_threshold():
    assert should_snipe(side=Side.UP, delta=60.0, **{**SNIPE_DEFAULTS, "streak_above_50": 9.9}) is False


def test_snipe_big_move_streak_exactly_at():
    assert should_snipe(side=Side.UP, delta=60.0, **{**SNIPE_DEFAULTS, "streak_above_50": 10.0}) is True


def test_snipe_avg_divergence_alone_fires():
    # Δ below 50 so the streak path can't trigger; the avg-divergence path must.
    args = {**SNIPE_DEFAULTS, "btc_avg10": 50015.0, "btc_price": 50025.0,
            "streak_above_50": 0.0}
    assert should_snipe(side=Side.UP, delta=20.0, **args) is True


def test_snipe_neither_path_fires_at_low_delta():
    args = {**SNIPE_DEFAULTS, "btc_avg10": 50000.0, "btc_price": 50002.0,
            "streak_above_50": 0.0}
    assert should_snipe(side=Side.UP, delta=15.0, **args) is False


def test_snipe_blocked_by_position():
    assert should_snipe(side=Side.UP, delta=60.0,
                       **{**SNIPE_DEFAULTS, "has_position": True}) is False


def test_snipe_blocked_by_low_t_remaining():
    assert should_snipe(side=Side.UP, delta=60.0,
                       **{**SNIPE_DEFAULTS, "t_remaining": 29.9}) is False


def test_snipe_blocked_by_high_ask():
    assert should_snipe(side=Side.UP, delta=60.0,
                       **{**SNIPE_DEFAULTS, "ask": 0.91}) is False


# ── should_stop ──────────────────────────────────────────────────────────────
def test_stop_on_delta_reversal():
    # Bought UP at Δ=+25, BTC dropped to Δ=+4 → reversal of 21, exceeds 20.
    assert should_stop(side=Side.UP, fill_delta=25.0, current_delta=4.0,
                       fill_bid=0.55, current_bid=0.54, t_remaining=120.0,
                       stop_bid_drop=0.05, stop_delta_reverse=20.0,
                       min_t_remaining=30) is True


def test_stop_on_bid_drop():
    assert should_stop(side=Side.UP, fill_delta=25.0, current_delta=25.0,
                       fill_bid=0.55, current_bid=0.49, t_remaining=120.0,
                       stop_bid_drop=0.05, stop_delta_reverse=20.0,
                       min_t_remaining=30) is True


def test_stop_on_low_t_remaining():
    assert should_stop(side=Side.UP, fill_delta=25.0, current_delta=25.0,
                       fill_bid=0.55, current_bid=0.55, t_remaining=29.9,
                       stop_bid_drop=0.05, stop_delta_reverse=20.0,
                       min_t_remaining=30) is True


def test_stop_no_trigger():
    assert should_stop(side=Side.UP, fill_delta=25.0, current_delta=25.0,
                       fill_bid=0.55, current_bid=0.55, t_remaining=120.0,
                       stop_bid_drop=0.05, stop_delta_reverse=20.0,
                       min_t_remaining=30) is False


# ── Pricing helpers ──────────────────────────────────────────────────────────
def test_compute_ladder_prices_normal_spread():
    assert compute_ladder_prices(best_bid=0.50, best_ask=0.55, min_spread=0.02) == (0.51, 0.50)


def test_compute_ladder_prices_tight_spread_skipped():
    assert compute_ladder_prices(best_bid=0.50, best_ask=0.51, min_spread=0.02) is None


def test_compute_ladder_prices_exactly_at_min_spread():
    assert compute_ladder_prices(best_bid=0.50, best_ask=0.52, min_spread=0.02) == (0.51, 0.50)


def test_compute_snipe_limit_default_buffer():
    assert compute_snipe_limit(best_ask=0.60, buffer_cents=1) == pytest.approx(0.61)


def test_compute_tp_price():
    assert compute_tp_price(fill_price=0.55, profit_cents=7) == pytest.approx(0.62)


def test_compute_stop_chain():
    chain = compute_stop_chain(best_bid=0.50)
    assert chain == pytest.approx([0.49, 0.48])
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_signals.py -v
```

Expected: FAIL with `ModuleNotFoundError: No module named 'strategy_signals'`.

- [ ] **Step 3: Implement `strategy_signals.py`**

Create `strategy_signals.py`:

```python
"""Pure decision functions for the hybrid limit-order strategy.

No state. No I/O. Inputs are primitives; outputs are primitives or simple tuples.
Each gate documented inline mirrors the design spec at
docs/superpowers/specs/2026-05-21-hybrid-limit-order-strategy-design.md.
"""
from __future__ import annotations

from enum import Enum
from typing import Optional


class Side(str, Enum):
    UP = "UP"
    DOWN = "DOWN"


def should_quote_passive(
    *,
    side: Side,
    delta: float,
    t_remaining: float,
    ask: float,
    spread: float,
    has_position: bool,
    no_trade_delta: float,
    passive_delta: float,
    min_t_remaining: int,
    max_t_remaining: int,
    max_share_price: float,
    min_spread: float,
) -> bool:
    if has_position:
        return False
    if abs(delta) < no_trade_delta:
        return False
    if delta < passive_delta:
        return False
    if t_remaining < min_t_remaining or t_remaining > max_t_remaining:
        return False
    if ask > max_share_price:
        return False
    if spread < min_spread:
        return False
    return True


def should_snipe(
    *,
    side: Side,
    delta: float,
    btc_avg10: float,
    target: float,
    btc_price: float,
    ask: float,
    t_remaining: float,
    streak_above_50: float,
    has_position: bool,
    no_trade_delta: float,
    max_share_price: float,
    min_t_remaining: int,
    snipe_delta: float,
    snipe_streak: float,
    snipe_avg_dev: float,
    snipe_avg_delta: float,
) -> bool:
    if has_position:
        return False
    if abs(delta) < no_trade_delta:
        return False
    if t_remaining < min_t_remaining:
        return False
    if ask > max_share_price:
        return False

    big_move = (delta >= snipe_delta) and (streak_above_50 >= snipe_streak)
    avg_above_target = (btc_avg10 - target) >= snipe_avg_delta
    price_above_avg = (btc_price - btc_avg10) >= snipe_avg_dev
    divergence = avg_above_target and price_above_avg

    return big_move or divergence


def should_stop(
    *,
    side: Side,
    fill_delta: float,
    current_delta: float,
    fill_bid: float,
    current_bid: float,
    t_remaining: float,
    stop_bid_drop: float,
    stop_delta_reverse: float,
    min_t_remaining: int,
) -> bool:
    if t_remaining < min_t_remaining:
        return True
    if (fill_bid - current_bid) >= stop_bid_drop:
        return True
    if (fill_delta - current_delta) >= stop_delta_reverse:
        return True
    return False


def compute_ladder_prices(
    *, best_bid: float, best_ask: float, min_spread: float
) -> Optional[tuple[float, float]]:
    if (best_ask - best_bid) < min_spread:
        return None
    l1 = round(best_bid + 0.01, 2)
    l2 = round(best_bid, 2)
    return (l1, l2)


def compute_snipe_limit(*, best_ask: float, buffer_cents: int) -> float:
    return round(best_ask + buffer_cents / 100.0, 2)


def compute_tp_price(*, fill_price: float, profit_cents: int) -> float:
    return round(fill_price + profit_cents / 100.0, 2)


def compute_stop_chain(*, best_bid: float) -> list[float]:
    return [round(best_bid - 0.01, 2), round(best_bid - 0.02, 2)]
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_strategy_signals.py -v
```

Expected: all tests PASS in < 1s.

- [ ] **Step 5: Commit**

```bash
git add strategy_signals.py tests/test_strategy_signals.py
git commit -m "feat(strategy): pure decision functions in strategy_signals.py

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 3: strategy_risk.py — DailyPnL, CircuitBreaker, KillSwitch, RiskEnvelope

**Files:**
- Create: `strategy_risk.py`
- Test: `tests/test_strategy_risk.py`

- [ ] **Step 1: Write the failing tests**

Create `tests/test_strategy_risk.py`:

```python
"""Stateful component tests for the strategy risk envelope."""
from datetime import date

import pytest

from strategy_risk import (
    DailyPnL,
    CircuitBreaker,
    KillSwitch,
    RiskEnvelope,
)
from strategy_signals import Side


# ── DailyPnL ─────────────────────────────────────────────────────────────────
def test_daily_pnl_below_threshold():
    p = DailyPnL(kill_threshold=-10.0, today_fn=lambda: date(2026, 5, 21))
    p.record(-3.0)
    assert p.total() == pytest.approx(-3.0)
    assert not p.breached()


def test_daily_pnl_kill_is_sticky_until_rollover():
    today = [date(2026, 5, 21)]
    p = DailyPnL(kill_threshold=-10.0, today_fn=lambda: today[0])
    p.record(-12.0)
    assert p.breached()
    p.record(+5.0)
    assert p.breached()
    today[0] = date(2026, 5, 22)
    assert not p.breached()
    assert p.total() == pytest.approx(0.0)


# ── CircuitBreaker ───────────────────────────────────────────────────────────
def test_circuit_breaker_does_not_trip_below_limit():
    cb = CircuitBreaker(limit=3, pause_sec=60, now_fn=lambda: 0.0)
    cb.record_loss(); cb.record_loss()
    assert not cb.tripped()


def test_circuit_breaker_trips_at_limit():
    now = [0.0]
    cb = CircuitBreaker(limit=3, pause_sec=60, now_fn=lambda: now[0])
    cb.record_loss(); cb.record_loss(); cb.record_loss()
    assert cb.tripped()


def test_circuit_breaker_resets_on_win():
    cb = CircuitBreaker(limit=3, pause_sec=60, now_fn=lambda: 0.0)
    cb.record_loss(); cb.record_loss()
    cb.record_win()
    cb.record_loss(); cb.record_loss()
    assert not cb.tripped()


def test_circuit_breaker_auto_releases_after_pause():
    now = [0.0]
    cb = CircuitBreaker(limit=2, pause_sec=60, now_fn=lambda: now[0])
    cb.record_loss(); cb.record_loss()
    assert cb.tripped()
    now[0] = 61.0
    assert not cb.tripped()


# ── KillSwitch ───────────────────────────────────────────────────────────────
def test_kill_switch_starts_off_when_env_off():
    ks = KillSwitch(env_value=False)
    assert not ks.active()


def test_kill_switch_starts_on_when_env_on():
    ks = KillSwitch(env_value=True)
    assert ks.active()


def test_kill_switch_toggle():
    ks = KillSwitch(env_value=False)
    ks.activate()
    assert ks.active()
    ks.deactivate()
    assert not ks.active()


# ── RiskEnvelope ─────────────────────────────────────────────────────────────
def _make_envelope(**overrides):
    defaults = dict(
        daily_kill_usd=10.0,
        consec_loss_limit=3,
        loss_pause_sec=60,
        max_trades_per_window=10,
        max_notional_usd=10.0,
        kill_env_value=False,
        now_fn=lambda: 0.0,
        today_fn=lambda: date(2026, 5, 21),
    )
    defaults.update(overrides)
    return RiskEnvelope(**defaults)


def test_envelope_blocks_on_kill():
    r = _make_envelope(kill_env_value=True)
    assert not r.can_enter(side=Side.UP, size=5, price=0.50)


def test_envelope_blocks_on_daily_pnl_breach():
    r = _make_envelope()
    r.record_realized_pnl(-12.0)
    assert not r.can_enter(side=Side.UP, size=5, price=0.50)


def test_envelope_blocks_on_circuit_breaker():
    r = _make_envelope()
    r.record_realized_pnl(-1.0); r.record_realized_pnl(-1.0); r.record_realized_pnl(-1.0)
    assert not r.can_enter(side=Side.UP, size=5, price=0.50)


def test_envelope_blocks_on_notional():
    r = _make_envelope()
    # 5 shares at $0.50 = $2.50; second entry of 11 shares at $0.50 = $5.50; together $8.
    # An entry pushing total notional above $10 must be blocked.
    r.note_pending_notional(7.0)
    assert not r.can_enter(side=Side.UP, size=10, price=0.50)


def test_envelope_blocks_on_trade_cap():
    r = _make_envelope(max_trades_per_window=2)
    r.record_entry(); r.record_entry()
    assert not r.can_enter(side=Side.UP, size=5, price=0.50)


def test_envelope_resets_trade_count_on_window():
    r = _make_envelope(max_trades_per_window=2)
    r.record_entry(); r.record_entry()
    r.on_market_rotation()
    assert r.can_enter(side=Side.UP, size=5, price=0.50)


def test_envelope_pass_through_when_clean():
    r = _make_envelope()
    assert r.can_enter(side=Side.UP, size=5, price=0.50)
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_risk.py -v
```

Expected: FAIL with `ModuleNotFoundError`.

- [ ] **Step 3: Implement `strategy_risk.py`**

Create `strategy_risk.py`:

```python
"""Risk envelope for the hybrid limit-order strategy.

Composes DailyPnL (sticky kill until UTC rollover), CircuitBreaker (consecutive
loss → time-bounded pause), KillSwitch (env var + manual toggle), and a
per-window trade counter. Time and date sources are injectable so tests stay
deterministic.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from typing import Callable

from strategy_signals import Side


class DailyPnL:
    """Tracks realized PnL per UTC day. Kill is sticky until rollover."""

    def __init__(self, *, kill_threshold: float, today_fn: Callable[[], date]):
        self._kill_threshold = kill_threshold
        self._today_fn = today_fn
        self._anchor_day = today_fn()
        self._total = 0.0
        self._kill_latched = False

    def _maybe_rollover(self) -> None:
        d = self._today_fn()
        if d != self._anchor_day:
            self._anchor_day = d
            self._total = 0.0
            self._kill_latched = False

    def record(self, pnl: float) -> None:
        self._maybe_rollover()
        self._total += pnl
        if self._total <= self._kill_threshold:
            self._kill_latched = True

    def total(self) -> float:
        self._maybe_rollover()
        return self._total

    def breached(self) -> bool:
        self._maybe_rollover()
        return self._kill_latched


class CircuitBreaker:
    """Trips after N consecutive losses; auto-releases after `pause_sec`."""

    def __init__(self, *, limit: int, pause_sec: int, now_fn: Callable[[], float]):
        self._limit = limit
        self._pause_sec = pause_sec
        self._now_fn = now_fn
        self._losses = 0
        self._tripped_at: float | None = None

    def record_loss(self) -> None:
        self._losses += 1
        if self._losses >= self._limit:
            self._tripped_at = self._now_fn()

    def record_win(self) -> None:
        self._losses = 0
        self._tripped_at = None

    def tripped(self) -> bool:
        if self._tripped_at is None:
            return False
        if self._now_fn() - self._tripped_at >= self._pause_sec:
            self._tripped_at = None
            self._losses = 0
            return False
        return True


class KillSwitch:
    """Env-var + manual toggle. Either source can activate."""

    def __init__(self, *, env_value: bool):
        self._active = bool(env_value)

    def active(self) -> bool:
        return self._active

    def activate(self) -> None:
        self._active = True

    def deactivate(self) -> None:
        self._active = False


@dataclass
class RiskEnvelope:
    daily_kill_usd: float
    consec_loss_limit: int
    loss_pause_sec: int
    max_trades_per_window: int
    max_notional_usd: float
    kill_env_value: bool
    now_fn: Callable[[], float]
    today_fn: Callable[[], date]

    _trades_this_window: int = field(default=0, init=False)
    _pending_notional: float = field(default=0.0, init=False)
    _open_notional: float = field(default=0.0, init=False)

    def __post_init__(self) -> None:
        # daily_kill_usd is given as positive magnitude → store as negative threshold
        threshold = -abs(self.daily_kill_usd)
        self.daily_pnl = DailyPnL(kill_threshold=threshold, today_fn=self.today_fn)
        self.cb = CircuitBreaker(
            limit=self.consec_loss_limit,
            pause_sec=self.loss_pause_sec,
            now_fn=self.now_fn,
        )
        self.kill = KillSwitch(env_value=self.kill_env_value)

    # ── Recording ─────────────────────────────────────────────────────────
    def record_realized_pnl(self, pnl: float) -> None:
        self.daily_pnl.record(pnl)
        if pnl < 0:
            self.cb.record_loss()
        elif pnl > 0:
            self.cb.record_win()

    def record_entry(self) -> None:
        self._trades_this_window += 1

    def on_market_rotation(self) -> None:
        self._trades_this_window = 0

    def note_pending_notional(self, usd: float) -> None:
        self._pending_notional = usd

    def note_open_notional(self, usd: float) -> None:
        self._open_notional = usd

    # ── Gating ────────────────────────────────────────────────────────────
    def can_enter(self, *, side: Side, size: float, price: float) -> bool:
        if self.kill.active():
            return False
        if self.daily_pnl.breached():
            return False
        if self.cb.tripped():
            return False
        if self._trades_this_window >= self.max_trades_per_window:
            return False
        prospective = self._pending_notional + self._open_notional + size * price
        if prospective > self.max_notional_usd:
            return False
        return True
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_strategy_risk.py -v
```

Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_risk.py tests/test_strategy_risk.py
git commit -m "feat(strategy): risk envelope (DailyPnL/CircuitBreaker/KillSwitch)

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 4: strategy_state.py — State enum + SideState + intent/resting dataclasses

**Files:**
- Create: `strategy_state.py`
- Test: `tests/test_strategy_state.py`

- [ ] **Step 1: Write the failing tests**

Create `tests/test_strategy_state.py`:

```python
"""Construction and defaults for strategy_state dataclasses."""
from strategy_state import State, SideState, OrderIntent, RestingOrder
from strategy_signals import Side


def test_state_enum_members():
    assert {s.name for s in State} == {
        "IDLE", "QUOTING", "SNIPING", "HAS_POSITION", "STOPPING", "COOLDOWN",
    }


def test_sidestate_defaults():
    ss = SideState(side=Side.UP)
    assert ss.side is Side.UP
    assert ss.state is State.IDLE
    assert ss.cooldown_until == 0.0
    assert ss.pending_orders == {}
    assert ss.resting_orders == {}
    assert ss.position_size == 0.0
    assert ss.fill_price == 0.0
    assert ss.fill_delta == 0.0
    assert ss.fill_ts == 0.0
    assert ss.last_quote_btc == 0.0
    assert ss.last_quote_bid == 0.0
    assert ss.snipe_streak_start == 0.0


def test_sidestate_is_idle_predicate():
    ss = SideState(side=Side.UP)
    assert ss.is_idle()
    ss.state = State.QUOTING
    assert not ss.is_idle()


def test_order_intent_dataclass():
    oi = OrderIntent(
        client_id="abc-123", token_id="0xtok", side="BUY",
        price=0.51, size=5.0, order_type="GTC", rung="L1",
    )
    assert oi.client_id == "abc-123"
    assert oi.cancelled is False


def test_resting_order_dataclass():
    ro = RestingOrder(
        order_id="ord-1", token_id="0xtok", side="BUY",
        price=0.51, size=5.0, order_type="GTC", role="L1",
    )
    assert ro.order_id == "ord-1"
    assert ro.role == "L1"
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_state.py -v
```

Expected: `ModuleNotFoundError`.

- [ ] **Step 3: Implement `strategy_state.py`**

Create `strategy_state.py`:

```python
"""State-machine dataclasses for the hybrid limit-order strategy."""
from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Literal

from strategy_signals import Side


class State(Enum):
    IDLE         = "IDLE"
    QUOTING      = "QUOTING"
    SNIPING      = "SNIPING"
    HAS_POSITION = "HAS_POSITION"
    STOPPING     = "STOPPING"
    COOLDOWN     = "COOLDOWN"


Role = Literal["L1", "L2", "SNIPE", "TP", "STOP"]


@dataclass
class OrderIntent:
    """An order we have submitted but not yet seen the ack for."""
    client_id:  str
    token_id:   str
    side:       str          # "BUY" / "SELL"
    price:      float
    size:       float
    order_type: str          # "GTC" / "FAK"
    rung:       Role
    cancelled:  bool = False


@dataclass
class RestingOrder:
    """An order Polymarket has acknowledged and is now resting on the book."""
    order_id:   str
    token_id:   str
    side:       str
    price:      float
    size:       float
    order_type: str
    role:       Role


@dataclass
class SideState:
    side:                Side
    state:               State              = State.IDLE
    cooldown_until:      float              = 0.0
    pending_orders:      dict[str, OrderIntent]  = field(default_factory=dict)
    resting_orders:      dict[str, RestingOrder] = field(default_factory=dict)
    position_size:       float              = 0.0
    fill_price:          float              = 0.0
    fill_delta:          float              = 0.0
    fill_ts:             float              = 0.0
    last_quote_btc:      float              = 0.0
    last_quote_bid:      float              = 0.0
    snipe_streak_start:  float              = 0.0
    stop_chain_idx:      int                = 0   # 0 = first FAK, 1 = second

    def is_idle(self) -> bool:
        return self.state is State.IDLE
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_strategy_state.py -v
```

Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_state.py tests/test_strategy_state.py
git commit -m "feat(strategy): state-machine dataclasses + State enum

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 5: strategy_orders.py — submit/cancel with paper-mode fallback

**Files:**
- Create: `strategy_orders.py`
- Test: `tests/test_strategy_orders.py`

> **Note on `py_clob_client_v2.OrderArgs`:** the SDK exposes `OrderArgs(price, size, side, token_id, fee_rate_bps=...)` and `OrderType.GTC` / `OrderType.FAK` (a.k.a. IOC). `create_and_post_order(order_args, order_type)` returns a dict with `success`, `orderID`, `makingAmount`, `takingAmount`, `status` fields. Before coding, verify the exact attribute names by running `python -c "from py_clob_client_v2 import OrderArgs, OrderType; import inspect; print(inspect.signature(OrderArgs.__init__)); print(list(OrderType))"`. Adjust the wrapper if the names diverge — the wrapper is the single point where SDK shape leaks into our code.

- [ ] **Step 1: Write the failing tests**

Create `tests/test_strategy_orders.py`:

```python
"""Tests for the order submission wrapper.

Live-SDK paths are covered indirectly: we verify the wrapper builds correct
OrderArgs and dispatches to the SDK's create_and_post_order. The full SDK
contract is tested separately (engine integration tests + manual paper run).
"""
from dataclasses import dataclass

import pytest

from strategy_orders import (
    FillResult,
    submit_fak,
    submit_gtc,
    cancel_order,
    cancel_all,
    SIDE_BUY,
    SIDE_SELL,
)


# ── Paper mode ───────────────────────────────────────────────────────────────
class _PaperBook:
    """Synthetic book used to drive paper-mode fill decisions in tests."""
    def __init__(self, best_bid: float, best_ask: float):
        self.best_bid = best_bid
        self.best_ask = best_ask


@pytest.mark.asyncio
async def test_paper_fak_buy_fills_when_limit_crosses_ask():
    book = _PaperBook(best_bid=0.50, best_ask=0.55)
    r = await submit_fak(client=None, token_id="t", side=SIDE_BUY,
                        price=0.56, size=5.0, paper=True, paper_book=book)
    assert isinstance(r, FillResult)
    assert r.filled_size == 5.0
    assert r.fill_price == pytest.approx(0.55)   # filled at the ask
    assert r.order_id


@pytest.mark.asyncio
async def test_paper_fak_buy_no_fill_when_limit_under_ask():
    book = _PaperBook(best_bid=0.50, best_ask=0.55)
    r = await submit_fak(client=None, token_id="t", side=SIDE_BUY,
                        price=0.54, size=5.0, paper=True, paper_book=book)
    assert r.filled_size == 0.0


@pytest.mark.asyncio
async def test_paper_fak_sell_fills_when_limit_crosses_bid():
    book = _PaperBook(best_bid=0.50, best_ask=0.55)
    r = await submit_fak(client=None, token_id="t", side=SIDE_SELL,
                        price=0.49, size=5.0, paper=True, paper_book=book)
    assert r.filled_size == 5.0
    assert r.fill_price == pytest.approx(0.50)


@pytest.mark.asyncio
async def test_paper_gtc_returns_client_id_and_rests():
    book = _PaperBook(best_bid=0.50, best_ask=0.55)
    oid = await submit_gtc(client=None, token_id="t", side=SIDE_BUY,
                          price=0.51, size=5.0, paper=True, paper_book=book)
    assert isinstance(oid, str)
    assert oid


# ── Live mode (with fake SDK) ────────────────────────────────────────────────
@dataclass
class _FakeArgs:
    price: float
    size: float
    side: str
    token_id: str


class _FakeOrderType:
    GTC = "GTC"
    FAK = "FAK"


class _FakeClient:
    """Records calls; returns canned success or failure."""
    def __init__(self, resp: dict | Exception):
        self.resp = resp
        self.calls: list[tuple] = []

    def create_and_post_order(self, args, order_type):
        self.calls.append((args, order_type))
        if isinstance(self.resp, Exception):
            raise self.resp
        return self.resp

    def cancel(self, order_id: str):
        self.calls.append(("cancel", order_id))
        return {"canceled": [order_id]}


@pytest.mark.asyncio
async def test_live_fak_filled_returns_result(monkeypatch):
    from strategy_orders import _build_order_args   # injected helper
    monkeypatch.setattr("strategy_orders.OrderArgs", _FakeArgs)
    monkeypatch.setattr("strategy_orders.OrderType", _FakeOrderType)
    client = _FakeClient(resp={
        "success": True, "orderID": "ord-1",
        "makingAmount": "5.0", "takingAmount": "2.75",
        "status": "matched",
    })
    r = await submit_fak(client=client, token_id="0xtok", side=SIDE_BUY,
                        price=0.56, size=5.0, paper=False)
    assert r.filled_size == pytest.approx(5.0)
    assert r.fill_price == pytest.approx(0.55)
    assert r.order_id == "ord-1"
    assert client.calls[0][1] == "FAK"


@pytest.mark.asyncio
async def test_live_fak_failure_returns_zero_fill(monkeypatch):
    monkeypatch.setattr("strategy_orders.OrderArgs", _FakeArgs)
    monkeypatch.setattr("strategy_orders.OrderType", _FakeOrderType)
    client = _FakeClient(resp=RuntimeError("status_code=429"))
    r = await submit_fak(client=client, token_id="0xtok", side=SIDE_BUY,
                        price=0.56, size=5.0, paper=False)
    assert r.filled_size == 0.0
    assert r.error is not None


@pytest.mark.asyncio
async def test_live_cancel_order(monkeypatch):
    client = _FakeClient(resp={"canceled": ["ord-1"]})
    ok = await cancel_order(client=client, order_id="ord-1", paper=False)
    assert ok is True
    assert client.calls == [("cancel", "ord-1")]


@pytest.mark.asyncio
async def test_paper_cancel_returns_true():
    ok = await cancel_order(client=None, order_id="x", paper=True)
    assert ok is True
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_orders.py -v
```

Expected: `ModuleNotFoundError`.

- [ ] **Step 3: Implement `strategy_orders.py`**

Create `strategy_orders.py`:

```python
"""Order submission wrapper for the hybrid limit-order strategy.

Single point of contact between strategy logic and `py_clob_client_v2`.
Paper mode synthesizes fills against a snapshot of the live book.
All SDK calls run in `asyncio.to_thread` because the SDK is sync.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from dataclasses import dataclass
from typing import Optional, Protocol

from config import OrderArgs, OrderType   # may be None when CLOB SDK is absent


SIDE_BUY  = "BUY"
SIDE_SELL = "SELL"


@dataclass
class FillResult:
    order_id:    str
    filled_size: float
    fill_price:  float
    status:      str
    error:       Optional[str] = None


class _BookView(Protocol):
    """Minimum interface the paper-mode fill simulator needs from a book."""
    best_bid: float
    best_ask: float


def _build_order_args(*, token_id: str, side: str, price: float, size: float):
    """Construct OrderArgs the SDK expects. Centralized so SDK shape leaks here only."""
    if OrderArgs is None:
        raise RuntimeError("py_clob_client_v2 not installed")
    return OrderArgs(
        price=price,
        size=size,
        side=side,
        token_id=token_id,
    )


def _paper_simulate(*, side: str, price: float, size: float,
                    book: _BookView) -> FillResult:
    """Simulate FAK behavior against a book snapshot."""
    if side == SIDE_BUY:
        # BUY crosses if our limit >= ask.
        if price >= book.best_ask and book.best_ask > 0:
            return FillResult(
                order_id=f"paper-{uuid.uuid4().hex[:10]}",
                filled_size=size,
                fill_price=book.best_ask,
                status="matched",
            )
    else:
        if price <= book.best_bid and book.best_bid > 0:
            return FillResult(
                order_id=f"paper-{uuid.uuid4().hex[:10]}",
                filled_size=size,
                fill_price=book.best_bid,
                status="matched",
            )
    return FillResult(
        order_id=f"paper-{uuid.uuid4().hex[:10]}",
        filled_size=0.0,
        fill_price=0.0,
        status="cancelled",
    )


async def submit_fak(*, client, token_id: str, side: str, price: float,
                     size: float, paper: bool = False,
                     paper_book: Optional[_BookView] = None) -> FillResult:
    if paper:
        if paper_book is None:
            raise ValueError("paper mode requires paper_book")
        return _paper_simulate(side=side, price=price, size=size, book=paper_book)

    def _call():
        args = _build_order_args(token_id=token_id, side=side, price=price, size=size)
        return client.create_and_post_order(args, OrderType.FAK)

    try:
        resp = await asyncio.to_thread(_call)
    except Exception as e:
        return FillResult(order_id="", filled_size=0.0, fill_price=0.0,
                          status="error", error=str(e))

    making = float(resp.get("makingAmount") or 0.0)
    taking = float(resp.get("takingAmount") or 0.0)
    if side == SIDE_BUY:
        filled_size = making
        fill_price  = (taking / making) if making else 0.0
    else:
        filled_size = taking
        fill_price  = (making / taking) if taking else 0.0
    return FillResult(
        order_id=str(resp.get("orderID") or ""),
        filled_size=filled_size,
        fill_price=fill_price,
        status=str(resp.get("status") or ""),
    )


async def submit_gtc(*, client, token_id: str, side: str, price: float,
                     size: float, paper: bool = False,
                     paper_book: Optional[_BookView] = None) -> str:
    """Returns the order_id on success, empty string on failure."""
    if paper:
        return f"paper-{uuid.uuid4().hex[:10]}"

    def _call():
        args = _build_order_args(token_id=token_id, side=side, price=price, size=size)
        return client.create_and_post_order(args, OrderType.GTC)

    try:
        resp = await asyncio.to_thread(_call)
    except Exception:
        return ""

    return str(resp.get("orderID") or "")


async def cancel_order(*, client, order_id: str, paper: bool = False) -> bool:
    if paper:
        return True
    try:
        await asyncio.to_thread(client.cancel, order_id)
        return True
    except Exception:
        return False


async def cancel_all(*, client, token_id: str, paper: bool = False) -> int:
    if paper:
        return 0
    try:
        resp = await asyncio.to_thread(client.cancel_market_orders, token_id)
        return len((resp or {}).get("canceled", []))
    except Exception:
        return 0
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_strategy_orders.py -v
```

Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_orders.py tests/test_strategy_orders.py
git commit -m "feat(strategy): order wrapper + paper-mode fill simulator

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 6: strategy.py — orchestrator skeleton + IDLE/QUOTING/SNIPING

**Files:**
- Create: `strategy.py`
- Test: `tests/test_strategy_orchestrator.py`

This task implements the first half of the state machine (entries). Task 7 adds the exit half.

- [ ] **Step 1: Write the failing tests (entries-only subset)**

Create `tests/test_strategy_orchestrator.py`:

```python
"""State-machine tests for the strategy orchestrator (mocked I/O)."""
from datetime import date
from typing import Any
from unittest.mock import AsyncMock

import pytest

from strategy import Strategy, StrategyConfig
from strategy_signals import Side
from strategy_state import State
from strategy_orders import FillResult


# ── Fake engine surface (the minimum the orchestrator reads) ─────────────────
class FakeEngineState:
    def __init__(self):
        self.btc_price = 50100.0
        self.target_price = 50000.0
        self.market = type("M", (), {
            "up_token": "0xUP", "down_token": "0xDOWN",
            "end_ts": 0.0, "slug": "btc-updown-5m-0",
        })()
        # bids/asks dicts mirror the engine's price→size maps
        self.up_bids = {0.50: 100.0}
        self.up_asks = {0.55: 100.0}
        self.down_bids = {0.45: 100.0}
        self.down_asks = {0.50: 100.0}


class FakeEngine:
    def __init__(self):
        self.state = FakeEngineState()
        self.logs: list[tuple[str, str, str]] = []

    def log(self, source: str, msg: str, level: str = "info") -> None:
        self.logs.append((source, msg, level))

    def broadcast(self, ev: dict) -> None:
        pass


def _make_strategy(monkeypatch, *, t_remaining=120.0,
                  btc=50100.0, target=50000.0,
                  paper=True) -> tuple[Strategy, FakeEngine, dict]:
    """Construct a Strategy wired against fake engine + recording order layer."""
    engine = FakeEngine()
    engine.state.btc_price = btc
    engine.state.target_price = target

    # Fake out time + remaining-seconds calculation
    now = [1_700_000_000.0]
    monkeypatch.setattr("strategy.time.time", lambda: now[0])
    monkeypatch.setattr("strategy._seconds_remaining",
                       lambda end_ts: t_remaining)

    # Record submit_* / cancel_* calls
    recorded: dict[str, list[Any]] = {"fak": [], "gtc": [], "cancel": []}

    async def fake_fak(**kw):
        recorded["fak"].append(kw)
        # Default: no fill
        return FillResult(order_id="snipe-1", filled_size=0.0,
                          fill_price=0.0, status="cancelled")

    async def fake_gtc(**kw):
        recorded["gtc"].append(kw)
        return f"gtc-{len(recorded['gtc'])}"

    async def fake_cancel(**kw):
        recorded["cancel"].append(kw)
        return True

    monkeypatch.setattr("strategy.submit_fak", fake_fak)
    monkeypatch.setattr("strategy.submit_gtc", fake_gtc)
    monkeypatch.setattr("strategy.cancel_order", fake_cancel)

    cfg = StrategyConfig.from_defaults()
    cfg.paper = paper
    s = Strategy(engine=engine, cfg=cfg, today_fn=lambda: date(2026, 5, 21),
                 now_fn=lambda: now[0])
    return s, engine, recorded


# ── Tests ────────────────────────────────────────────────────────────────────
@pytest.mark.asyncio
async def test_idle_to_quoting_on_passive_trigger(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    # Δ = +25, T = 120, ask = 0.55, spread = 0.05 → should quote UP
    await s.on_btc_tick(50025.0)
    assert s.up.state is State.QUOTING
    assert len(rec["gtc"]) == 2
    prices = sorted(c["price"] for c in rec["gtc"])
    assert prices == [0.50, 0.51]   # L2 then L1
    assert all(c["size"] == 5 for c in rec["gtc"])
    assert all(c["side"] == "BUY" for c in rec["gtc"])


@pytest.mark.asyncio
async def test_idle_to_sniping_on_big_move(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50060.0, target=50000.0)
    # Δ = +60 — need streak ≥ 10s
    # First tick starts the streak.
    await s.on_btc_tick(50060.0)
    assert s.up.state is State.IDLE
    # Advance the streak by 11 seconds simulated.
    s.up.snipe_streak_start = -11.0  # in seconds before the current monotonic
    s._now_fn = lambda: 0.0
    await s.on_btc_tick(50060.0)
    assert s.up.state in (State.SNIPING, State.IDLE)  # depending on FAK ack
    assert len(rec["fak"]) == 1
    assert rec["fak"][0]["price"] == pytest.approx(0.56)   # ask 0.55 + 0.01
    assert rec["fak"][0]["size"] == 5


@pytest.mark.asyncio
async def test_snipe_fak_no_fill_returns_to_idle(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50060.0, target=50000.0)
    s.up.snipe_streak_start = -11.0
    s._now_fn = lambda: 0.0
    await s.on_btc_tick(50060.0)
    # Our fake_fak returns no-fill by default
    assert s.up.state is State.IDLE
    # No cooldown on a no-fill snipe per spec
    assert s.up.cooldown_until == 0.0


@pytest.mark.asyncio
async def test_quoting_cancels_on_delta_drop(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    assert s.up.state is State.QUOTING
    # Move BTC so Δ collapses below the passive threshold
    eng.state.btc_price = 50015.0
    await s.on_btc_tick(50015.0)
    assert s.up.state is State.IDLE
    assert len(rec["cancel"]) == 2   # both rungs cancelled


@pytest.mark.asyncio
async def test_quoting_reprices_on_btc_move_threshold(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    assert len(rec["gtc"]) == 2
    # Move BTC by exactly 5 → reprice trigger
    eng.state.btc_price = 50030.0
    await s.on_btc_tick(50030.0)
    assert len(rec["cancel"]) == 2          # old rungs cancelled
    assert len(rec["gtc"]) == 4            # new rungs posted
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_orchestrator.py -v
```

Expected: `ModuleNotFoundError`.

- [ ] **Step 3: Implement `strategy.py`**

Create `strategy.py`:

```python
"""Hybrid limit-order strategy orchestrator.

Subscribes to engine pub/sub events and drives one state machine per side
(UP/DOWN). Pure decision logic lives in strategy_signals; persistent state
in strategy_state; risk gating in strategy_risk; order I/O in strategy_orders.
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Callable, Optional

import config
import strategy_signals
from strategy_signals import (
    Side,
    should_quote_passive,
    should_snipe,
    should_stop,
    compute_ladder_prices,
    compute_snipe_limit,
    compute_tp_price,
    compute_stop_chain,
)
from strategy_orders import (
    submit_fak,
    submit_gtc,
    cancel_order,
    SIDE_BUY,
    SIDE_SELL,
    FillResult,
)
from strategy_risk import RiskEnvelope
from strategy_state import (
    State,
    SideState,
    OrderIntent,
    RestingOrder,
)


def _seconds_remaining(end_ts: float) -> float:
    return max(0.0, end_ts - time.time())


@dataclass
class StrategyConfig:
    enabled:                bool
    paper:                  bool
    kill_env:               bool
    daily_kill_usd:         float
    consec_loss_limit:      int
    loss_pause_sec:         int
    cooldown_sec:           int
    max_trades_per_window:  int
    max_notional_usd:       float
    no_trade_delta:         float
    max_share_price:        float
    min_t_remaining:        int
    hard_flatten_sec:       int
    passive_delta:          float
    passive_size:           int
    passive_min_spread:     float
    passive_reprice_btc:    float
    passive_heartbeat_sec:  int
    snipe_delta:            float
    snipe_streak:           int
    snipe_avg_dev:          float
    snipe_avg_delta:        float
    snipe_buffer_cents:     int
    snipe_size:             int
    tp_cents:               int
    stop_bid_drop_cents:    int
    stop_delta_reverse:     float
    max_t_remaining:        int = 270

    @classmethod
    def from_defaults(cls) -> "StrategyConfig":
        return cls(
            enabled=config.STRAT_ENABLED,
            paper=config.STRAT_PAPER_MODE,
            kill_env=config.STRAT_KILL,
            daily_kill_usd=config.STRAT_DAILY_KILL_USD,
            consec_loss_limit=config.STRAT_CONSEC_LOSS_LIMIT,
            loss_pause_sec=config.STRAT_LOSS_PAUSE_SEC,
            cooldown_sec=config.STRAT_COOLDOWN_SEC,
            max_trades_per_window=config.STRAT_MAX_TRADES_PER_WINDOW,
            max_notional_usd=config.STRAT_MAX_NOTIONAL_USD,
            no_trade_delta=config.STRAT_NO_TRADE_DELTA_USD,
            max_share_price=config.STRAT_MAX_SHARE_PRICE,
            min_t_remaining=config.STRAT_MIN_T_REMAINING_SEC,
            hard_flatten_sec=config.STRAT_HARD_FLATTEN_SEC,
            passive_delta=config.STRAT_PASSIVE_DELTA_USD,
            passive_size=config.STRAT_PASSIVE_SIZE,
            passive_min_spread=config.STRAT_PASSIVE_MIN_SPREAD,
            passive_reprice_btc=config.STRAT_PASSIVE_REPRICE_BTC,
            passive_heartbeat_sec=config.STRAT_PASSIVE_HEARTBEAT_SEC,
            snipe_delta=config.STRAT_SNIPE_DELTA_USD,
            snipe_streak=config.STRAT_SNIPE_STREAK_SEC,
            snipe_avg_dev=config.STRAT_SNIPE_AVG_DEV_USD,
            snipe_avg_delta=config.STRAT_SNIPE_AVG_DELTA_USD,
            snipe_buffer_cents=config.STRAT_SNIPE_BUFFER_CENTS,
            snipe_size=config.STRAT_SNIPE_SIZE,
            tp_cents=config.STRAT_TP_CENTS,
            stop_bid_drop_cents=config.STRAT_STOP_BID_DROP_CENTS,
            stop_delta_reverse=config.STRAT_STOP_DELTA_REVERSE_USD,
        )


class _PaperBook:
    """Snapshot wrapper that submit_fak's paper-mode can read."""
    def __init__(self, best_bid: float, best_ask: float):
        self.best_bid = best_bid
        self.best_ask = best_ask


class Strategy:
    def __init__(self, *, engine, cfg: StrategyConfig,
                 today_fn: Callable[[], date] = lambda: datetime.now(timezone.utc).date(),
                 now_fn: Callable[[], float] = time.time):
        self.engine = engine
        self.cfg = cfg
        self._now_fn = now_fn
        self.up   = SideState(side=Side.UP)
        self.down = SideState(side=Side.DOWN)
        self.risk = RiskEnvelope(
            daily_kill_usd=cfg.daily_kill_usd,
            consec_loss_limit=cfg.consec_loss_limit,
            loss_pause_sec=cfg.loss_pause_sec,
            max_trades_per_window=cfg.max_trades_per_window,
            max_notional_usd=cfg.max_notional_usd,
            kill_env_value=cfg.kill_env,
            now_fn=now_fn,
            today_fn=today_fn,
        )
        self._btc_history: list[float] = []   # last 10 ticks for snipe-avg path
        self._last_tick_ts: float = 0.0

    # ── Helpers ───────────────────────────────────────────────────────────
    def _best(self, side: Side) -> tuple[float, float]:
        s = self.engine.state
        if side is Side.UP:
            bids, asks = s.up_bids, s.up_asks
        else:
            bids, asks = s.down_bids, s.down_asks
        bb = max(bids.keys()) if bids else 0.0
        ba = min(asks.keys()) if asks else 0.0
        return bb, ba

    def _delta(self, side: Side, btc: float) -> float:
        target = self.engine.state.target_price
        if not target:
            return 0.0
        return (btc - target) if side is Side.UP else (target - btc)

    def _t_remaining(self) -> float:
        m = self.engine.state.market
        if not m:
            return 0.0
        return _seconds_remaining(m.end_ts)

    def _update_btc_history(self, btc: float) -> None:
        self._btc_history.append(btc)
        if len(self._btc_history) > 10:
            self._btc_history.pop(0)

    def _btc_avg10(self) -> float:
        if not self._btc_history:
            return 0.0
        return sum(self._btc_history) / len(self._btc_history)

    def _ss(self, side: Side) -> SideState:
        return self.up if side is Side.UP else self.down

    def _token_for(self, side: Side) -> str:
        m = self.engine.state.market
        return m.up_token if side is Side.UP else m.down_token

    # ── Event handlers ────────────────────────────────────────────────────
    async def on_btc_tick(self, price: float) -> None:
        if not self.cfg.enabled:
            return
        if not self.engine.state.market or not self.engine.state.target_price:
            return
        self._update_btc_history(price)
        self._last_tick_ts = self._now_fn()
        await self._tick_side(self.up, price)
        await self._tick_side(self.down, price)

    async def on_market_rotation(self) -> None:
        self.risk.on_market_rotation()
        await self._reset_side(self.up)
        await self._reset_side(self.down)

    async def _reset_side(self, ss: SideState) -> None:
        for oid in list(ss.resting_orders.keys()):
            await cancel_order(client=self.engine._clob, order_id=oid,
                              paper=self.cfg.paper)
        ss.resting_orders.clear()
        ss.pending_orders.clear()
        ss.state = State.IDLE
        ss.position_size = 0.0
        ss.fill_price = 0.0
        ss.fill_delta = 0.0
        ss.snipe_streak_start = 0.0
        ss.stop_chain_idx = 0

    # ── State machine tick (entries only — exits land in Task 7) ──────────
    async def _tick_side(self, ss: SideState, btc: float) -> None:
        delta = self._delta(ss.side, btc)
        bb, ba = self._best(ss.side)
        t_rem = self._t_remaining()

        # Cooldown release
        if ss.state is State.COOLDOWN and self._now_fn() >= ss.cooldown_until:
            ss.state = State.IDLE

        if ss.state is State.IDLE:
            # 1) Try snipe first (higher priority on big moves).
            #    Track Δ≥50 streak start.
            if delta >= self.cfg.snipe_delta:
                if ss.snipe_streak_start == 0.0:
                    ss.snipe_streak_start = self._now_fn()
            else:
                ss.snipe_streak_start = 0.0
            streak = (self._now_fn() - ss.snipe_streak_start
                     if ss.snipe_streak_start else 0.0)

            if should_snipe(
                side=ss.side, delta=delta,
                btc_avg10=self._btc_avg10(), target=self.engine.state.target_price,
                btc_price=btc, ask=ba, t_remaining=t_rem,
                streak_above_50=streak, has_position=ss.position_size > 0,
                no_trade_delta=self.cfg.no_trade_delta,
                max_share_price=self.cfg.max_share_price,
                min_t_remaining=self.cfg.min_t_remaining,
                snipe_delta=self.cfg.snipe_delta,
                snipe_streak=self.cfg.snipe_streak,
                snipe_avg_dev=self.cfg.snipe_avg_dev,
                snipe_avg_delta=self.cfg.snipe_avg_delta,
            ) and self.risk.can_enter(side=ss.side, size=self.cfg.snipe_size, price=ba):
                await self._enter_snipe(ss, ba)
                return

            # 2) Try passive ladder.
            spread = ba - bb
            if should_quote_passive(
                side=ss.side, delta=delta, t_remaining=t_rem,
                ask=ba, spread=spread, has_position=ss.position_size > 0,
                no_trade_delta=self.cfg.no_trade_delta,
                passive_delta=self.cfg.passive_delta,
                min_t_remaining=self.cfg.min_t_remaining,
                max_t_remaining=self.cfg.max_t_remaining,
                max_share_price=self.cfg.max_share_price,
                min_spread=self.cfg.passive_min_spread,
            ) and self.risk.can_enter(side=ss.side,
                                       size=self.cfg.passive_size * 2,
                                       price=bb + 0.01):
                await self._enter_quoting(ss, bb, ba, btc)
            return

        if ss.state is State.QUOTING:
            await self._maybe_reprice_or_cancel(ss, bb, ba, btc, delta, t_rem)
            return

    # ── Entry actions ─────────────────────────────────────────────────────
    async def _enter_snipe(self, ss: SideState, ask: float) -> None:
        limit = compute_snipe_limit(best_ask=ask,
                                    buffer_cents=self.cfg.snipe_buffer_cents)
        ss.state = State.SNIPING
        self.risk.record_entry()
        book = _PaperBook(best_bid=max(self.engine.state.up_bids.keys(),
                                       default=0.0)
                          if ss.side is Side.UP else
                          max(self.engine.state.down_bids.keys(), default=0.0),
                          best_ask=ask)
        r: FillResult = await submit_fak(
            client=self.engine._clob, token_id=self._token_for(ss.side),
            side=SIDE_BUY, price=limit, size=self.cfg.snipe_size,
            paper=self.cfg.paper, paper_book=book,
        )
        if r.filled_size > 0:
            ss.position_size = r.filled_size
            ss.fill_price = r.fill_price
            ss.fill_delta = self._delta(ss.side, self.engine.state.btc_price)
            ss.fill_ts = self._now_fn()
            ss.state = State.HAS_POSITION    # Task 7 will post the TP here
            self.engine.log("strategy",
                f"SNIPE {ss.side.value} filled {r.filled_size}@{r.fill_price:.3f}")
        else:
            ss.state = State.IDLE            # no cooldown on no-fill snipe

    async def _enter_quoting(self, ss: SideState, bb: float, ba: float, btc: float) -> None:
        ladder = compute_ladder_prices(best_bid=bb, best_ask=ba,
                                       min_spread=self.cfg.passive_min_spread)
        if ladder is None:
            return
        l1, l2 = ladder
        ss.state = State.QUOTING
        ss.last_quote_btc = btc
        ss.last_quote_bid = bb
        self.risk.record_entry()
        # Post L2 first (deeper, less likely to fill) then L1 (front of book).
        for price, role in ((l2, "L2"), (l1, "L1")):
            oid = await submit_gtc(
                client=self.engine._clob, token_id=self._token_for(ss.side),
                side=SIDE_BUY, price=price, size=self.cfg.passive_size,
                paper=self.cfg.paper, paper_book=_PaperBook(bb, ba),
            )
            if oid:
                ss.resting_orders[oid] = RestingOrder(
                    order_id=oid, token_id=self._token_for(ss.side),
                    side=SIDE_BUY, price=price, size=self.cfg.passive_size,
                    order_type="GTC", role=role,
                )
        self.engine.log("strategy",
            f"QUOTE {ss.side.value} L1=${l1:.2f} L2=${l2:.2f}")

    async def _maybe_reprice_or_cancel(self, ss: SideState, bb: float, ba: float,
                                       btc: float, delta: float,
                                       t_rem: float) -> None:
        # Trigger lapse → cancel all and go IDLE.
        spread = ba - bb
        if not should_quote_passive(
            side=ss.side, delta=delta, t_remaining=t_rem,
            ask=ba, spread=spread, has_position=False,
            no_trade_delta=self.cfg.no_trade_delta,
            passive_delta=self.cfg.passive_delta,
            min_t_remaining=self.cfg.min_t_remaining,
            max_t_remaining=self.cfg.max_t_remaining,
            max_share_price=self.cfg.max_share_price,
            min_spread=self.cfg.passive_min_spread,
        ):
            await self._cancel_all_resting(ss)
            ss.state = State.IDLE
            return
        # Reprice triggers
        btc_moved = abs(btc - ss.last_quote_btc) >= self.cfg.passive_reprice_btc
        bid_moved = abs(bb - ss.last_quote_bid) >= 0.01
        if btc_moved or bid_moved:
            await self._cancel_all_resting(ss)
            await self._enter_quoting(ss, bb, ba, btc)

    async def _cancel_all_resting(self, ss: SideState) -> None:
        for oid in list(ss.resting_orders.keys()):
            await cancel_order(client=self.engine._clob, order_id=oid,
                              paper=self.cfg.paper)
        ss.resting_orders.clear()
```

- [ ] **Step 4: Run tests**

```bash
pytest tests/test_strategy_orchestrator.py -v
```

Expected: the 5 entries-only tests PASS. (Exit tests come in Task 7.)

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy_orchestrator.py
git commit -m "feat(strategy): orchestrator IDLE→QUOTING/SNIPING transitions

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 7: strategy.py — exits (HAS_POSITION / STOPPING / COOLDOWN)

**Files:**
- Modify: `strategy.py`
- Modify: `tests/test_strategy_orchestrator.py` (add tests)

- [ ] **Step 1: Add the failing exit tests**

Append to `tests/test_strategy_orchestrator.py`:

```python
@pytest.mark.asyncio
async def test_quoting_to_has_position_on_fill(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    assert s.up.state is State.QUOTING
    # Simulate fill on L1 (the gtc-2 client_id, since L2 posted first)
    l1_oid = "gtc-2"
    await s.on_user_fill(side=Side.UP, order_id=l1_oid,
                         filled_size=5.0, fill_price=0.51, role="L1")
    assert s.up.state is State.HAS_POSITION
    assert s.up.position_size == 5.0
    assert s.up.fill_price == pytest.approx(0.51)
    # The other rung was cancelled
    assert len(rec["cancel"]) == 1
    # A TP order was posted at fill + 0.07 = 0.58 with side=SELL
    tp_calls = [c for c in rec["gtc"] if c["side"] == "SELL"]
    assert len(tp_calls) == 1
    assert tp_calls[0]["price"] == pytest.approx(0.58)
    assert tp_calls[0]["size"] == 5.0


@pytest.mark.asyncio
async def test_has_position_tp_fill_to_cooldown(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    await s.on_user_fill(side=Side.UP, order_id="gtc-2",
                         filled_size=5.0, fill_price=0.51, role="L1")
    # TP order ID is "gtc-3" (third gtc call)
    await s.on_user_fill(side=Side.UP, order_id="gtc-3",
                         filled_size=5.0, fill_price=0.58, role="TP")
    assert s.up.state is State.COOLDOWN
    assert s.up.position_size == 0.0
    # Realized PnL recorded
    assert s.risk.daily_pnl.total() > 0


@pytest.mark.asyncio
async def test_has_position_stop_chain(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    await s.on_user_fill(side=Side.UP, order_id="gtc-2",
                         filled_size=5.0, fill_price=0.51, role="L1")
    # Crater the bid so the stop trigger fires
    eng.state.up_bids = {0.45: 100.0}
    eng.state.up_asks = {0.55: 100.0}
    await s.on_btc_tick(50025.0)
    assert s.up.state in (State.STOPPING, State.COOLDOWN)
    # First FAK at bid-0.01 = 0.44 was sent
    sell_faks = [c for c in rec["fak"] if c["side"] == "SELL"]
    assert len(sell_faks) >= 1
    assert sell_faks[0]["price"] == pytest.approx(0.44)


@pytest.mark.asyncio
async def test_hard_flatten_below_10s(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0,
                                t_remaining=8.0)
    s.up.state = State.HAS_POSITION
    s.up.position_size = 5.0
    s.up.fill_price = 0.51
    s.up.fill_delta = 25.0
    s.up.resting_orders["gtc-1"] = type("RO", (), {"order_id": "gtc-1"})()
    await s.on_btc_tick(50025.0)
    # An aggressive SELL FAK at bid - 0.01 was sent
    sell_faks = [c for c in rec["fak"] if c["side"] == "SELL"]
    assert len(sell_faks) >= 1


@pytest.mark.asyncio
async def test_market_rotation_resets_everything(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    await s.on_user_fill(side=Side.UP, order_id="gtc-2",
                         filled_size=5.0, fill_price=0.51, role="L1")
    assert s.up.state is State.HAS_POSITION
    await s.on_market_rotation()
    assert s.up.state is State.IDLE
    assert s.up.position_size == 0.0


@pytest.mark.asyncio
async def test_daily_pnl_kill_blocks_entries(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    s.risk.record_realized_pnl(-12.0)
    await s.on_btc_tick(50025.0)
    assert s.up.state is State.IDLE
    assert rec["gtc"] == []


@pytest.mark.asyncio
async def test_kill_switch_force_stops_all(monkeypatch):
    s, eng, rec = _make_strategy(monkeypatch, btc=50025.0, target=50000.0)
    await s.on_btc_tick(50025.0)
    await s.on_user_fill(side=Side.UP, order_id="gtc-2",
                         filled_size=5.0, fill_price=0.51, role="L1")
    await s.kill_now()
    assert s.up.state in (State.STOPPING, State.COOLDOWN, State.IDLE)
    assert s.risk.kill.active()
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_orchestrator.py -v
```

Expected: the 7 new tests FAIL with `AttributeError: 'Strategy' object has no attribute 'on_user_fill'`.

- [ ] **Step 3: Implement the exit half**

Extend `strategy.py`. Add to the `Strategy` class:

```python
    # ── Fill events from the user-feed WS ─────────────────────────────────
    async def on_user_fill(self, *, side: Side, order_id: str,
                           filled_size: float, fill_price: float,
                           role: str) -> None:
        ss = self._ss(side)

        # Entry fill (L1, L2, or SNIPE) → HAS_POSITION
        if role in ("L1", "L2", "SNIPE") and ss.state in (State.QUOTING, State.SNIPING):
            ss.position_size = filled_size
            ss.fill_price = fill_price
            ss.fill_delta = self._delta(side, self.engine.state.btc_price)
            ss.fill_ts = self._now_fn()
            ss.state = State.HAS_POSITION
            # Cancel the other rung if it's still resting
            for oid in list(ss.resting_orders.keys()):
                if oid != order_id:
                    await cancel_order(client=self.engine._clob, order_id=oid,
                                      paper=self.cfg.paper)
                    ss.resting_orders.pop(oid, None)
            # Drop the filled order from resting and post TP
            ss.resting_orders.pop(order_id, None)
            await self._post_tp(ss)
            self.engine.log("strategy",
                f"FILL {side.value} {role} {filled_size}@{fill_price:.3f}")
            return

        # Take-profit fill → realized win, go to COOLDOWN
        if role == "TP" and ss.state is State.HAS_POSITION:
            pnl = (fill_price - ss.fill_price) * filled_size
            self.risk.record_realized_pnl(pnl)
            ss.position_size = 0.0
            ss.resting_orders.pop(order_id, None)
            ss.state = State.COOLDOWN
            ss.cooldown_until = self._now_fn() + self.cfg.cooldown_sec
            ss.fill_price = 0.0
            ss.fill_delta = 0.0
            self.engine.log("strategy",
                f"TP {side.value} +${pnl:.2f}")
            return

        # Stop-chain fill → realized loss, go to COOLDOWN
        if role == "STOP" and ss.state is State.STOPPING:
            pnl = (fill_price - ss.fill_price) * filled_size
            self.risk.record_realized_pnl(pnl)
            ss.position_size = 0.0
            ss.state = State.COOLDOWN
            ss.cooldown_until = self._now_fn() + self.cfg.cooldown_sec
            self.engine.log("strategy",
                f"STOP {side.value} ${pnl:.2f}")
            return

    async def _post_tp(self, ss: SideState) -> None:
        tp_price = compute_tp_price(fill_price=ss.fill_price,
                                    profit_cents=self.cfg.tp_cents)
        bb, ba = self._best(ss.side)
        oid = await submit_gtc(
            client=self.engine._clob, token_id=self._token_for(ss.side),
            side=SIDE_SELL, price=tp_price, size=ss.position_size,
            paper=self.cfg.paper, paper_book=_PaperBook(bb, ba),
        )
        if oid:
            ss.resting_orders[oid] = RestingOrder(
                order_id=oid, token_id=self._token_for(ss.side),
                side=SIDE_SELL, price=tp_price, size=ss.position_size,
                order_type="GTC", role="TP",
            )

    async def kill_now(self) -> None:
        """Manual kill: cancel everything, force STOPPING on any live position."""
        self.risk.kill.activate()
        for ss in (self.up, self.down):
            for oid in list(ss.resting_orders.keys()):
                await cancel_order(client=self.engine._clob, order_id=oid,
                                  paper=self.cfg.paper)
            ss.resting_orders.clear()
            if ss.position_size > 0:
                await self._begin_stop_chain(ss)
            else:
                ss.state = State.IDLE

    async def resume(self) -> None:
        self.risk.kill.deactivate()
```

Then extend `_tick_side` to handle HAS_POSITION and STOPPING. Insert after the QUOTING block (before its `return`):

```python
        if ss.state is State.HAS_POSITION:
            # Hard flatten below 10s
            if t_rem <= self.cfg.hard_flatten_sec:
                await self._begin_stop_chain(ss)
                return
            if should_stop(
                side=ss.side, fill_delta=ss.fill_delta, current_delta=delta,
                fill_bid=ss.last_quote_bid or ss.fill_price, current_bid=bb,
                t_remaining=t_rem,
                stop_bid_drop=self.cfg.stop_bid_drop_cents / 100.0,
                stop_delta_reverse=self.cfg.stop_delta_reverse,
                min_t_remaining=self.cfg.min_t_remaining,
            ):
                await self._begin_stop_chain(ss)
            return

        if ss.state is State.STOPPING:
            # Advance to next rung in the stop chain if the previous FAK didn't fill
            await self._continue_stop_chain(ss, bb)
            return
```

Add the stop-chain helpers to the class:

```python
    async def _begin_stop_chain(self, ss: SideState) -> None:
        # Cancel TP first
        for oid in list(ss.resting_orders.keys()):
            await cancel_order(client=self.engine._clob, order_id=oid,
                              paper=self.cfg.paper)
        ss.resting_orders.clear()
        ss.state = State.STOPPING
        ss.stop_chain_idx = 0
        bb, _ = self._best(ss.side)
        await self._fire_stop_rung(ss, bb)

    async def _fire_stop_rung(self, ss: SideState, bb: float) -> None:
        chain = compute_stop_chain(best_bid=bb)
        if ss.stop_chain_idx >= len(chain):
            # Both rungs exhausted — accept the ride.
            self.engine.log("strategy",
                f"stop_failed {ss.side.value} pos={ss.position_size}", level="warn")
            ss.state = State.COOLDOWN
            ss.cooldown_until = self._now_fn() + self.cfg.cooldown_sec
            return
        price = chain[ss.stop_chain_idx]
        ba = max(0.01, bb + 0.05)   # arbitrary safe upper bound for paper-book
        r: FillResult = await submit_fak(
            client=self.engine._clob, token_id=self._token_for(ss.side),
            side=SIDE_SELL, price=price, size=ss.position_size,
            paper=self.cfg.paper, paper_book=_PaperBook(bb, ba),
        )
        if r.filled_size > 0:
            pnl = (r.fill_price - ss.fill_price) * r.filled_size
            self.risk.record_realized_pnl(pnl)
            ss.position_size = 0.0
            ss.state = State.COOLDOWN
            ss.cooldown_until = self._now_fn() + self.cfg.cooldown_sec
            self.engine.log("strategy",
                f"STOP {ss.side.value} ${pnl:.2f}")
        else:
            ss.stop_chain_idx += 1

    async def _continue_stop_chain(self, ss: SideState, bb: float) -> None:
        if ss.stop_chain_idx >= 2:
            self.engine.log("strategy",
                f"stop_failed {ss.side.value} pos={ss.position_size}", level="warn")
            ss.state = State.COOLDOWN
            ss.cooldown_until = self._now_fn() + self.cfg.cooldown_sec
            return
        await self._fire_stop_rung(ss, bb)
```

- [ ] **Step 4: Run all orchestrator tests**

```bash
pytest tests/test_strategy_orchestrator.py -v
```

Expected: all 12 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy.py tests/test_strategy_orchestrator.py
git commit -m "feat(strategy): HAS_POSITION/STOPPING/COOLDOWN exits + kill_now

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 8: engine.py — _worker_strategy worker + strategy handle

**Files:**
- Modify: `engine.py`
- Test: `tests/test_engine_strategy_wiring.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_engine_strategy_wiring.py`:

```python
"""Verify BotEngine wires up the Strategy when STRAT_ENABLED=1."""
import asyncio

import pytest


@pytest.mark.asyncio
async def test_engine_creates_strategy_when_enabled(monkeypatch):
    monkeypatch.setenv("STRAT_ENABLED", "1")
    monkeypatch.setenv("STRAT_PAPER_MODE", "1")
    # Reload config so the env change takes effect
    import importlib, config, engine as engine_mod
    importlib.reload(config)
    importlib.reload(engine_mod)
    e = engine_mod.BotEngine()
    assert e.strategy is not None
    assert e.strategy.cfg.enabled is True
    assert e.strategy.cfg.paper is True


@pytest.mark.asyncio
async def test_engine_skips_strategy_when_disabled(monkeypatch):
    monkeypatch.setenv("STRAT_ENABLED", "0")
    import importlib, config, engine as engine_mod
    importlib.reload(config)
    importlib.reload(engine_mod)
    e = engine_mod.BotEngine()
    assert e.strategy is None
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_engine_strategy_wiring.py -v
```

Expected: `AttributeError: 'BotEngine' object has no attribute 'strategy'`.

- [ ] **Step 3: Wire `Strategy` into `BotEngine`**

In `engine.py`, add import near the top (after existing imports):

```python
from strategy import Strategy, StrategyConfig
import config as _cfg
```

In `BotEngine.__init__`, after `self._clob = None`:

```python
        self.strategy: Optional[Strategy] = None
        if _cfg.STRAT_ENABLED:
            self.strategy = Strategy(engine=self, cfg=StrategyConfig.from_defaults())
```

Add a new worker method on `BotEngine`:

```python
    async def _worker_strategy(self) -> None:
        if not self.strategy:
            return
        q = self.subscribe()
        try:
            while not self._stopped:
                ev = await q.get()
                t = ev.get("type")
                if t == "btc_tick":
                    await self.strategy.on_btc_tick(float(ev["data"]["price"]))
                elif t == "market":
                    # The market-loop already calls _on_market_rotation on rotation;
                    # we mirror to the strategy here only when slug changes.
                    cur = self.state.market
                    if cur and cur.slug != ev["data"].get("slug"):
                        await self.strategy.on_market_rotation()
        finally:
            self.unsubscribe(q)
```

In `BotEngine.start()`, after the existing worker creations (and only if `self.strategy is not None`):

```python
        if self.strategy is not None:
            self._tasks.append(asyncio.create_task(self._worker_strategy(),
                                                  name="strategy"))
            self.log("strategy", f"Strategy enabled (paper={self.strategy.cfg.paper})")
```

Also wire market rotation directly into the strategy via `_on_market_rotation`:

```python
    async def _on_market_rotation(self, market) -> None:
        async with self._lock:
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
        if self._clob is not None:
            asyncio.create_task(
                asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
                name="prewarm-market-info",
            )
        if self.strategy is not None:
            asyncio.create_task(self.strategy.on_market_rotation(),
                                name="strat-rotation")
```

- [ ] **Step 4: Run the test**

```bash
pytest tests/test_engine_strategy_wiring.py -v
```

Expected: both tests PASS.

- [ ] **Step 5: Commit**

```bash
git add engine.py tests/test_engine_strategy_wiring.py
git commit -m "feat(engine): wire Strategy + _worker_strategy when STRAT_ENABLED=1

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 9: engine.py — _worker_poly_user_ws for sub-second fill events

**Files:**
- Modify: `engine.py`
- Test: `tests/test_engine_user_ws.py` (new)

> The Polymarket user-channel WS endpoint is `wss://ws-subscriptions-clob.polymarket.com/ws/user` and subscriptions require API auth (the same creds we already derive in `_clob_init_sync`). Verify the exact subscription envelope by reading `py_clob_client_v2`'s `MARKET_FEED` constants or by inspecting the SDK source for `subscribe_user`. The wrapper below targets the standard shape; if the live feed differs, adjust the `sub` payload only.

- [ ] **Step 1: Write the failing test**

Create `tests/test_engine_user_ws.py`:

```python
"""Verify the engine's user-channel WS parser dispatches fills correctly."""
import asyncio
from types import SimpleNamespace

import pytest


@pytest.mark.asyncio
async def test_parse_user_event_trade_dispatches_to_strategy(monkeypatch):
    from engine import BotEngine
    from strategy_signals import Side

    e = BotEngine()
    e.strategy = SimpleNamespace(
        fills_seen=[],
        on_user_fill=lambda **kw: asyncio.sleep(0,
            result=e.strategy.fills_seen.append(kw)),
    )

    # The user channel publishes "trade" events for our own fills.
    # We need a way to attribute the trade back to a role (L1/L2/SNIPE/TP/STOP)
    # — record_intent is the engine-side bookkeeping the strategy populates.
    e.strategy.role_lookup = {"ord-1": ("UP", "L1")}

    ev = {
        "event_type": "trade",
        "id":         "trade-x",
        "order_id":   "ord-1",
        "side":       "BUY",
        "size_matched": "5.0",
        "price":       "0.51",
        "asset_id":    "0xUP",
    }
    await e._dispatch_user_event(ev)
    assert e.strategy.fills_seen, "strategy.on_user_fill was not called"
    call = e.strategy.fills_seen[0]
    assert call["side"] is Side.UP
    assert call["order_id"] == "ord-1"
    assert call["filled_size"] == 5.0
    assert call["fill_price"] == pytest.approx(0.51)
    assert call["role"] == "L1"
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_engine_user_ws.py -v
```

Expected: `AttributeError: '_dispatch_user_event'`.

- [ ] **Step 3: Add the user-WS worker + dispatcher**

In `engine.py`, add a constant near the top (with other URLs):

```python
POLY_USER_WS_URL = "wss://ws-subscriptions-clob.polymarket.com/ws/user"
```

Add a method on `BotEngine`:

```python
    async def _dispatch_user_event(self, ev: dict) -> None:
        from strategy_signals import Side
        if not self.strategy:
            return
        if ev.get("event_type") != "trade":
            return
        order_id    = str(ev.get("order_id") or "")
        asset_id    = str(ev.get("asset_id") or "")
        side_raw    = str(ev.get("side") or "BUY")
        m = self.state.market
        if not m:
            return
        side = Side.UP if asset_id == m.up_token else Side.DOWN
        role_lookup = getattr(self.strategy, "role_lookup", {}) or {}
        _, role = role_lookup.get(order_id, ("", "L1"))
        try:
            await self.strategy.on_user_fill(
                side=side,
                order_id=order_id,
                filled_size=float(ev.get("size_matched") or 0.0),
                fill_price=float(ev.get("price") or 0.0),
                role=role,
            )
        except Exception as e:
            self.log("strategy", f"on_user_fill error: {e}", level="warn")
```

Add the worker:

```python
    async def _worker_poly_user_ws(self) -> None:
        """Subscribe to Polymarket user channel for our own order/trade events."""
        if not self._clob or not self.strategy:
            return
        # Wait for CLOB auth to be ready
        for _ in range(60):
            if self.state.clob_authenticated:
                break
            await asyncio.sleep(1)
        if not self.state.clob_authenticated:
            self.log("poly-user", "CLOB never authenticated — skipping", level="warn")
            return
        try:
            api_creds = self._clob.creds
        except Exception:
            self.log("poly-user", "No api_creds — cannot subscribe", level="warn")
            return
        retry_delay = 3
        while not self._stopped:
            try:
                async with websockets.connect(
                    POLY_USER_WS_URL, ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    sub = {
                        "type":   "user",
                        "auth":   {
                            "apiKey":     api_creds.api_key,
                            "secret":     api_creds.api_secret,
                            "passphrase": api_creds.api_passphrase,
                        },
                        "markets": [self.state.market.condition_id]
                                   if self.state.market else [],
                    }
                    await ws.send(json.dumps(sub))
                    retry_delay = 3
                    self.log("poly-user", "Subscribed")
                    while not self._stopped:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=20)
                        except asyncio.TimeoutError:
                            await ws.send("PING")
                            continue
                        if raw in ("PONG", "PING"):
                            continue
                        events = json.loads(raw)
                        if isinstance(events, dict):
                            events = [events]
                        for ev in events:
                            await self._dispatch_user_event(ev)
            except Exception as e:
                self.log("poly-user",
                         f"error: {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)
```

In `start()`, after the existing strategy task:

```python
        if self.strategy is not None:
            self._tasks.append(asyncio.create_task(self._worker_poly_user_ws(),
                                                  name="poly-user-ws"))
```

Also, in `strategy.py`, add a `role_lookup` registry the engine reads. Inside `Strategy.__init__`, add:

```python
        self.role_lookup: dict[str, tuple[str, str]] = {}   # order_id → (side, role)
```

And populate it everywhere an order_id is recorded — in `_enter_quoting` after `ss.resting_orders[oid] = ...`:

```python
            self.role_lookup[oid] = (ss.side.value, role)
```

In `_post_tp` after `ss.resting_orders[oid] = ...`:

```python
            self.role_lookup[oid] = (ss.side.value, "TP")
```

(SNIPE fills are returned synchronously from `submit_fak`, so they don't need the lookup.)

- [ ] **Step 4: Run the test**

```bash
pytest tests/test_engine_user_ws.py -v
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add engine.py strategy.py tests/test_engine_user_ws.py
git commit -m "feat(engine): _worker_poly_user_ws for sub-second fill events

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 10: engine.py + strategy.py — strategy_status broadcast

**Files:**
- Modify: `engine.py`, `strategy.py`
- Test: `tests/test_strategy_status_broadcast.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_strategy_status_broadcast.py`:

```python
"""Verify strategy_status is broadcast on state changes and snapshot includes it."""
import asyncio
from datetime import date

import pytest

from strategy import Strategy, StrategyConfig
from strategy_signals import Side
from strategy_state import State


class CaptureEngine:
    """Records broadcasts and exposes the minimum surface Strategy needs."""
    def __init__(self):
        self.state = type("S", (), {
            "btc_price": 50000.0, "target_price": 50000.0,
            "market": type("M", (), {
                "up_token": "0xUP", "down_token": "0xDOWN",
                "end_ts": 99999999999.0, "slug": "x",
            })(),
            "up_bids": {0.50: 100.0}, "up_asks": {0.55: 100.0},
            "down_bids": {0.45: 100.0}, "down_asks": {0.50: 100.0},
        })()
        self.events: list[dict] = []
        self._clob = None
        self.logs = []

    def log(self, src, msg, level="info"):
        self.logs.append((src, msg, level))

    def broadcast(self, ev: dict) -> None:
        self.events.append(ev)


@pytest.mark.asyncio
async def test_broadcast_strategy_status_on_kill():
    eng = CaptureEngine()
    cfg = StrategyConfig.from_defaults()
    cfg.enabled = True
    cfg.paper = True
    s = Strategy(engine=eng, cfg=cfg,
                 today_fn=lambda: date(2026, 5, 21),
                 now_fn=lambda: 0.0)
    eng.strategy = s
    await s.kill_now()
    status_events = [e for e in eng.events if e["type"] == "strategy_status"]
    assert len(status_events) >= 1
    data = status_events[-1]["data"]
    assert data["kill"] is True
    assert data["enabled"] is True
    assert data["paper"] is True
    assert "up" in data and "down" in data
    assert data["up"]["state"] == "IDLE"
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_strategy_status_broadcast.py -v
```

Expected: FAIL — no `strategy_status` events captured.

- [ ] **Step 3: Implement the broadcast helper in `strategy.py`**

Add to the `Strategy` class:

```python
    def _broadcast_status(self) -> None:
        ev = {
            "type": "strategy_status",
            "ts":   self._now_fn(),
            "data": {
                "enabled": self.cfg.enabled,
                "paper":   self.cfg.paper,
                "kill":    self.risk.kill.active(),
                "up": {
                    "state":         self.up.state.value,
                    "position_size": self.up.position_size,
                    "fill_price":    self.up.fill_price,
                    "fill_ts":       self.up.fill_ts,
                },
                "down": {
                    "state":         self.down.state.value,
                    "position_size": self.down.position_size,
                    "fill_price":    self.down.fill_price,
                    "fill_ts":       self.down.fill_ts,
                },
                "daily_pnl":          self.risk.daily_pnl.total(),
                "daily_pnl_kill_at": -abs(self.cfg.daily_kill_usd),
                "consec_losses":      self.risk.cb._losses,
                "trades_this_window": self.risk._trades_this_window,
            },
        }
        self.engine.broadcast(ev)

    def status_snapshot(self) -> dict:
        return {
            "enabled": self.cfg.enabled,
            "paper":   self.cfg.paper,
            "kill":    self.risk.kill.active(),
            "up": {
                "state":         self.up.state.value,
                "position_size": self.up.position_size,
                "fill_price":    self.up.fill_price,
                "fill_ts":       self.up.fill_ts,
            },
            "down": {
                "state":         self.down.state.value,
                "position_size": self.down.position_size,
                "fill_price":    self.down.fill_price,
                "fill_ts":       self.down.fill_ts,
            },
            "daily_pnl":          self.risk.daily_pnl.total(),
            "daily_pnl_kill_at": -abs(self.cfg.daily_kill_usd),
            "consec_losses":      self.risk.cb._losses,
            "trades_this_window": self.risk._trades_this_window,
        }
```

Then call `self._broadcast_status()` at the end of:
- `_enter_quoting`
- `_enter_snipe`
- `on_user_fill` (after each terminal branch)
- `_begin_stop_chain`
- `_fire_stop_rung` (after fill or final stop_failed)
- `_continue_stop_chain`
- `_cancel_all_resting` (when state changes to IDLE)
- `on_market_rotation`
- `kill_now`
- `resume`

Also extend `engine.snapshot()` so the connection-time payload includes the strategy state. In `engine.py`, modify `snapshot()`:

```python
    def snapshot(self) -> dict:
        from dataclasses import asdict
        state = asdict(self.state)
        state["positions"] = [self._position_to_dict(p) for p in self.state.positions]
        state["spot_history"] = list(self.state.spot_history)
        data = {"state": state, "logs": list(self._log_buffer)}
        if self.strategy is not None:
            data["strategy"] = self.strategy.status_snapshot()
        return {
            "type": "snapshot",
            "ts":   time.time(),
            "data": data,
        }
```

- [ ] **Step 4: Run the test**

```bash
pytest tests/test_strategy_status_broadcast.py -v
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy.py engine.py tests/test_strategy_status_broadcast.py
git commit -m "feat(strategy): strategy_status broadcast + snapshot integration

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 11: server.py — POST /api/strategy/kill, /api/strategy/resume

**Files:**
- Modify: `server.py`
- Test: `tests/test_server_strategy_endpoints.py` (new)

- [ ] **Step 1: Write the failing test**

Create `tests/test_server_strategy_endpoints.py`:

```python
"""Integration tests for the strategy kill/resume API endpoints."""
import asyncio
from datetime import date

import pytest
from fastapi.testclient import TestClient


@pytest.fixture
def app_with_strategy(monkeypatch):
    monkeypatch.setenv("STRAT_ENABLED", "1")
    monkeypatch.setenv("STRAT_PAPER_MODE", "1")
    import importlib, config, engine, strategy, server
    for m in (config, strategy, engine, server):
        importlib.reload(m)
    return server.app, server.engine


def test_kill_endpoint_activates_kill(app_with_strategy):
    app, eng = app_with_strategy
    assert eng.strategy is not None
    with TestClient(app) as c:
        r = c.post("/api/strategy/kill")
        assert r.status_code == 200
        assert r.json()["kill"] is True
        assert eng.strategy.risk.kill.active() is True


def test_resume_endpoint_clears_kill(app_with_strategy):
    app, eng = app_with_strategy
    with TestClient(app) as c:
        c.post("/api/strategy/kill")
        r = c.post("/api/strategy/resume")
        assert r.status_code == 200
        assert r.json()["kill"] is False
        assert eng.strategy.risk.kill.active() is False


def test_kill_endpoint_404_when_disabled(monkeypatch):
    monkeypatch.setenv("STRAT_ENABLED", "0")
    import importlib, config, engine, server
    for m in (config, engine, server):
        importlib.reload(m)
    with TestClient(server.app) as c:
        r = c.post("/api/strategy/kill")
        assert r.status_code == 404
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_server_strategy_endpoints.py -v
```

Expected: FAIL — endpoint not found.

- [ ] **Step 3: Add the endpoints to `server.py`**

In `server.py`, between the existing `/api/state` and `/ws` blocks:

```python
@app.post("/api/strategy/kill")
async def strategy_kill() -> JSONResponse:
    if engine.strategy is None:
        return JSONResponse({"detail": "strategy disabled"}, status_code=404)
    await engine.strategy.kill_now()
    return JSONResponse({"kill": True})


@app.post("/api/strategy/resume")
async def strategy_resume() -> JSONResponse:
    if engine.strategy is None:
        return JSONResponse({"detail": "strategy disabled"}, status_code=404)
    await engine.strategy.resume()
    return JSONResponse({"kill": False})
```

- [ ] **Step 4: Run the test**

```bash
pytest tests/test_server_strategy_endpoints.py -v
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server.py tests/test_server_strategy_endpoints.py
git commit -m "feat(server): POST /api/strategy/{kill,resume} endpoints

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 12: Frontend — types + store integration

**Files:**
- Modify: `web/src/types.ts`, `web/src/store.ts`
- Test: `web/src/store.test.ts` (extend existing)

- [ ] **Step 1: Extend the failing store test**

Find `web/src/store.test.ts` (existing file). Append:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { applyEvent, useStore } from './store';

describe('strategy_status events', () => {
  beforeEach(() => {
    useStore.setState({ ...useStore.getState(), strategy: null });
  });

  it('updates strategy slice when a strategy_status event arrives', () => {
    applyEvent({
      type: 'strategy_status',
      ts: 1700000000,
      data: {
        enabled: true,
        paper: true,
        kill: false,
        up:   { state: 'QUOTING',      position_size: 0, fill_price: 0, fill_ts: 0 },
        down: { state: 'IDLE',         position_size: 0, fill_price: 0, fill_ts: 0 },
        daily_pnl: -1.25,
        daily_pnl_kill_at: -10,
        consec_losses: 1,
        trades_this_window: 3,
      },
    } as any);

    const s = useStore.getState().strategy!;
    expect(s.enabled).toBe(true);
    expect(s.paper).toBe(true);
    expect(s.kill).toBe(false);
    expect(s.up.state).toBe('QUOTING');
    expect(s.dailyPnl).toBeCloseTo(-1.25);
    expect(s.consecLosses).toBe(1);
  });

  it('applies strategy from snapshot.data.strategy', () => {
    applyEvent({
      type: 'snapshot',
      ts: 1700000000,
      data: {
        state: {
          btc_price: 50000, btc_prev: 0, target_price: 50000,
          chainlink_price: 0, chainlink_ts: 0, spot_history: [],
          pyth_connected: true, poly_connected: true, clob_authenticated: true,
          market: null, target_ts: 0,
          up_bids: {}, up_asks: {}, down_bids: {}, down_asks: {},
          balance: 50, portfolio_val: 0, positions: [], open_orders: [],
        },
        logs: [],
        strategy: {
          enabled: true, paper: true, kill: false,
          up:   { state: 'IDLE', position_size: 0, fill_price: 0, fill_ts: 0 },
          down: { state: 'IDLE', position_size: 0, fill_price: 0, fill_ts: 0 },
          daily_pnl: 0, daily_pnl_kill_at: -10,
          consec_losses: 0, trades_this_window: 0,
        },
      },
    } as any);
    expect(useStore.getState().strategy?.enabled).toBe(true);
  });
});
```

- [ ] **Step 2: Run frontend tests**

```bash
cd web && npm test -- store
```

Expected: new tests FAIL — `useStore.getState().strategy` is undefined.

- [ ] **Step 3: Extend `web/src/types.ts`**

Append to the wire event union:

```typescript
export type StrategyState =
  | 'IDLE' | 'QUOTING' | 'SNIPING' | 'HAS_POSITION' | 'STOPPING' | 'COOLDOWN';

export interface WireStrategySide {
  state:         StrategyState;
  position_size: number;
  fill_price:    number;
  fill_ts:       number;
}

export interface WireStrategyStatus {
  enabled:            boolean;
  paper:              boolean;
  kill:               boolean;
  up:                 WireStrategySide;
  down:               WireStrategySide;
  daily_pnl:          number;
  daily_pnl_kill_at:  number;
  consec_losses:      number;
  trades_this_window: number;
}
```

Modify `WireSnapshot` to allow an optional `strategy`:

```typescript
export interface WireSnapshot {
  type: 'snapshot';
  ts:   number;
  data: { state: WireEngineState; logs: WireLogEntry[]; strategy?: WireStrategyStatus };
}
```

Add `strategy_status` to the wire union:

```typescript
  | { type: 'strategy_status'; ts: number; data: WireStrategyStatus }
```

- [ ] **Step 4: Extend `web/src/store.ts`**

Add to the imports:

```typescript
import type { WireStrategyStatus, StrategyState as WireStrategyStateLit } from './types';
```

Add a domain type near `Position`:

```typescript
export interface StrategySide {
  state:        WireStrategyStateLit;
  positionSize: number;
  fillPrice:    number;
  fillTs:       number;
}

export interface Strategy {
  enabled:           boolean;
  paper:             boolean;
  kill:              boolean;
  up:                StrategySide;
  down:              StrategySide;
  dailyPnl:          number;
  dailyPnlKillAt:    number;
  consecLosses:      number;
  tradesThisWindow:  number;
}
```

Add to the `State` interface:

```typescript
  strategy:      Strategy | null;
```

Add to `initialState`:

```typescript
    strategy:      null,
```

Add a converter helper near `marketFromWire`:

```typescript
function strategyFromWire(w: WireStrategyStatus): Strategy {
  return {
    enabled: w.enabled,
    paper:   w.paper,
    kill:    w.kill,
    up:   { state: w.up.state,   positionSize: w.up.position_size,   fillPrice: w.up.fill_price,   fillTs: w.up.fill_ts },
    down: { state: w.down.state, positionSize: w.down.position_size, fillPrice: w.down.fill_price, fillTs: w.down.fill_ts },
    dailyPnl:         w.daily_pnl,
    dailyPnlKillAt:   w.daily_pnl_kill_at,
    consecLosses:     w.consec_losses,
    tradesThisWindow: w.trades_this_window,
  };
}
```

In `applyEvent` add a case before the closing brace:

```typescript
    case 'strategy_status': {
      useStore.setState({ strategy: strategyFromWire(ev.data) });
      return;
    }
```

In the `snapshot` case, after `applyState(ev.data.state)`:

```typescript
      set({
        ...applyState(ev.data.state),
        logs: ev.data.logs.map(l => ({ ...l })),
        serverTimeOffsetMs: ev.ts * 1000 - Date.now(),
        strategy: ev.data.strategy ? strategyFromWire(ev.data.strategy) : null,
      });
      return;
```

- [ ] **Step 5: Run frontend tests**

```bash
cd web && npm test
```

Expected: all tests PASS.

- [ ] **Step 6: Commit**

```bash
cd ..
git add web/src/types.ts web/src/store.ts web/src/store.test.ts
git commit -m "feat(web): strategy_status wire event + store integration

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 13: Frontend — StrategyPanel component

**Files:**
- Create: `web/src/components/StrategyPanel.tsx`
- Create: `web/src/components/StrategyPanel.test.tsx`
- Modify: `web/src/App.tsx`

- [ ] **Step 1: Write the failing component test**

Create `web/src/components/StrategyPanel.test.tsx`:

```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useStore } from '../store';
import StrategyPanel from './StrategyPanel';

describe('<StrategyPanel />', () => {
  beforeEach(() => {
    useStore.setState({ ...useStore.getState(), strategy: null });
  });

  it('renders "strategy disabled" when no strategy in state', () => {
    render(<StrategyPanel />);
    expect(screen.getByText(/disabled/i)).toBeTruthy();
  });

  it('renders state badges and PnL when active', () => {
    useStore.setState({
      strategy: {
        enabled: true, paper: true, kill: false,
        up:   { state: 'QUOTING', positionSize: 0,    fillPrice: 0,    fillTs: 0 },
        down: { state: 'HAS_POSITION', positionSize: 5, fillPrice: 0.55, fillTs: 0 },
        dailyPnl: -1.25, dailyPnlKillAt: -10,
        consecLosses: 1, tradesThisWindow: 4,
      },
    });
    render(<StrategyPanel />);
    expect(screen.getByText('QUOTING')).toBeTruthy();
    expect(screen.getByText('HAS_POSITION')).toBeTruthy();
    expect(screen.getByText(/-\$1\.25/)).toBeTruthy();
    expect(screen.getByText(/paper/i)).toBeTruthy();
  });

  it('shows kill state distinctly', () => {
    useStore.setState({
      strategy: {
        enabled: true, paper: true, kill: true,
        up:   { state: 'IDLE', positionSize: 0, fillPrice: 0, fillTs: 0 },
        down: { state: 'IDLE', positionSize: 0, fillPrice: 0, fillTs: 0 },
        dailyPnl: 0, dailyPnlKillAt: -10, consecLosses: 0, tradesThisWindow: 0,
      },
    });
    render(<StrategyPanel />);
    expect(screen.getByText(/killed/i)).toBeTruthy();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

```bash
cd web && npm test -- StrategyPanel
```

Expected: FAIL — file missing.

- [ ] **Step 3: Implement `web/src/components/StrategyPanel.tsx`**

```typescript
import { useStore } from '../store';
import type { StrategySide } from '../store';

const STATE_COLORS: Record<string, string> = {
  IDLE:         'bg-zinc-700',
  QUOTING:      'bg-blue-600',
  SNIPING:      'bg-purple-600',
  HAS_POSITION: 'bg-emerald-600',
  STOPPING:     'bg-amber-600',
  COOLDOWN:     'bg-zinc-500',
};

function SideRow({ label, side }: { label: string; side: StrategySide }) {
  const color = STATE_COLORS[side.state] || 'bg-zinc-700';
  return (
    <div className="flex items-center gap-3 text-sm">
      <span className="w-12 text-zinc-400">{label}</span>
      <span className={`px-2 py-0.5 rounded text-xs font-mono ${color}`}>
        {side.state}
      </span>
      {side.positionSize > 0 && (
        <span className="text-zinc-300 font-mono">
          {side.positionSize}@${side.fillPrice.toFixed(3)}
        </span>
      )}
    </div>
  );
}

export default function StrategyPanel() {
  const s = useStore(s => s.strategy);
  if (!s) {
    return (
      <div className="text-sm text-zinc-500">
        Strategy disabled (STRAT_ENABLED=0)
      </div>
    );
  }
  const banner = s.kill
    ? <span className="text-red-400 font-semibold">KILLED</span>
    : s.paper
      ? <span className="text-amber-400">paper</span>
      : <span className="text-emerald-400">live</span>;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-sm">
        <span className="text-zinc-400">Strategy</span>
        {banner}
      </div>
      <SideRow label="UP"   side={s.up}   />
      <SideRow label="DOWN" side={s.down} />
      <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-zinc-400 mt-1">
        <span>Daily PnL</span>
        <span className={`font-mono text-right ${s.dailyPnl < 0 ? 'text-red-400' : 'text-emerald-400'}`}>
          {s.dailyPnl < 0 ? '-' : ''}${Math.abs(s.dailyPnl).toFixed(2)} / ${Math.abs(s.dailyPnlKillAt).toFixed(2)}
        </span>
        <span>Consec losses</span>
        <span className="font-mono text-right">{s.consecLosses}</span>
        <span>Trades / window</span>
        <span className="font-mono text-right">{s.tradesThisWindow}</span>
      </div>
    </div>
  );
}
```

- [ ] **Step 4: Run the test**

```bash
cd web && npm test -- StrategyPanel
```

Expected: PASS.

- [ ] **Step 5: Render `StrategyPanel` in `App.tsx`**

Open `web/src/App.tsx`. Add the import:

```typescript
import StrategyPanel from './components/StrategyPanel';
```

Replace the right-column block in the JSX (the `<div className="flex flex-col overflow-y-auto">` block) with this — inserting `StrategyPanel` between `MarketPanel` and `OrderBook`:

```tsx
        <div className="flex flex-col overflow-y-auto">
          <div className="p-3 border-b border-border">
            <MarketPanel />
          </div>
          <div className="p-3 border-b border-border">
            <StrategyPanel />
          </div>
          <div className="p-3 overflow-hidden">
            <OrderBook />
          </div>
        </div>
```

- [ ] **Step 6: Run the full frontend test suite**

```bash
cd web && npm test
```

Expected: all tests PASS.

- [ ] **Step 7: Commit**

```bash
cd ..
git add web/src/components/StrategyPanel.tsx web/src/components/StrategyPanel.test.tsx web/src/App.tsx
git commit -m "feat(web): StrategyPanel component + render in App layout

Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>"
```

---

## Task 14: Manual smoke test — paper mode

**Files:** none modified. This task is operational.

- [ ] **Step 1: Run the full backend test suite**

```bash
pytest -v
```

Expected: every test passes (previous suites + new suites from tasks 1–11).

- [ ] **Step 2: Run the full frontend test suite**

```bash
cd web && npm test && cd ..
```

Expected: every test passes (previous suites + new suites from tasks 12–13).

- [ ] **Step 3: Build the frontend**

```bash
cd web && npm run build && cd ..
```

Expected: `web/dist/` is regenerated, no TypeScript errors.

- [ ] **Step 4: Set paper-mode env and start the server**

In your shell (Windows PowerShell):

```powershell
$env:STRAT_ENABLED = "1"
$env:STRAT_PAPER_MODE = "1"
python server.py
```

- [ ] **Step 5: Open the UI and observe**

Open <http://127.0.0.1:8000>. The `StrategyPanel` should appear in the right column under `MarketPanel`. Confirm:

- Banner reads `paper`.
- UP and DOWN both show `IDLE` initially.
- Within the first market window (after the price-to-beat is polled), when BTC diverges from target by ≥ $20, the UP or DOWN state changes to `QUOTING`.
- When BTC moves ≥ $5 from the quote moment, you see two `cancel` log entries followed by two new `submit_gtc` ones (visible in the LogPanel since each transition logs a line).
- No exceptions in stdout.

If anything is stuck, file an issue with: stdout snapshot, the `state` field shown in the panel at time of stick, and the recent LogPanel output. Do not progress to live mode until every state transition has been observed cleanly at least once in paper mode.

- [ ] **Step 6: Commit (no code change, just a record commit)**

If any small adjustments were needed during smoke, they go in their own task; otherwise skip the commit and report the smoke result back to the user.

---

## Self-review

### Spec coverage check

| Spec section | Covered by task |
|---|---|
| §1.1 Enable/disable gates (no-trade zone, T<30s, T<10s, ask>$0.90, daily kill, circuit breaker, target_price=0, stale feed, disconnected) | Task 2 (signals), Task 3 (risk), Task 6/7 (orchestrator logic), Task 6 (target_price=0 guard) |
| §1.2 Passive leg (trigger, prices, reprice triggers, GTC) | Task 2 (signals), Task 6 (orchestrator entries), Task 6 (reprice logic) |
| §1.3 Snipe leg (OR-of-two-triggers, FAK at ask+$0.01) | Task 2 (signals), Task 6 (orchestrator entries) |
| §1.4 Exit logic (TP at fill+$0.07, stop conditions, stop chain, ride-to-expiry) | Task 7 (orchestrator exits + stop chain) |
| §2 State machine (states, transitions, in-flight tracking, user-feed source) | Task 4 (dataclasses), Task 6–7 (transitions), Task 9 (user WS) |
| §3.1 Hard limits | Task 3 (RiskEnvelope), Task 6 (`can_enter` checks) |
| §3.2 Stop-chain fallback | Task 7 (`_fire_stop_rung`, `_continue_stop_chain`) |
| §3.3 Kill switch | Task 7 (`kill_now`), Task 11 (API endpoints) |
| §3.4 Paper mode | Task 5 (paper-mode in `submit_fak`/`submit_gtc`), Task 6 (orchestrator wires `cfg.paper`) |
| §4.1–4.3 New files + module interfaces | Tasks 2–7 |
| §4.4 strategy_status wire surface | Task 10 (broadcast + snapshot), Task 12 (frontend types/store) |
| §5.1 Env vars | Task 1 |
| §5.2 Calibration plan | Task 14 (smoke), then operational (not in plan scope) |
| §6.1–6.2 Unit + integration tests | Tasks 2, 3, 4, 5, 6, 7 |
| §6.3 Layer 3 e2e | Out of scope for v1 — added as future work (see "Deferred" below). |
| §6.4 Frontend tests | Tasks 12, 13 |

### Deferred (intentional, not gaps)

- **§6.3 Layer-3 recorded-fixture replay test** — the design noted "deferred until after the first live week" as an option. We've deferred it. Add as a follow-up if/when a regression bites.
- **Cumulative-fees tracking** — not in spec; add only if Polymarket's fee model materially impacts the per-trade math observed in paper mode.

### Placeholder scan

No `TBD` / `TODO` / "implement later" tokens in the plan. Every step includes the actual code or command.

### Type consistency

- `Side` is a string-enum in `strategy_signals.py` (`UP` / `DOWN`); used consistently across `strategy_state.py`, `strategy_risk.py`, `strategy_orders.py`, `strategy.py`.
- `State` enum values are `"IDLE" / "QUOTING" / ...` strings; the frontend `StrategyState` literal type and `STATE_COLORS` map mirror these exact names.
- `SIDE_BUY` / `SIDE_SELL` constants are defined once in `strategy_orders.py` and imported everywhere else that issues orders.
- Wire-event names: `strategy_status` (lowercase snake_case) — matches existing convention (`btc_tick`, `last_trade_price`, etc.).

---

**Plan complete and saved to `docs/superpowers/plans/2026-05-21-hybrid-limit-order-strategy.md`.** Two execution options:

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks, fast iteration.

**2. Inline Execution** — Execute tasks in this session using executing-plans, batch execution with checkpoints.

Which approach?
