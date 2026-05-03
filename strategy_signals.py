"""Strategy v2 decision functions — pure, no engine handle, no I/O."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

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


@dataclass(frozen=True)
class ExitGates:
    tp_per_share:       float
    sl_per_share:       float    # positive USD value (e.g. 0.067 for -6.7c)
    deep_itm_threshold: float    # bid level that locks the hold-to-resolution branch
    t_timeout_exit:     float


@dataclass(frozen=True)
class ExitDecision:
    reason:     str          # "TP" | "SL" | "Timeout"
    sell_price: float


# T_DEEP_ITM_MAX is the T-window in which deep-ITM hold can suppress non-TP exits.
T_DEEP_ITM_MAX = 30.0


def should_exit(
    *,
    entry_price: float,
    top_bid:     float,
    T:           float,
    gates:       ExitGates,
) -> Optional[ExitDecision]:
    """Returns ExitDecision to sell, or None to hold.

    Priority (per design pick 4a):
      1. Take Profit  (always wins when triggered)
      2. Deep-ITM hold (T <= 30 and bid >= 0.92)  → suppresses Timeout/SL
      3. Timeout      (T <= t_timeout_exit)        → flatten before close
      4. Stop Loss
    """
    if top_bid <= 0.0:
        return None

    pnl_per_share = top_bid - entry_price

    # 1. Take profit
    if pnl_per_share + _EPS >= gates.tp_per_share:
        return ExitDecision(reason="TP", sell_price=top_bid)

    # 2. Deep-ITM hold
    if T <= T_DEEP_ITM_MAX + _EPS and top_bid + _EPS >= gates.deep_itm_threshold:
        return None

    # 3. Time-stop
    if T <= gates.t_timeout_exit + _EPS:
        return ExitDecision(reason="Timeout", sell_price=top_bid)

    # 4. Stop loss
    if pnl_per_share <= -gates.sl_per_share + _EPS:
        return ExitDecision(reason="SL", sell_price=top_bid)

    return None
