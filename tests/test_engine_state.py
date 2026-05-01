from engine import AutoState, EngineState, Holding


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
    assert s.spot_history == []
    assert s.positions == []
    assert s.open_orders == []


def test_auto_state_defaults():
    a = AutoState()
    assert a.enabled is False
    assert a.order_type == "FOK"
    assert a.busy is False
    assert a.signal_pending is False
    assert a.buy_count == 0
    assert a.holding_up is None
    assert a.holding_down is None


def test_holding_construction():
    h = Holding(direction="UP", token="0xabc", entry_price=0.78, shares=12.5, ts="01-15 14:32")
    assert h.direction == "UP"
    assert h.shares == 12.5
