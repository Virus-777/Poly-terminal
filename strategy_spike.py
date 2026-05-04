"""Strategy v2 spike-entry decision — pure function, no project imports, no I/O."""
from __future__ import annotations

from typing import Optional


def should_spike_enter(
    *,
    change_2s:    float,
    btc_price:    float,
    target_price: float,
    threshold:    float,
) -> Optional[str]:
    """Decide whether a spike-triggered fast entry should fire.

    Returns "UP" or "DOWN" if the recent 2-3s BTC change exceeds
    `threshold` (in USD) and BTC is on a clear side of target.
    The returned side is the in-the-money-after-spike side — i.e.
    whichever direction the post-spike price favors, regardless of
    which way the spike moved.

    Returns None if `|change_2s|` is below threshold, `target_price`
    is 0, or `btc_price` exactly equals `target_price`.
    """
    if abs(change_2s) < threshold:        return None
    if target_price <= 0:                 return None
    if btc_price > target_price:          return "UP"
    if btc_price < target_price:          return "DOWN"
    return None
