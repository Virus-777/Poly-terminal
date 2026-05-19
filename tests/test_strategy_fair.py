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
