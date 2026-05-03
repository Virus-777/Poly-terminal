import math

import pytest

from strategy_pricing import binary_norm_cdf


def test_binary_norm_cdf_at_zero_is_half():
    assert binary_norm_cdf(0.0) == pytest.approx(0.5, abs=1e-9)


def test_binary_norm_cdf_large_positive_is_one():
    assert binary_norm_cdf(10.0) == pytest.approx(1.0, abs=1e-9)


def test_binary_norm_cdf_large_negative_is_zero():
    assert binary_norm_cdf(-10.0) == pytest.approx(0.0, abs=1e-9)


def test_binary_norm_cdf_at_one_matches_known_value():
    # Φ(1) ≈ 0.8413447
    assert binary_norm_cdf(1.0) == pytest.approx(0.8413447, abs=1e-5)


def test_binary_norm_cdf_symmetric_about_zero():
    for d in (0.5, 1.0, 1.5, 2.0):
        assert binary_norm_cdf(d) + binary_norm_cdf(-d) == pytest.approx(1.0, abs=1e-9)


def test_binary_norm_cdf_monotone_increasing():
    vals = [binary_norm_cdf(d) for d in (-2.0, -1.0, 0.0, 1.0, 2.0)]
    assert vals == sorted(vals)
