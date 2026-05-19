"""Unit tests for strategy_maker.py — pure quote-decision logic."""

from dataclasses import dataclass

from models import InventoryState
from strategy_maker import (
    BookSnapshot,
    MakerParams,
    QuoteAction,
    desired_quotes,
)


def _calm_params() -> MakerParams:
    return MakerParams(
        buffer=2.0, gamma=0.1, maker_size=5.0, maker_tp=0.02,
        reprice_threshold=0.005, max_quote_age_s=30.0, adverse_k=1.5,
        min_book_depth=20.0, extreme_guard=0.45,
    )


def _typical_book() -> BookSnapshot:
    return BookSnapshot(
        up_bids={0.48: 100.0, 0.47: 50.0},
        up_asks={0.52: 100.0, 0.53: 50.0},
        down_bids={0.48: 100.0, 0.47: 50.0},
        down_asks={0.52: 100.0, 0.53: 50.0},
    )


def test_desired_quotes_flat_posts_bids_on_both_sides():
    """With p_fair = 0.5 and a symmetric book, post BID on UP and DOWN."""
    inv = InventoryState()
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    sides = sorted([(a.token, a.side) for a in actions if a.kind == "POST"])
    assert ("0xDN", "BUY") in sides
    assert ("0xUP", "BUY") in sides


def test_desired_quotes_long_up_posts_ask_at_tp():
    """Holding UP @ $0.50 → post an ASK on UP at $0.52 (entry + TP)."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    ups = [a for a in actions if a.kind == "POST" and a.token == "0xUP"]
    assert len(ups) == 1
    assert ups[0].side == "SELL"
    assert abs(ups[0].price - 0.52) < 1e-9
    assert ups[0].size == 10.0


def test_desired_quotes_long_up_does_not_post_up_bid():
    """We already own UP — should not post a fresh BID on UP."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    up_bids = [a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY"]
    assert len(up_bids) == 0


def test_quote_action_kinds():
    """QuoteAction supports POST, CANCEL, LEAVE_ALONE."""
    a = QuoteAction(kind="POST", token="0xUP", side="BUY", price=0.49, size=5.0)
    assert a.kind == "POST"
    b = QuoteAction(kind="CANCEL", client_id="abc")
    assert b.kind == "CANCEL"
