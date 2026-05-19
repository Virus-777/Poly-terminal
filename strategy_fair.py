"""Strategy v3 fair-value math: rolling sigma + Black-Scholes binary CDF.

All functions are pure stdlib — no numpy, no scipy. The engine handle is
never passed here; callers extract inputs from EngineState and pass them
as primitives. This keeps the math unit-testable in isolation and lets
the orchestrator stay thin.
"""

from __future__ import annotations

import math
from typing import Sequence, Tuple


# ── Normal CDF (Abramowitz & Stegun 7.1.26) ──────────────────────────────────
#
# Maximum absolute error ≤ 1.5e-7 across the real line. Pure stdlib `math`.
# Faster than calling scipy.stats and avoids the dep.
_A1 =  0.254829592
_A2 = -0.284496736
_A3 =  1.421413741
_A4 = -1.453152027
_A5 =  1.061405429
_P  =  0.3275911


def binary_norm_cdf(x: float) -> float:
    """Standard normal CDF Φ(x). Approximation good to ~1.5e-7."""
    sign = 1.0 if x >= 0 else -1.0
    ax = abs(x) / math.sqrt(2.0)
    t = 1.0 / (1.0 + _P * ax)
    y = 1.0 - (((((_A5 * t + _A4) * t) + _A3) * t + _A2) * t + _A1) * t * math.exp(-ax * ax)
    return 0.5 * (1.0 + sign * y)


# ── Rolling realized sigma ───────────────────────────────────────────────────
#
# We model the 5-minute BTC price as a geometric Brownian motion and estimate
# σ from log-returns of recent spot ticks. The returned σ is in units of
# "stdev of ln(spot_end / spot_start) over a full 300-s window" — the same
# units `compute_fair` expects.
def compute_sigma(history: Sequence[Tuple[float, float]], lookback_s: float) -> float:
    """Compute realized sigma from a spot history sequence.

    Args:
        history:    sequence of (ts, price) tuples, ordered oldest-first.
        lookback_s: how many seconds back from the newest tick to include.

    Returns:
        σ scaled to the 300-second window. 0.0 if insufficient data.
    """
    if not history or len(history) < 2:
        return 0.0
    newest_ts = history[-1][0]
    cutoff = newest_ts - lookback_s
    # Keep ticks within the lookback window (inclusive of the boundary).
    window = [(ts, p) for ts, p in history if ts >= cutoff]
    if len(window) < 2:
        return 0.0
    # Log returns between consecutive ticks.
    log_returns = []
    for i in range(1, len(window)):
        prev_p = window[i - 1][1]
        cur_p  = window[i][1]
        if prev_p <= 0 or cur_p <= 0:
            continue
        log_returns.append(math.log(cur_p / prev_p))
    if len(log_returns) < 2:
        return 0.0
    mean = sum(log_returns) / len(log_returns)
    var  = sum((r - mean) ** 2 for r in log_returns) / (len(log_returns) - 1)
    sigma_per_tick = math.sqrt(var)
    # Scale to the full 300-s window. Effective per-tick interval is
    # (newest_ts − oldest_ts) / (len(window) − 1).
    span_s = window[-1][0] - window[0][0]
    if span_s <= 0:
        return 0.0
    avg_dt = span_s / (len(window) - 1)
    if avg_dt <= 0:
        return 0.0
    n_ticks_per_window = 300.0 / avg_dt
    return sigma_per_tick * math.sqrt(n_ticks_per_window)


# ── Black-Scholes binary fair value ──────────────────────────────────────────
#
# A binary option that pays $1 if spot_T > open at T=0 has fair value
#
#     p = Φ( ln(spot / open) / σ_T )
#
# where σ_T = σ_full_window × sqrt(T_remaining / 300). We assume zero drift
# (μ = 0) — BTC's 5-minute drift is negligible compared to its 5-minute vol.
def compute_fair(spot: float, open_price: float, sigma: float, T_remaining: float) -> float:
    """Black-Scholes binary fair value for the "spot > open at T=0" payoff.

    Args:
        spot:        current BTC spot.
        open_price:  BTC at window open (target_price in engine terms).
        sigma:       σ scaled to a full 300-s window (output of compute_sigma).
        T_remaining: seconds remaining in the window.

    Returns:
        p_fair ∈ (0, 1), clipped away from the open endpoints by 1e-7.
    """
    if open_price <= 0 or sigma <= 0 or T_remaining <= 0:
        # Caller must guard against this: when we have no σ or no time left,
        # there is no continuous fair value — fall through to a step.
        if spot > open_price:
            return 1.0 - 1e-7
        if spot < open_price:
            return 1e-7
        return 0.5
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        if spot > open_price:
            return 1.0 - 1e-7
        if spot < open_price:
            return 1e-7
        return 0.5
    x = math.log(spot / open_price) / sigma_T
    p = binary_norm_cdf(x)
    return min(1.0 - 1e-7, max(1e-7, p))
