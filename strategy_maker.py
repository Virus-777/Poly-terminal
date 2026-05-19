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

    Implements:
      - Avellaneda-Stoikov reservation_price = p_fair − γ × q × σ²
      - half_spread = BUFFER × σ_T + γ × σ² / 2
      - Extreme guard: skip when |p_fair − 0.5| > extreme_guard
      - Min book depth: skip a side if top-of-book size < min_book_depth
      - Reconcile against current_orders → POST / CANCEL / LEAVE_ALONE
    """
    actions: list[QuoteAction] = []

    # Extreme guard: when the market is one-sided, do not two-sided quote.
    if abs(p_fair - 0.5) > params.extreme_guard:
        # Still cancel any existing maker orders so we don't leave stale quotes.
        for cid in current_orders:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))
        return actions

    sigma_T = sigma * math.sqrt(max(T_remaining, 0.0) / 300.0)
    q = inventory.net_q()
    reservation = p_fair - params.gamma * q * (sigma ** 2)
    half_spread = params.buffer * sigma_T + (params.gamma * (sigma ** 2)) / 2.0

    desired: dict[tuple[str, str], tuple[float, float]] = {}

    # UP side
    if inventory.shares_up <= 0:
        if book.top_bid_size("UP") >= params.min_book_depth and book.top_ask_size("UP") >= params.min_book_depth:
            desired[(up_token, "BUY")] = (_clip_price(reservation - half_spread), params.maker_size)
    else:
        desired[(up_token, "SELL")] = (
            _clip_price(max(inventory.entry_up_price + params.maker_tp,
                            reservation + half_spread)),
            inventory.shares_up,
        )

    # DOWN side — mirror around (1 − reservation)
    reservation_down = 1.0 - reservation
    if inventory.shares_down <= 0:
        if book.top_bid_size("DOWN") >= params.min_book_depth and book.top_ask_size("DOWN") >= params.min_book_depth:
            desired[(down_token, "BUY")] = (_clip_price(reservation_down - half_spread), params.maker_size)
    else:
        desired[(down_token, "SELL")] = (
            _clip_price(max(inventory.entry_down_price + params.maker_tp,
                            reservation_down + half_spread)),
            inventory.shares_down,
        )

    # Reconcile against current_orders. Match existing → desired by (token, side).
    matched_keys: set[tuple[str, str]] = set()
    for cid, order in current_orders.items():
        key = (order.token, order.side)
        if key not in desired:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))
            continue
        target_price, _target_size = desired[key]
        if abs(order.price - target_price) <= params.reprice_threshold:
            actions.append(QuoteAction(kind="LEAVE_ALONE", client_id=cid))
            matched_keys.add(key)
        else:
            actions.append(QuoteAction(kind="CANCEL", client_id=cid))

    # POST whichever desired entries weren't already matched-and-left-alone.
    for (token, side), (price, size) in desired.items():
        if (token, side) in matched_keys:
            continue
        actions.append(QuoteAction(
            kind="POST", token=token, side=side, price=price, size=size,
        ))

    return actions
