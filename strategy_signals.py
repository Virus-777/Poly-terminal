"""Strategy v2 decision functions — pure, no engine handle, no I/O."""
from __future__ import annotations

from dataclasses import dataclass

# Tolerance for float comparisons on cent-precision prices (e.g. 0.69 - 0.65
# yields 0.039999... in IEEE 754, which would spuriously fail an exact-edge
# boundary check). 1e-9 is far below price tick size (0.01) so it can't widen
# the gate in practice.
_EPS = 1e-9


@dataclass(frozen=True)
class EntryGates:
    """Tunable thresholds for the entry rule. Built once from config."""
    min_edge:        float
    max_entry_price: float
    min_book_depth:  float
    t_entry_min:     float
    t_entry_max:     float


def should_enter(
    *,
    fair:           float,
    ask:            float,
    depth_usd:      float,
    T:              float,
    has_this_side:  bool,
    has_other_side: bool,   # hedge OFF in v1 → blocks if True
    gates:          EntryGates,
) -> bool:
    """True iff this side passes every entry gate. Pure function."""
    if has_this_side:                                  return False
    if has_other_side:                                 return False    # hedge OFF
    if T < gates.t_entry_min or T > gates.t_entry_max: return False
    if ask <= 0.0 or ask > gates.max_entry_price:      return False
    if depth_usd < gates.min_book_depth:               return False
    if (fair - ask) + _EPS < gates.min_edge:           return False
    return True
