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
