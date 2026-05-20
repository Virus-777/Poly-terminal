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
        min_book_depth=20.0, extreme_guard=0.45, maker_tick=0.01,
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


def _calm_params_with_tick(tick: float = 0.01) -> MakerParams:
    return MakerParams(
        buffer=2.0, gamma=0.1, maker_size=5.0, maker_tp=0.02,
        reprice_threshold=0.005, max_quote_age_s=30.0, adverse_k=1.5,
        min_book_depth=20.0, extreme_guard=0.45, maker_tick=tick,
    )


def test_bid_capped_below_best_ask_when_model_wants_to_cross():
    """When reservation - half_spread > best_ask, cap the BID at best_ask - tick.

    This is the root-cause fix for the 22:45-08:25 paper run where the maker
    was posting BIDs at 0.60+ against best_ask of 0.54, instantly becoming a
    taker on every order.
    """
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.48: 100.0}, up_asks={0.54: 100.0},
        down_bids={0.48: 100.0}, down_asks={0.54: 100.0},
    )
    # With p_fair=0.65 and a small sigma, raw desired bid is ~0.65 > best_ask 0.54
    actions = desired_quotes(
        p_fair=0.65, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_bid = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY")
    # Capped at best_ask - tick = 0.54 - 0.01 = 0.53
    assert abs(up_bid.price - 0.53) < 1e-9, f"expected 0.53, got {up_bid.price}"


def test_bid_uses_model_price_when_below_cap():
    """When reservation - half_spread < best_ask - tick, use the model price."""
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.48: 100.0}, up_asks={0.54: 100.0},
        down_bids={0.48: 100.0}, down_asks={0.54: 100.0},
    )
    # With p_fair=0.50, raw desired bid ≈ 0.50 - small ≈ 0.48-0.49 < 0.53 cap
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_bid = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY")
    # Model price < cap → use model price
    assert up_bid.price < 0.53


def test_ask_floored_above_best_bid_when_holding_inventory():
    """When holding UP and the desired ASK would be at/below best_bid, floor at best_bid + tick."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.45, entry_up_ts=1000.0)
    book = BookSnapshot(
        up_bids={0.55: 100.0}, up_asks={0.60: 100.0},
        down_bids={0.40: 100.0}, down_asks={0.45: 100.0},
    )
    # entry + maker_tp = 0.45 + 0.02 = 0.47 (below best_bid 0.55)
    # reservation + half_spread depends on inventory skew; with q=10, gamma=0.1, sigma=0.001:
    # gamma * q * sigma^2 = 0.1 * 10 * 1e-6 = 1e-6 (negligible)
    # reservation ≈ p_fair = 0.50; half_spread ≈ 0.001
    # max(0.47, 0.501) = 0.501 — still below best_bid 0.55
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_ask = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "SELL")
    # Floored at best_bid + tick = 0.55 + 0.01 = 0.56
    assert abs(up_ask.price - 0.56) < 1e-9, f"expected 0.56, got {up_ask.price}"


def test_bid_skipped_when_cap_would_be_below_clip_minimum():
    """If best_ask - tick <= 0.01 (the price floor), skip posting on that side."""
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.005: 100.0}, up_asks={0.01: 100.0},  # essentially priced-out side
        down_bids={0.95: 100.0}, down_asks={0.99: 100.0},
    )
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    # UP side should not have a POST action — the cap (0.01 - 0.01 = 0.00) is below the floor.
    up_posts = [a for a in actions if a.kind == "POST" and a.token == "0xUP"]
    assert up_posts == []
