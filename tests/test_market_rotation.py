import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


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
    import time
    eng.state.auto.inventory = InventoryState(shares_up=12.0, entry_up_price=0.78, entry_up_ts=time.time())
    eng.state.auto.buy_count  = 2

    await eng._on_market_rotation(_make_market())

    assert eng.state.up_bids   == {}
    assert eng.state.up_asks   == {}
    assert eng.state.down_bids == {}
    assert eng.state.down_asks == {}
    assert eng.state.target_price == 0.0
    # spot_history is preserved so the chart stays continuous across rotations.
    assert list(eng.state.spot_history) == [(1.0, 78000.0)]
    assert eng.state.auto.inventory.is_flat()
    assert eng.state.auto.buy_count  == 0
