"""Strategy v3 complement arbitrage sniffer.

Detects when best_ask(UP) + best_ask(DOWN) < (1 − margin). The orchestrator
fires two simultaneous FAK orders on detection — taker on both legs is
intentional because the opportunity decays in <1 s and a limit on one leg
risks single-leg fills (= directional exposure).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

from strategy_maker import BookSnapshot


@dataclass
class ComplementParams:
    margin: float    # required gap below $1
    size:   float    # max $ per leg


@dataclass
class ArbOrder:
    buy_up_at:   float
    buy_down_at: float
    shares:      float   # share-pairs to buy (same number on each side)
    size_usd:    float   # total notional across both legs


def complement_opportunity(
    book: BookSnapshot,
    params: ComplementParams,
) -> Optional[ArbOrder]:
    """Return an ArbOrder if asks-sum < (1 − margin), else None."""
    ask_up = book.best_ask("UP")
    ask_down = book.best_ask("DOWN")
    if ask_up <= 0 or ask_down <= 0:
        return None
    cost = ask_up + ask_down
    if not (cost < (1.0 - params.margin)):
        return None
    # Size by top-of-book on the thinner side, capped by params.size.
    top_up_size = book.top_ask_size("UP")
    top_down_size = book.top_ask_size("DOWN")
    max_shares_by_book = min(top_up_size, top_down_size)
    # Convert params.size ($) into a share-pair count: each pair costs `cost` dollars.
    max_shares_by_budget = params.size / cost if cost > 0 else 0.0
    shares = min(max_shares_by_book, max_shares_by_budget)
    if shares <= 0:
        return None
    size_usd = shares * (ask_up + ask_down)
    return ArbOrder(
        buy_up_at=ask_up,
        buy_down_at=ask_down,
        shares=shares,
        size_usd=size_usd,
    )
