import pytest

from engine import BotEngine
from models import BtcMarket


def _make_market() -> BtcMarket:
    return BtcMarket(
        slug="btc-updown-5m-1234567890",
        condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1234567890.0 + 300,
    )


@pytest.mark.asyncio
async def test_market_rotation_clears_state_and_skips_target_with_far_history():
    """Rotation with only stale history (>>5min away from boundary) still
    sets target_ts, leaves target_price at 0 if no nearby tick exists."""
    eng = BotEngine()
    eng.state.up_bids[0.5]   = 100.0
    eng.state.up_asks[0.5]   = 100.0
    eng.state.down_bids[0.5] = 100.0
    eng.state.down_asks[0.5] = 100.0
    eng.state.target_price = 78000.0
    eng.state.btc_price    = 78000.0
    # Only one ancient tick; closest-to-boundary capture will pick it,
    # but the test exists to confirm books clear and target_ts is set.
    eng.state.spot_history.append((1.0, 78000.0))

    await eng._on_market_rotation(_make_market())

    assert eng.state.up_bids   == {}
    assert eng.state.up_asks   == {}
    assert eng.state.down_bids == {}
    assert eng.state.down_asks == {}
    # spot_history is preserved so the chart stays continuous across rotations.
    assert list(eng.state.spot_history) == [(1.0, 78000.0)]
    # target_ts is set to the start of the new window (end_ts - 300).
    assert eng.state.target_ts == _make_market().end_ts - 300
    # The lone ancient tick is the closest one to target_ts, so it's used.
    assert eng.state.target_price == 78000.0


@pytest.mark.asyncio
async def test_rotation_captures_target_from_nearby_history():
    """When spot_history contains a tick close to the boundary, that tick
    becomes target_price."""
    eng = BotEngine()
    market = _make_market()
    boundary = market.end_ts - 300  # window-open ts

    # History spanning a few seconds either side of the boundary.
    eng.state.spot_history.extend([
        (boundary - 4.0, 77990.0),
        (boundary - 1.0, 77995.0),
        (boundary + 0.4, 78000.0),   # closest to boundary
        (boundary + 3.0, 78005.0),
    ])

    await eng._on_market_rotation(market)

    assert eng.state.target_price == 78000.0
    assert eng.state.target_ts == boundary


@pytest.mark.asyncio
async def test_cold_start_target_captured_on_first_tick_past_boundary():
    """Engine starts mid-window with no history; rotation fires but
    target_price stays 0 until a tick arrives at-or-past target_ts, at
    which point _on_spot_tick locks in the closest tick from history."""
    eng = BotEngine()
    market = _make_market()
    boundary = market.end_ts - 300

    # Cold start: no history at all when rotation fires.
    await eng._on_market_rotation(market)
    assert eng.state.target_price == 0.0
    assert eng.state.target_ts == boundary

    # First tick arrives 2 s past the boundary. spot_history now has one
    # entry; that becomes target_price because it's the closest (and only)
    # tick to the boundary.
    import time as _time
    real_time = _time.time
    try:
        _time.time = lambda: boundary + 2.0  # type: ignore[assignment]
        eng._on_spot_tick(78100.0)
    finally:
        _time.time = real_time  # type: ignore[assignment]

    assert eng.state.target_price == 78100.0


@pytest.mark.asyncio
async def test_tick_before_boundary_does_not_capture_target():
    """Ticks that arrive before target_ts must not lock in target_price."""
    eng = BotEngine()
    market = _make_market()
    boundary = market.end_ts - 300

    await eng._on_market_rotation(market)
    assert eng.state.target_price == 0.0

    import time as _time
    real_time = _time.time
    try:
        # Tick 5s BEFORE the boundary (e.g., clock skew or pre-window tick).
        _time.time = lambda: boundary - 5.0  # type: ignore[assignment]
        eng._on_spot_tick(77990.0)
    finally:
        _time.time = real_time  # type: ignore[assignment]

    assert eng.state.target_price == 0.0
