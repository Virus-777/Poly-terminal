"""Strategy v3 end-of-window logic: force-flat, certain-winner, adaptive exit.

Pure module — no engine handle, no async. The orchestrator translates
EndgameAction outputs into the appropriate engine calls.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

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


def certain_winner_buy(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Post a GTC limit BUY on the near-certain winning side."""
    if sigma <= 0 or T_remaining <= 0 or open_price <= 0:
        return []
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        return []
    delta_sigma = math.log(spot / open_price) / sigma_T
    if abs(delta_sigma) <= params.certain_threshold:
        return []
    if delta_sigma > 0:
        winning_token = up_token
        ask = book.best_ask("UP")
    else:
        winning_token = down_token
        ask = book.best_ask("DOWN")
    if not (params.certain_min_price <= ask <= params.certain_max_price):
        return []
    return [EndgameAction(
        kind="GTC_BUY", token=winning_token,
        price=ask, size=params.endgame_size,
        reason="CERTAIN_WINNER",
    )]


def adaptive_exit(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Cut adversely-held inventory in mid-endgame; hold winners."""
    if inventory.is_flat():
        return []
    if sigma <= 0 or T_remaining <= 0 or open_price <= 0:
        return []
    sigma_T = sigma * math.sqrt(T_remaining / 300.0)
    if sigma_T <= 0:
        return []
    delta_sigma = math.log(spot / open_price) / sigma_T
    actions: list[EndgameAction] = []
    # Long UP and delta_sigma is negative beyond cut → cut UP.
    if inventory.shares_up > 0 and delta_sigma < -params.adaptive_cut_threshold:
        bid = book.best_bid("UP")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=up_token,
                price=bid, size=inventory.shares_up,
                reason="ADAPTIVE_CUT",
            ))
    # Long DOWN and delta_sigma is positive beyond cut → cut DOWN.
    if inventory.shares_down > 0 and delta_sigma > params.adaptive_cut_threshold:
        bid = book.best_bid("DOWN")
        if bid > 0:
            actions.append(EndgameAction(
                kind="FAK_SELL", token=down_token,
                price=bid, size=inventory.shares_down,
                reason="ADAPTIVE_CUT",
            ))
    return actions


def endgame_action(
    *,
    spot: float,
    open_price: float,
    sigma: float,
    T_remaining: float,
    book: BookSnapshot,
    inventory: InventoryState,
    up_token: str,
    down_token: str,
    params: EndgameParams,
) -> list[EndgameAction]:
    """Top-level endgame router. Force-flat wins at T ≤ force_flat_t_s.

    Otherwise: adaptive_exit on existing inventory, OR certain_winner_buy if flat.
    """
    if T_remaining <= params.force_flat_t_s:
        return force_flat(
            book=book, inventory=inventory,
            up_token=up_token, down_token=down_token,
        )
    # We are in [force_flat_t_s, endgame_t_s].
    if not inventory.is_flat():
        return adaptive_exit(
            spot=spot, open_price=open_price, sigma=sigma, T_remaining=T_remaining,
            book=book, inventory=inventory,
            up_token=up_token, down_token=down_token, params=params,
        )
    return certain_winner_buy(
        spot=spot, open_price=open_price, sigma=sigma, T_remaining=T_remaining,
        book=book, up_token=up_token, down_token=down_token, params=params,
    )
