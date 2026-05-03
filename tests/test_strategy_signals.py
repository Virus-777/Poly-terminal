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
