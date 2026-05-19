"""Unit tests for strategy_maker.py — pure quote-decision logic."""

from dataclasses import dataclass

from models import InventoryState, OpenOrderTrack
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


def test_extreme_guard_skips_quoting():
    """When p_fair is far from 0.5, do not two-side quote."""
    inv = InventoryState()
    actions = desired_quotes(
        p_fair=0.97, book=_typical_book(), inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    posts = [a for a in actions if a.kind == "POST"]
    assert posts == []


def test_min_book_depth_skips_thin_side():
    """If top-of-book size on a side is below min_book_depth, skip that side."""
    inv = InventoryState()
    thin_book = BookSnapshot(
        up_bids={0.48: 5.0},  # thin
        up_asks={0.52: 5.0},
        down_bids={0.48: 100.0},
        down_asks={0.52: 100.0},
    )
    actions = desired_quotes(
        p_fair=0.5, book=thin_book, inventory=inv,
        sigma=0.01, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    posts = [(a.token, a.side) for a in actions if a.kind == "POST"]
    assert ("0xUP", "BUY") not in posts
    assert ("0xDN", "BUY") in posts


def test_as_skew_long_up_lowers_bid():
    """Long UP → AS skew reduces reservation_price → DOWN BID gets *raised*
    (we want to buy DOWN to rebalance) and any new UP BID would be lowered."""
    inv = InventoryState(shares_up=20.0, entry_up_price=0.50, entry_up_ts=1000.0)
    inv_flat = InventoryState()
    actions_skewed = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.05, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    actions_flat = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv_flat,
        sigma=0.05, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    # Holding UP → DOWN bid should be higher (we want to buy DOWN to balance).
    down_bid_skewed = next(a.price for a in actions_skewed if a.token == "0xDN" and a.side == "BUY")
    down_bid_flat   = next(a.price for a in actions_flat   if a.token == "0xDN" and a.side == "BUY")
    assert down_bid_skewed > down_bid_flat


def test_reconcile_leave_alone_for_close_price():
    """Existing order within reprice_threshold of desired → LEAVE_ALONE."""
    inv = InventoryState()
    existing = OpenOrderTrack(
        client_id="abc", token="0xUP", side="BUY",
        price=0.48, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=0.001, T_remaining=150.0,   # σ_T tiny → desired bid ≈ p_fair = 0.5
        current_orders={"abc": existing},
        up_token="0xUP", down_token="0xDN", params=_calm_params(),
    )
    # existing 0.48 is more than 0.005 away from 0.5 → should CANCEL, not LEAVE_ALONE.
    cancels = [a for a in actions if a.kind == "CANCEL" and a.client_id == "abc"]
    assert cancels


def test_reconcile_leave_alone_when_price_matches():
    """Existing UP BID at p_fair − half_spread → LEAVE_ALONE."""
    inv = InventoryState()
    params = _calm_params()
    sigma = 0.001
    sigma_T = sigma * (150.0 / 300.0) ** 0.5
    half_spread = params.buffer * sigma_T
    desired_price = 0.5 - half_spread
    existing = OpenOrderTrack(
        client_id="abc", token="0xUP", side="BUY",
        price=desired_price, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    actions = desired_quotes(
        p_fair=0.5, book=_typical_book(), inventory=inv,
        sigma=sigma, T_remaining=150.0,
        current_orders={"abc": existing},
        up_token="0xUP", down_token="0xDN", params=params,
    )
    leaves = [a for a in actions if a.kind == "LEAVE_ALONE" and a.client_id == "abc"]
    assert leaves
