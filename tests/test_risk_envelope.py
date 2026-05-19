"""Tests for the strategy v3 risk-envelope kill switches.

Three kills:
- Single-window:   force-flat + pause when current_window_pnl < -STRAT_SINGLE_WINDOW_KILL
- Consec-loss:     30-min pause after STRAT_CONSEC_LOSS_KILL losing windows in a row
- Daily-loss:      no new posts for the rest of the day at -STRAT_DAILY_LOSS_KILL realized loss
"""

import time
from unittest.mock import AsyncMock

import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


def _make_market(T_remaining: float = 150.0) -> BtcMarket:
    end_ts = time.time() + T_remaining
    return BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.5, down_price=0.5,
    )


def _seed_market(eng: BotEngine, T_remaining: float = 150.0) -> None:
    eng.state.market = _make_market(T_remaining)
    eng.state.target_price = 100.0
    eng.state.btc_price = 100.0
    eng.state.up_bids   = {0.48: 100.0}
    eng.state.up_asks   = {0.52: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.52: 100.0}
    eng.state.spot_history.clear()
    for i in range(60):
        eng.state.spot_history.append((time.time() - 60 + i, 100.0 + 0.01 * (i % 3 - 1)))


@pytest.mark.asyncio
async def test_single_window_kill_force_flats_and_pauses(monkeypatch):
    """When window P&L drops below -STRAT_SINGLE_WINDOW_KILL, force-flat + pause to window end."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    monkeypatch.setattr("engine.STRAT_SINGLE_WINDOW_KILL", 5.0)
    eng = BotEngine()
    _seed_market(eng, T_remaining=120.0)
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -6.0   # window P&L = -6, beyond -5 threshold
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.50, entry_up_ts=time.time(),
    )
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_sell.assert_called()
    assert eng.state.auto.pause_until_ts >= eng.state.market.end_ts - 1


@pytest.mark.asyncio
async def test_on_market_rotation_increments_consec_losing_windows(monkeypatch):
    """Rotation where realized_pnl_today decreased → consec_losing_windows++."""
    monkeypatch.setattr("engine.STRAT_CONSEC_LOSS_KILL", 5)
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -1.5    # losing window
    eng.state.auto.consec_losing_windows = 2
    await eng._on_market_rotation(_make_market())
    assert eng.state.auto.consec_losing_windows == 3


@pytest.mark.asyncio
async def test_on_market_rotation_resets_consec_on_winning_window(monkeypatch):
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = 0.5
    eng.state.auto.consec_losing_windows = 4
    await eng._on_market_rotation(_make_market())
    assert eng.state.auto.consec_losing_windows == 0


@pytest.mark.asyncio
async def test_consec_loss_threshold_triggers_pause(monkeypatch):
    """Reaching consec_loss_kill → set pause_until_ts = now + 1800."""
    monkeypatch.setattr("engine.STRAT_CONSEC_LOSS_KILL", 5)
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -0.5
    eng.state.auto.consec_losing_windows = 4   # this rotation will push to 5
    t0 = time.time()
    await eng._on_market_rotation(_make_market())
    assert eng.state.auto.consec_losing_windows == 5
    assert eng.state.auto.pause_until_ts >= t0 + 1799


def test_daily_loss_kill_triggers_when_loss_exceeds_threshold(monkeypatch):
    """When -realized_pnl_today > STRAT_DAILY_LOSS_KILL, set daily_loss_kill_at."""
    monkeypatch.setattr("engine.STRAT_DAILY_LOSS_KILL", 15.0)
    eng = BotEngine()
    eng.state.auto.realized_pnl_today = -16.0
    eng.state.auto.daily_loss_kill_at = 0.0
    eng._maybe_trip_daily_kill()
    assert eng.state.auto.daily_loss_kill_at > 0.0


def test_daily_loss_kill_not_triggered_when_within_threshold(monkeypatch):
    monkeypatch.setattr("engine.STRAT_DAILY_LOSS_KILL", 15.0)
    eng = BotEngine()
    eng.state.auto.realized_pnl_today = -10.0
    eng.state.auto.daily_loss_kill_at = 0.0
    eng._maybe_trip_daily_kill()
    assert eng.state.auto.daily_loss_kill_at == 0.0
