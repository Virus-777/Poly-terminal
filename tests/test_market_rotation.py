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
    eng.state.btc_price    = 78000.0  # tie → loss, but no holdings here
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
    assert eng.state.spot_history == [(1.0, 78000.0)]
    assert eng.state.auto.holding_up is None
    assert eng.state.auto.buy_count  == 0


@pytest.mark.asyncio
async def test_market_rotation_settles_held_up_winner():
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_500.0
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # (1.0 - 0.50) * 3.0 = +1.50
    assert eng._daily_pnl.realized == pytest.approx(1.50)
    assert eng._breaker.consec_losses == 0
    assert eng.state.auto.realized_pnl_today == pytest.approx(1.50)
    assert eng.state.auto.daily_killed is False
    assert eng.state.auto.holding_up is None


@pytest.mark.asyncio
async def test_market_rotation_tie_settles_up_as_winner():
    # Polymarket resolves UP=YES on BTC_END >= BTC_START — ties go to UP.
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_000.0  # exact tie
    eng.state.auto.holding_up   = Holding("UP",   "0xup", 0.50, 3.0, "01-15 14:00")
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.50, 3.0, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # UP wins on tie: (1.0 - 0.50) * 3.0 = +1.50
    # DOWN loses on tie: (0.0 - 0.50) * 3.0 = -1.50
    # Total = 0.0 (balanced bet).
    assert eng._daily_pnl.realized == pytest.approx(0.0)
    assert eng.state.auto.holding_up   is None
    assert eng.state.auto.holding_down is None


@pytest.mark.asyncio
async def test_market_rotation_settles_held_up_loser():
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 59_500.0
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # (0.0 - 0.50) * 3.0 = -1.50
    assert eng._daily_pnl.realized == pytest.approx(-1.50)
    assert eng._breaker.consec_losses == 1
    assert eng.state.auto.realized_pnl_today == pytest.approx(-1.50)
    assert eng.state.auto.holding_up is None


@pytest.mark.asyncio
async def test_market_rotation_settles_held_down_winner():
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 59_900.0
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.45, 2.0, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # (1.0 - 0.45) * 2.0 = +1.10
    assert eng._daily_pnl.realized == pytest.approx(1.10)
    assert eng._breaker.consec_losses == 0
    assert eng.state.auto.realized_pnl_today == pytest.approx(1.10)
    assert eng.state.auto.holding_down is None


@pytest.mark.asyncio
async def test_market_rotation_settles_held_down_loser():
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_100.0
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.45, 2.0, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # (0.0 - 0.45) * 2.0 = -0.90
    assert eng._daily_pnl.realized == pytest.approx(-0.90)
    assert eng._breaker.consec_losses == 1
    assert eng.state.auto.realized_pnl_today == pytest.approx(-0.90)
    assert eng.state.auto.holding_down is None


@pytest.mark.asyncio
async def test_market_rotation_no_target_price_skips_settlement():
    eng = BotEngine()
    eng.state.target_price = 0.0  # never set for this window
    eng.state.btc_price    = 60_500.0
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    # Capture log messages emitted during rotation.
    logged: list[tuple[str, str, str]] = []
    orig_log = eng.log
    def _capture(source: str, msg: str, level: str = "info") -> None:
        logged.append((source, msg, level))
        orig_log(source, msg, level)
    eng.log = _capture  # type: ignore[assignment]

    await eng._on_market_rotation(_make_market())

    # No P&L credit — the holding is still cleared, but a warning is logged.
    assert eng._daily_pnl.realized == 0.0
    assert eng._breaker.consec_losses == 0
    assert eng.state.auto.realized_pnl_today == 0.0
    assert eng.state.auto.holding_up is None
    assert any(
        src == "auto" and lvl == "warn" and "target_price=0" in msg
        for src, msg, lvl in logged
    ), f"expected a warn log about missing target_price, got: {logged}"


@pytest.mark.asyncio
async def test_market_rotation_settles_both_sides_held():
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_100.0
    eng.state.auto.holding_up   = Holding("UP",   "0xup", 0.40, 3.75, "01-15 14:00")
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.55, 2.73, "01-15 14:00")

    await eng._on_market_rotation(_make_market())

    # UP wins:   (1.0 - 0.40) * 3.75 = +2.25
    # DOWN loses:(0.0 - 0.55) * 2.73 = -1.5015
    # Total realized = +0.7485
    expected = (1.0 - 0.40) * 3.75 + (0.0 - 0.55) * 2.73
    assert eng._daily_pnl.realized == pytest.approx(expected)
    # One winning close (UP) immediately resets consec_losses; the
    # subsequent DOWN loss bumps it back to 1. Iteration order is
    # holding_up first, then holding_down (per _on_market_rotation).
    assert eng._breaker.consec_losses == 1
    assert eng.state.auto.realized_pnl_today == pytest.approx(expected)
    assert eng.state.auto.holding_up   is None
    assert eng.state.auto.holding_down is None
    assert eng.state.auto.buy_count    == 0


@pytest.mark.asyncio
async def test_market_rotation_settled_holding_calls_log_trade(monkeypatch):
    """Window-resolution exits write a line via log_trade()."""
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 60_500.0       # UP wins
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    captured: list[str] = []
    monkeypatch.setattr(eng, "log_trade", lambda msg: captured.append(msg))

    await eng._on_market_rotation(_make_market())

    # Exactly one resolution line, formatted with the expected fields.
    assert len(captured) == 1
    line = captured[0]
    assert "resolved WIN" in line
    assert "entry=0.500" in line
    assert "settle=1" in line
    assert "pnl=" in line
    # Sign of pnl: +1.50 for this case
    assert "pnl=+1.50" in line


@pytest.mark.asyncio
async def test_market_rotation_settled_loser_calls_log_trade(monkeypatch):
    eng = BotEngine()
    eng.state.target_price = 60_000.0
    eng.state.btc_price    = 59_500.0       # UP loses
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-15 14:00")

    captured: list[str] = []
    monkeypatch.setattr(eng, "log_trade", lambda msg: captured.append(msg))

    await eng._on_market_rotation(_make_market())

    assert len(captured) == 1
    assert "resolved LOSS" in captured[0]
    assert "pnl=-1.50" in captured[0]
