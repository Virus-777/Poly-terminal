from engine import EngineState


def test_engine_state_defaults():
    s = EngineState()
    assert s.btc_price == 0.0
    assert s.btc_prev == 0.0
    assert s.target_price == 0.0
    assert s.spot_connected is False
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

    # Strategy v4 state
    from collections import deque
    assert isinstance(s.last_10_prices, deque)
    assert s.last_10_prices.maxlen == 10
    assert list(s.last_10_prices) == []
    assert s.paper_up is None
    assert s.paper_down is None
    assert s.btc_above_band_since == 0.0
    assert s.btc_below_band_since == 0.0
    assert s.paper_realized_pnl == 0.0
