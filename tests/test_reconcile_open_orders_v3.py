"""Tests for BotEngine._reconcile_open_orders_v3 fill-detection logic.

The maker strategy posts GTC bids that may fill incrementally. This
reconciler runs inside _worker_positions_loop and translates size_matched
deltas observed in get_open_orders into auto.inventory credits.
"""

import time
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket, OpenOrderTrack


def _seed(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )


def test_no_open_orders_v3_is_noop():
    eng = BotEngine()
    _seed(eng)
    eng._reconcile_open_orders_v3([])
    assert eng.state.auto.inventory.is_flat()


def test_first_observation_credits_size_matched():
    """First time we see size_matched > 0 on a tracked order, credit the delta."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 2.5, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    # 2.5 USDC at 0.49 = ~5.10 shares
    assert eng.state.auto.inventory.shares_up > 5.0
    assert eng.state.auto.inventory.shares_up < 5.2
    assert eng.state.auto.inventory.entry_up_price == pytest.approx(0.49, abs=1e-6)
    assert eng.state.auto.open_orders_v3["oid-1"].size_matched_observed == pytest.approx(2.5)


def test_subsequent_observation_credits_only_delta():
    """When size_matched grows from 2.5 to 4.0, credit only the +1.5 delta."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
        size_matched_observed=2.5,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    eng.state.auto.inventory.shares_up = 5.10204  # ~2.5/0.49
    eng.state.auto.inventory.entry_up_price = 0.49
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 4.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    # Delta of 1.5 USDC at 0.49 = ~3.06 more shares → total ~8.16
    assert eng.state.auto.inventory.shares_up == pytest.approx(5.10204 + 1.5/0.49, abs=0.01)


def test_fully_filled_order_marked_and_removed():
    """When size_matched >= original_size, status=FILLED and order removed from open_orders_v3."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
        size_matched_observed=0.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 5.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    assert "oid-1" not in eng.state.auto.open_orders_v3


def test_untracked_order_id_is_ignored():
    """If get_open_orders returns an id we don't track, do nothing."""
    eng = BotEngine()
    _seed(eng)
    eng._reconcile_open_orders_v3([
        {"id": "untracked", "size_matched": 1.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    assert eng.state.auto.inventory.is_flat()


def test_sell_order_decrements_inventory_on_fill():
    """A tracked SELL with size_matched delta decrements inventory.shares_up."""
    eng = BotEngine()
    _seed(eng)
    eng.state.auto.inventory.shares_up = 10.0
    eng.state.auto.inventory.entry_up_price = 0.49
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="SELL",
        price=0.52, size=10.0, posted_ts=time.time(), spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    # size_matched for a SELL is in shares (not USDC). Plan assumption.
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 4.0, "original_size": 10.0, "asset_id": "0xUP"},
    ])
    assert eng.state.auto.inventory.shares_up == pytest.approx(6.0)
