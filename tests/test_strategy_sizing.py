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
