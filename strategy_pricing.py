"""Strategy v2 pricing functions — pure, no project imports, no I/O."""
from __future__ import annotations

import math


def binary_norm_cdf(d: float) -> float:
    """Standard normal CDF. Φ(d) = 0.5 * (1 + erf(d / sqrt(2)))."""
    return 0.5 * (1.0 + math.erf(d / math.sqrt(2.0)))
