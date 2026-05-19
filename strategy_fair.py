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
