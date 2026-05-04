"""Strategy v2 sizing — pure functions, no project imports, no I/O."""
from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class SizeTiers:
    """Edge-based sizing tiers in USD.

    `base` applies for edge in [STRAT_MIN_EDGE, t2_edge).
    `t2_usd` for edge in [t2_edge, t3_edge), and so on.
    `fair_max` is a fair-value override: if fair >= fair_max, jump
    straight to t4_usd regardless of edge magnitude.
    """
    base:     float
    t2_edge:  float
    t2_usd:   float
    t3_edge:  float
    t3_usd:   float
    t4_edge:  float
    t4_usd:   float
    fair_max: float


def compute_size(*, edge: float, fair: float, tiers: SizeTiers) -> float:
    """Map (edge, fair) -> USD size via discrete tiers.

    Priority: fair_max override > t4 > t3 > t2 > base.
    Half-open intervals: edge in [t2_edge, t3_edge) -> t2_usd, etc.
    """
    if fair >= tiers.fair_max:    return tiers.t4_usd
    if edge >= tiers.t4_edge:     return tiers.t4_usd
    if edge >= tiers.t3_edge:     return tiers.t3_usd
    if edge >= tiers.t2_edge:     return tiers.t2_usd
    return tiers.base
