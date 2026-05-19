"""Tests for the new strategy-v3 dataclasses in models.py."""

from models import OpenOrderTrack, InventoryState, SigmaState


def test_open_order_track_defaults():
    t = OpenOrderTrack(
        client_id="abc",
        token="0x1",
        side="BUY",
        price=0.49,
        size=5.0,
        posted_ts=1700000000.0,
        spot_at_post=104000.0,
    )
    assert t.status == "POSTED"
    assert t.size_matched_observed == 0.0


def test_inventory_state_defaults():
    inv = InventoryState()
    assert inv.shares_up == 0.0
    assert inv.shares_down == 0.0
    assert inv.entry_up_price == 0.0
    assert inv.entry_down_price == 0.0
    assert inv.entry_up_ts == 0.0
    assert inv.entry_down_ts == 0.0


def test_inventory_state_flat_helper():
    inv = InventoryState()
    assert inv.is_flat()
    inv.shares_up = 10.0
    assert not inv.is_flat()


def test_inventory_state_net_q():
    inv = InventoryState(shares_up=10.0, shares_down=3.0)
    assert inv.net_q() == 7.0


def test_sigma_state_defaults():
    s = SigmaState()
    assert s.last_computed_ts == 0.0
    assert s.last_sigma == 0.0
    assert s.history_window_s == 0.0
