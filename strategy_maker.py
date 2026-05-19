"""Strategy v3 mid-window maker quote generator.

Pure decision module: given a fair-value estimate, the order book, current
inventory, and existing resting orders, return the list of POST / CANCEL /
LEAVE_ALONE actions the orchestrator should reconcile.

Engine handles the actual order submission; this file makes no async calls,
holds no state, and never imports BotEngine.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional

from models import InventoryState, OpenOrderTrack


@dataclass
class BookSnapshot:
    """Trimmed copy of the four CLOB level-2 dicts at one tick."""
    up_bids:    dict[float, float]
    up_asks:    dict[float, float]
    down_bids:  dict[float, float]
    down_asks:  dict[float, float]

    def best_bid(self, side: str) -> float:
        d = self.up_bids if side == "UP" else self.down_bids
        return max(d.keys()) if d else 0.0

    def best_ask(self, side: str) -> float:
        d = self.up_asks if side == "UP" else self.down_asks
        return min(d.keys()) if d else 0.0

    def top_bid_size(self, side: str) -> float:
        d = self.up_bids if side == "UP" else self.down_bids
        return d[max(d.keys())] if d else 0.0

    def top_ask_size(self, side: str) -> float:
        d = self.up_asks if side == "UP" else self.down_asks
        return d[min(d.keys())] if d else 0.0


@dataclass
class MakerParams:
    """Maker quoting parameters, all sourced from STRAT_* config vars."""
    buffer:            float
    gamma:             float
    maker_size:        float
    maker_tp:          float
    reprice_threshold: float
    max_quote_age_s:   float
    adverse_k:         float
    min_book_depth:    float
    extreme_guard:     float


@dataclass
class QuoteAction:
    """One desired action emitted by `desired_quotes`."""
    kind:      str                       # "POST" | "CANCEL" | "LEAVE_ALONE"
    token:     Optional[str] = None      # POST/LEAVE_ALONE only
    side:      Optional[str] = None      # POST/LEAVE_ALONE only — "BUY" | "SELL"
    price:     Optional[float] = None    # POST only
    size:      Optional[float] = None    # POST only
    client_id: Optional[str] = None      # CANCEL/LEAVE_ALONE only


def _clip_price(p: float) -> float:
    return max(0.01, min(0.99, p))


def desired_quotes(
    *,
    p_fair: float,
    book: BookSnapshot,
    inventory: InventoryState,
    sigma: float,
    T_remaining: float,
    current_orders: dict[str, OpenOrderTrack],
    up_token: str,
    down_token: str,
    params: MakerParams,
) -> list[QuoteAction]:
    """Compute the desired quote actions for the current tick.

    Returns a list of QuoteActions. The orchestrator translates each to an
    engine call (_place_buy / _place_sell / _cancel_order) and reconciles
    with `current_orders`.

    This basic implementation:
      - posts a BID on any side we don't currently hold inventory of;
      - posts an ASK on any side we *do* hold inventory of, at entry+TP.
    AS inventory skew, extreme-guard and min-book-depth are added in Task 7.
    """
    actions: list[QuoteAction] = []

    sigma_T = sigma * math.sqrt(max(T_remaining, 0.0) / 300.0)
    half_spread = params.buffer * sigma_T

    # UP side
    if inventory.shares_up <= 0:
        # No UP inventory → consider posting a BID.
        bid_price = _clip_price(p_fair - half_spread)
        actions.append(QuoteAction(
            kind="POST", token=up_token, side="BUY",
            price=bid_price, size=params.maker_size,
        ))
    else:
        # We hold UP → post an ASK at entry + TP.
        ask_price = _clip_price(inventory.entry_up_price + params.maker_tp)
        actions.append(QuoteAction(
            kind="POST", token=up_token, side="SELL",
            price=ask_price, size=inventory.shares_up,
        ))

    # DOWN side (mirror)
    p_fair_down = 1.0 - p_fair
    if inventory.shares_down <= 0:
        bid_price = _clip_price(p_fair_down - half_spread)
        actions.append(QuoteAction(
            kind="POST", token=down_token, side="BUY",
            price=bid_price, size=params.maker_size,
        ))
    else:
        ask_price = _clip_price(inventory.entry_down_price + params.maker_tp)
        actions.append(QuoteAction(
            kind="POST", token=down_token, side="SELL",
            price=ask_price, size=inventory.shares_down,
        ))

    return actions
