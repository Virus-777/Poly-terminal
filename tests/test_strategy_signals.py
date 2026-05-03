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
