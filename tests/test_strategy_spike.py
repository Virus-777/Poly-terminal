"""Tests for strategy_spike.should_spike_enter."""
from __future__ import annotations

import pytest

from strategy_spike import should_spike_enter


def test_module_exports_should_spike_enter():
    """Module imports cleanly and exposes the function."""
    assert callable(should_spike_enter)


@pytest.mark.parametrize("change_2s, btc, tgt, expected", [
    # Above threshold + BTC clearly above target → "UP"
    (+10.0,  80_000.0, 79_990.0, "UP"),
    (+15.0,  80_000.0, 79_990.0, "UP"),
    # Above threshold + BTC clearly below target → "DOWN"
    (+10.0,  80_000.0, 80_010.0, "DOWN"),
    (-15.0,  80_000.0, 80_010.0, "DOWN"),
    # Direction of change_2s is NOT consulted — only post-spike position
    (-10.0,  80_000.0, 79_990.0, "UP"),     # dropped, but still ITM=UP
    (+10.0,  80_000.0, 80_010.0, "DOWN"),   # rose, but still ITM=DOWN
])
def test_spike_enter_fires_above_threshold(change_2s, btc, tgt, expected):
    assert should_spike_enter(
        change_2s=change_2s, btc_price=btc, target_price=tgt, threshold=10.0,
    ) == expected


@pytest.mark.parametrize("change_2s", [0.0, 5.0, -5.0, 9.99, -9.99])
def test_spike_enter_below_threshold_returns_none(change_2s):
    assert should_spike_enter(
        change_2s=change_2s, btc_price=80_000.0, target_price=79_990.0,
        threshold=10.0,
    ) is None


def test_spike_enter_target_zero_returns_none():
    """target_price=0 means window's openPrice not yet bound — no reference."""
    assert should_spike_enter(
        change_2s=15.0, btc_price=80_000.0, target_price=0.0, threshold=10.0,
    ) is None


def test_spike_enter_btc_equals_target_returns_none():
    """Exact tie at target is ambiguous — don't fire."""
    assert should_spike_enter(
        change_2s=15.0, btc_price=80_000.0, target_price=80_000.0,
        threshold=10.0,
    ) is None


def test_spike_enter_threshold_is_plumbed():
    """Custom threshold takes effect."""
    # change_2s=12 fires at threshold=10 but NOT at threshold=20
    assert should_spike_enter(
        change_2s=12.0, btc_price=80_000.0, target_price=79_990.0, threshold=10.0,
    ) == "UP"
    assert should_spike_enter(
        change_2s=12.0, btc_price=80_000.0, target_price=79_990.0, threshold=20.0,
    ) is None


def test_spike_enter_threshold_boundary_inclusive():
    """change_2s exactly equal to threshold fires (>= comparison)."""
    assert should_spike_enter(
        change_2s=10.0, btc_price=80_000.0, target_price=79_990.0, threshold=10.0,
    ) == "UP"
