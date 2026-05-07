import pytest

from engine import BotEngine, Holding
from models import BtcMarket


def _make_market() -> BtcMarket:
    return BtcMarket(
        slug="btc-updown-5m-1234567890",
        condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1234567890.0 + 300,
    )


@pytest.mark.asyncio
async def test_market_rotation_clears_state():
    eng = BotEngine()
    eng.state.up_bids[0.5]   = 100.0
    eng.state.up_asks[0.5]   = 100.0
    eng.state.down_bids[0.5] = 100.0
    eng.state.down_asks[0.5] = 100.0
    eng.state.target_price = 78000.0
    eng.state.btc_price    = 78000.0
    eng.state.spot_history.append((1.0, 78000.0))
    eng.state.auto.holding_up = Holding("UP", "0x1", 0.78, 12.0, "01-15 14:00")
    eng.state.auto.buy_count  = 2

    await eng._on_market_rotation(_make_market())

    assert eng.state.up_bids   == {}
    assert eng.state.up_asks   == {}
    assert eng.state.down_bids == {}
    assert eng.state.down_asks == {}
    assert eng.state.target_price == 0.0
    # spot_history is preserved so the chart stays continuous across rotations.
    assert list(eng.state.spot_history) == [(1.0, 78000.0)]
    assert eng.state.auto.holding_up is None
    assert eng.state.auto.buy_count  == 0
