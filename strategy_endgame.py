"""Strategy v3 end-of-window logic: force-flat, certain-winner, adaptive exit.

Pure module — no engine handle, no async. The orchestrator translates
EndgameAction outputs into the appropriate engine calls.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from models import InventoryState
from strategy_maker import BookSnapshot


@dataclass
class EndgameParams:
    endgame_t_s:            float
    force_flat_t_s:         float
    certain_threshold:      float
    certain_min_price:      float
    certain_max_price:      float
    endgame_size:           float
    adaptive_cut_threshold: float


@dataclass
class EndgameAction:
    kind:  str                       # "FAK_SELL" | "GTC_BUY"
    token: str
    price: float
    size:  float
    reason: str = ""


def force_flat(
    *,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
) -> list[EndgameAction]:
    """Emit FAK sells for any non-zero inventory at end-of-window."""
    actions: list[EndgameAction] = []
    if inventory.shares_up > 0:
        bid = book.best_bid("UP")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=up_token,
                price=bid, size=inventory.shares_up,
                reason="FORCE_FLAT",
            ))
    if inventory.shares_down > 0:
        bid = book.best_bid("DOWN")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=down_token,
                price=bid, size=inventory.shares_down,
                reason="FORCE_FLAT",
            ))
    return actions
