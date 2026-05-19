"""Tests for BotEngine._check_strategy orchestrator routing.

Focus is on regime-routing behavior, not the math inside the four pure
modules (those are tested independently).
"""

import asyncio
import time
from unittest.mock import AsyncMock

import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


def _seed_market(eng: BotEngine, T_remaining: float) -> None:
    end_ts = time.time() + T_remaining
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.5, down_price=0.5,
    )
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
async def test_check_strategy_no_op_during_warmup(monkeypatch):
    """T_remaining > STRAT_MID_T_MAX_S → no orchestration calls."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=290.0)  # 290 > 240
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
    eng._place_sell.assert_not_called()
    eng._cancel_order.assert_not_called()


@pytest.mark.asyncio
async def test_check_strategy_force_flat_at_t_below_force_flat(monkeypatch):
    """T ≤ force_flat_t_s with inventory → FAK sell."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=15.0)
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.50, entry_up_ts=time.time(),
    )
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])
    # Yield to the event loop so the ensure_future(_dispatch_endgame) coroutine runs.
    await asyncio.sleep(0)

    eng._place_sell.assert_called()
    args, kwargs = eng._place_sell.call_args
    # _place_sell signature is (direction, token, price, shares, order_type, reason)
    assert args[0] == "UP"


@pytest.mark.asyncio
async def test_check_strategy_busy_short_circuits(monkeypatch):
    """If auto.busy is True, no new actions are issued."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=150.0)
    eng.state.auto.busy = True
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
    eng._place_sell.assert_not_called()
    eng._cancel_order.assert_not_called()


@pytest.mark.asyncio
async def test_check_strategy_daily_kill_blocks(monkeypatch):
    """Daily-loss kill set → no new actions."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng, T_remaining=150.0)
    eng.state.auto.daily_loss_kill_at = time.time()
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))

    await eng._check_strategy(time.time(), 100.0, [100.0])

    eng._place_buy.assert_not_called()
