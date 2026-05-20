from engine import EngineState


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
