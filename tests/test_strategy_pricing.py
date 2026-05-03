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


from strategy_pricing import compute_fair


def test_compute_fair_at_target_is_half():
    # BTC == target → P(UP) = 0.5 regardless of T or σ
    assert compute_fair(60_000, 60_000, T=150.0, sigma=5.0) == pytest.approx(0.5, abs=1e-9)
    assert compute_fair(60_000, 60_000, T=10.0,  sigma=2.0) == pytest.approx(0.5, abs=1e-9)


def test_compute_fair_above_target_more_likely_up():
    p = compute_fair(60_030, 60_000, T=150.0, sigma=5.0)
    assert 0.5 < p < 1.0


def test_compute_fair_below_target_less_likely_up():
    p = compute_fair(59_970, 60_000, T=150.0, sigma=5.0)
    assert 0.0 < p < 0.5


def test_compute_fair_late_window_with_lead_approaches_one():
    # 30s left, +$60 lead, σ=$5/√sec → d = 60/(5*√30) ≈ 2.19 → ~0.986
    p = compute_fair(60_060, 60_000, T=30.0, sigma=5.0)
    assert p == pytest.approx(0.9857, abs=1e-3)


def test_compute_fair_early_window_with_small_lead_near_half():
    # 250s left, +$10 lead, σ=$5 → d = 10/(5*√250) ≈ 0.126 → ~0.550
    p = compute_fair(60_010, 60_000, T=250.0, sigma=5.0)
    assert 0.50 < p < 0.56


def test_compute_fair_T_zero_returns_half_when_at_target():
    # Edge case: T=0 must not raise; degenerate to 0.5 if BTC==target.
    assert compute_fair(60_000, 60_000, T=0.0, sigma=5.0) == pytest.approx(0.5, abs=1e-9)


def test_compute_fair_T_zero_returns_one_above_target():
    # T=0 with BTC > target → P(UP) = 1.0 (already settled).
    assert compute_fair(60_010, 60_000, T=0.0, sigma=5.0) == pytest.approx(1.0, abs=1e-9)


def test_compute_fair_T_zero_returns_zero_below_target():
    assert compute_fair(59_990, 60_000, T=0.0, sigma=5.0) == pytest.approx(0.0, abs=1e-9)


def test_compute_fair_negative_T_treated_as_zero():
    # Defensive: negative T (shouldn't happen but) treated as resolved.
    assert compute_fair(60_010, 60_000, T=-5.0, sigma=5.0) == pytest.approx(1.0, abs=1e-9)
    assert compute_fair(59_990, 60_000, T=-5.0, sigma=5.0) == pytest.approx(0.0, abs=1e-9)


def test_compute_fair_zero_sigma_treated_as_resolved():
    # σ=0 means no expected movement → outcome already determined by sign.
    assert compute_fair(60_010, 60_000, T=100.0, sigma=0.0) == pytest.approx(1.0, abs=1e-9)
    assert compute_fair(59_990, 60_000, T=100.0, sigma=0.0) == pytest.approx(0.0, abs=1e-9)
    assert compute_fair(60_000, 60_000, T=100.0, sigma=0.0) == pytest.approx(0.5, abs=1e-9)


from strategy_pricing import compute_sigma


def test_compute_sigma_empty_history_returns_fallback():
    assert compute_sigma([], lookback_secs=60, now=100.0,
                         fallback=5.0, floor=2.0, ceil=20.0) == 5.0


def test_compute_sigma_too_few_points_returns_fallback():
    # 9 points (< minimum 10) → fallback
    pts = [(t, 60_000.0 + t) for t in range(9)]
    assert compute_sigma(pts, lookback_secs=60, now=8.0,
                         fallback=5.0, floor=2.0, ceil=20.0) == 5.0


def test_compute_sigma_constant_price_returns_floor():
    # 30 ticks, price never moves → σ=0 → clamped up to floor.
    pts = [(float(t) * 0.4, 60_000.0) for t in range(30)]
    sigma = compute_sigma(pts, lookback_secs=60, now=12.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 2.0


def test_compute_sigma_outside_lookback_window_filtered_out():
    # Old points (older than lookback) must be ignored.
    old = [(t * 0.4, 60_000.0 + t * 100.0) for t in range(20)]      # t=[0..7.6]
    fresh = [(100.0 + t * 0.4, 60_000.0) for t in range(30)]        # t=[100..111.6]
    pts = old + fresh
    # now=112, lookback=60 → only fresh remains → constant → floor.
    sigma = compute_sigma(pts, lookback_secs=60.0, now=112.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 2.0


def test_compute_sigma_large_jumps_clamped_to_ceil():
    # 30 ticks, $50 swings at 0.4s intervals → σ ≈ 50/√0.4 ≈ $79/√sec → clamped to ceil=20.
    import itertools
    pts = []
    t = 0.0
    for i, base in enumerate(itertools.cycle([60_000.0, 60_050.0])):
        if i >= 30: break
        pts.append((t, base))
        t += 0.4
    sigma = compute_sigma(pts, lookback_secs=60.0, now=12.0,
                          fallback=5.0, floor=2.0, ceil=20.0)
    assert sigma == 20.0


def test_compute_sigma_brownian_synthetic_recovers_known_sigma():
    # Synthetic random walk with known σ_per_sec=4.
    # Increments at dt=0.4 should have stddev = 4*sqrt(0.4) ≈ 2.53.
    # After dividing by sqrt(0.4) → recover σ ≈ 4.
    import random
    rng = random.Random(42)
    dt = 0.4
    sigma_true = 4.0
    increments = [rng.gauss(0.0, sigma_true * math.sqrt(dt)) for _ in range(150)]
    pts = [(0.0, 60_000.0)]
    p = 60_000.0
    t = 0.0
    for inc in increments:
        t += dt
        p += inc
        pts.append((t, p))
    sigma = compute_sigma(pts, lookback_secs=60.0, now=t,
                          fallback=5.0, floor=0.5, ceil=20.0)
    # Within 25% of true σ at this sample size.
    assert sigma == pytest.approx(sigma_true, rel=0.25)
