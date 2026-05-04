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
