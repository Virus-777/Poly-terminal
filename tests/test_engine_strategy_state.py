import pytest

from engine import BotEngine
from models import BtcMarket


def _market(end_ts: float = 1_000_000.0) -> BtcMarket:
    return BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=end_ts,
    )


def test_on_spot_tick_appends_to_last_10_prices():
    eng = BotEngine()
    for p in [107_000, 107_010, 107_020]:
        eng._on_spot_tick(p)
    assert list(eng.state.last_10_prices) == [107_000, 107_010, 107_020]


def test_on_spot_tick_trims_last_10_prices_to_10_entries():
    eng = BotEngine()
    for i in range(15):
        eng._on_spot_tick(100_000 + i)
    assert len(eng.state.last_10_prices) == 10
    assert list(eng.state.last_10_prices) == list(range(100_005, 100_015))


def test_on_spot_tick_sets_above_band_timer_when_btc_crosses(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)              # crosses target+50
    assert eng.state.btc_above_band_since == 500.0


def test_on_spot_tick_does_not_reset_above_band_while_still_above(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)
    first = eng.state.btc_above_band_since
    monkeypatch.setattr("engine.time.time", lambda: 505.0)
    eng._on_spot_tick(100_070)              # still above
    assert eng.state.btc_above_band_since == first


def test_on_spot_tick_resets_above_band_when_btc_drops(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(100_060)
    assert eng.state.btc_above_band_since == 500.0
    eng._on_spot_tick(100_040)              # back below target+50
    assert eng.state.btc_above_band_since == 0.0


def test_on_spot_tick_sets_below_band_timer_when_btc_crosses(monkeypatch):
    eng = BotEngine()
    eng.state.market = _market()
    eng.state.target_price = 100_000
    monkeypatch.setattr("engine.time.time", lambda: 500.0)
    eng._on_spot_tick(99_940)               # crosses target-50
    assert eng.state.btc_below_band_since == 500.0


@pytest.mark.asyncio
async def test_on_spot_tick_sets_tick_event():
    eng = BotEngine()
    eng._on_spot_tick(107_000)
    assert eng._tick_event.is_set()
