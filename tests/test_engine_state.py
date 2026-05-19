from engine import AutoState, EngineState
from models import InventoryState


def test_engine_state_defaults():
    s = EngineState()
    assert s.btc_price == 0.0
    assert s.btc_prev == 0.0
    assert s.target_price == 0.0
    assert s.pyth_connected is False
    assert s.poly_connected is False
    assert s.clob_authenticated is False
    assert s.balance == -1.0
    assert s.market is None
    assert s.up_bids == {}
    assert s.up_asks == {}
    assert s.down_bids == {}
    assert s.down_asks == {}
    assert list(s.spot_history) == []
    assert s.positions == []
    assert s.open_orders == []


def test_auto_state_defaults():
    a = AutoState()
    assert a.enabled is False
    assert a.order_type == "FAK"
    assert a.busy is False
    assert a.buy_count == 0
    assert a.inventory.is_flat()


def test_inventory_state_construction():
    inv = InventoryState(shares_up=12.5, entry_up_price=0.78)
    assert inv.shares_up == 12.5
    assert inv.entry_up_price == 0.78
    assert not inv.is_flat()
