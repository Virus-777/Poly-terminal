import pytest

from engine import BotEngine
from models import PaperPosition
from strategy import BuyUp, BuyDown, SellUp, SellDown


def test_apply_buy_up_fills_at_best_ask(monkeypatch):
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0, 0.51: 200.0}
    monkeypatch.setattr("engine.time.time", lambda: 1234.5)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)

    eng._apply_paper_action(BuyUp(trigger="strat_a"))

    pos = eng.state.paper_up
    assert pos is not None
    assert pos.side == "up"
    assert pos.entry_price == 0.50
    assert pos.size_shares == pytest.approx(10.0)
    assert pos.entry_ts == 1234.5
    assert pos.trigger == "strat_a"


def test_apply_buy_up_skipped_when_no_asks():
    eng = BotEngine()
    eng.state.up_asks = {}
    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    assert eng.state.paper_up is None


def test_apply_sell_up_realizes_pnl_and_clears_position():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.45, 10.0, 1.0, "strat_a")
    eng.state.up_bids = {0.53: 100.0, 0.52: 50.0}  # best 0.53

    eng._apply_paper_action(SellUp(reason="take_profit"))

    assert eng.state.paper_up is None
    # PnL = (0.53 - 0.45) * 10 = 0.80
    assert eng.state.paper_realized_pnl == pytest.approx(0.80)


def test_apply_sell_up_skipped_when_no_position():
    eng = BotEngine()
    eng.state.up_bids = {0.53: 100.0}
    eng._apply_paper_action(SellUp(reason="take_profit"))
    assert eng.state.paper_realized_pnl == 0.0


def test_apply_sell_up_skipped_when_no_bids():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.45, 10.0, 1.0, "strat_a")
    eng.state.up_bids = {}
    eng._apply_paper_action(SellUp(reason="take_profit"))
    # Position untouched, no realization.
    assert eng.state.paper_up is not None
    assert eng.state.paper_realized_pnl == 0.0


def test_apply_buy_down_and_sell_down_mirror():
    eng = BotEngine()
    eng.state.down_asks = {0.50: 100.0}
    eng._apply_paper_action(BuyDown(trigger="strat_b"))
    assert eng.state.paper_down is not None
    assert eng.state.paper_down.side == "down"

    eng.state.down_bids = {0.60: 100.0}
    eng._apply_paper_action(SellDown(reason="take_profit"))
    assert eng.state.paper_down is None
    # PnL = (0.60 - 0.50) * (5.0/0.50) = 0.10 * 10 = 1.00
    assert eng.state.paper_realized_pnl == pytest.approx(1.00)


import asyncio


@pytest.mark.asyncio
async def test_worker_strategy_short_circuits_when_disabled(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", False)
    eng = BotEngine()
    # Should return immediately, no exceptions.
    await asyncio.wait_for(eng._worker_strategy(), timeout=1.0)


@pytest.mark.asyncio
async def test_worker_strategy_dispatches_actions_on_tick(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", True)
    eng = BotEngine()
    # Set up state so Strategy A UP fires on the next tick.
    from models import BtcMarket
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test", condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1_000_000.0,
    )
    eng.state.btc_price = 107_500
    eng.state.target_price = 107_400
    eng.state.up_asks = {0.50: 100.0}
    from collections import deque
    eng.state.last_10_prices = deque([107_493] * 10, maxlen=10)

    monkeypatch.setattr("engine.time.time", lambda: 1_000_000.0 - 200)

    # Trigger one iteration then stop the loop.
    eng._tick_event.set()
    task = asyncio.create_task(eng._worker_strategy())
    await asyncio.sleep(0.05)
    eng._stopped = True
    eng._tick_event.set()
    await asyncio.wait_for(task, timeout=1.0)

    # The strategy fired BuyUp(strat_a) → paper_up populated.
    assert eng.state.paper_up is not None
    assert eng.state.paper_up.trigger == "strat_a"
