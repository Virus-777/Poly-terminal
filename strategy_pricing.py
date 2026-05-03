"""Strategy v2 pricing functions — pure, no project imports, no I/O."""
from __future__ import annotations

import math
from statistics import stdev
from typing import Sequence


def binary_norm_cdf(d: float) -> float:
    """Standard normal CDF. Φ(d) = 0.5 * (1 + erf(d / sqrt(2)))."""
    return 0.5 * (1.0 + math.erf(d / math.sqrt(2.0)))


def compute_fair(btc: float, target: float, T: float, sigma: float) -> float:
    """Fair-value of UP-side binary outcome at window close.

    Uses a Black-Scholes-style normal CDF on the standardized lead:
        F_up = N( (BTC - target) / (sigma * sqrt(T)) )

    sigma carries units of $ / sqrt(sec) (per-second standard deviation
    of BTC price increments). T is seconds remaining until close.

    Edge cases:
      - T <= 0 or sigma == 0 → outcome is already determined by sign of (btc - target).
      - btc == target with T <= 0 or sigma == 0 → 0.5 (true coin flip).
    """
    diff = btc - target
    if T <= 0.0 or sigma <= 0.0:
        if diff > 0.0: return 1.0
        if diff < 0.0: return 0.0
        return 0.5
    d = diff / (sigma * math.sqrt(T))
    return binary_norm_cdf(d)


def compute_sigma(
    spot_history: Sequence[tuple[float, float]],
    *,
    lookback_secs: float,
    now: float,
    fallback: float,
    floor: float,
    ceil: float,
    min_points: int = 10,
) -> float:
    """Per-second standard deviation of BTC price increments, in $/sqrt(sec).

    Uses Brownian-motion normalization: a price increment ΔP over time Δt
    has stddev = σ·sqrt(Δt), so dividing each increment by sqrt(Δt) yields
    iid samples with stddev = σ_per_sec.

    Returns `fallback` if fewer than `min_points` samples fall within the
    lookback window. Always clamped to [floor, ceil].
    """
    cutoff = now - lookback_secs
    pts = [(t, p) for t, p in spot_history if t >= cutoff]
    if len(pts) < min_points:
        return fallback

    norm_incs: list[float] = []
    for (t1, p1), (t2, p2) in zip(pts, pts[1:]):
        dt = max(t2 - t1, 1e-3)
        norm_incs.append((p2 - p1) / math.sqrt(dt))

    if len(norm_incs) < 2:
        return fallback

    sd = stdev(norm_incs)
    if sd < floor: return floor
    if sd > ceil:  return ceil
    return sd
