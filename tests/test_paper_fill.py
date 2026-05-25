import asyncio
from collections import deque

import pytest

from engine import BotEngine
from models import BtcMarket, PaperPosition
from strategy import BuyDown, BuyUp, SellDown, SellUp


# ── Sync fill tests: cover the inner _do_paper_fill semantics directly ──────


def test_do_buy_up_fills_at_best_ask(monkeypatch):
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0, 0.51: 200.0}
    monkeypatch.setattr("engine.time.time", lambda: 1234.5)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)

    eng._do_paper_fill(BuyUp(trigger="strat_a"))

    pos = eng.state.paper_up
    assert pos is not None
    assert pos.side == "up"
    assert pos.entry_price == 0.50
    assert pos.size_shares == pytest.approx(10.0)
    assert pos.entry_ts == 1234.5
    assert pos.trigger == "strat_a"
    # Balance decremented by entry size.
    assert eng.state.paper_balance == pytest.approx(45.0)  # 50 - 5


def test_do_buy_up_rejected_when_no_asks():
    eng = BotEngine()
    eng.state.up_asks = {}
    eng._do_paper_fill(BuyUp(trigger="strat_a"))
    assert eng.state.paper_up is None
    assert eng.state.paper_balance == 50.0  # untouched


def test_do_sell_up_realizes_pnl_and_credits_proceeds():
    eng = BotEngine()
    monkeypatch_size_usd(5.0)
    eng.state.paper_up = PaperPosition("up", 0.45, 11.11, 1.0, "strat_a")
    eng.state.paper_balance = 45.0  # pretend we already paid the $5 entry
    eng.state.up_bids = {0.53: 100.0, 0.52: 50.0}  # best 0.53

    eng._do_paper_fill(SellUp(reason="take_profit"))

    assert eng.state.paper_up is None
    # proceeds = 0.53 * 11.11 = 5.8883; pnl = 5.8883 - 5.0 = 0.8883
    assert eng.state.paper_realized_pnl == pytest.approx(0.8883, abs=1e-4)
    # balance = 45 + proceeds = 50.8883
    assert eng.state.paper_balance == pytest.approx(50.8883, abs=1e-4)


def test_do_sell_up_skipped_when_no_position():
    eng = BotEngine()
    eng.state.up_bids = {0.53: 100.0}
    eng._do_paper_fill(SellUp(reason="take_profit"))
    assert eng.state.paper_realized_pnl == 0.0
    assert eng.state.paper_balance == 50.0


def test_do_sell_up_rejected_when_no_bids():
    eng = BotEngine()
    eng.state.paper_up = PaperPosition("up", 0.45, 10.0, 1.0, "strat_a")
    eng.state.paper_balance = 45.0
    eng.state.up_bids = {}
    eng._do_paper_fill(SellUp(reason="take_profit"))
    assert eng.state.paper_up is not None         # held, not flushed
    assert eng.state.paper_realized_pnl == 0.0
    assert eng.state.paper_balance == 45.0        # untouched


def test_do_buy_down_and_sell_down_mirror(monkeypatch):
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.down_asks = {0.50: 100.0}
    eng._do_paper_fill(BuyDown(trigger="strat_b"))
    assert eng.state.paper_down is not None
    assert eng.state.paper_down.side == "down"
    assert eng.state.paper_balance == pytest.approx(45.0)

    eng.state.down_bids = {0.60: 100.0}
    eng._do_paper_fill(SellDown(reason="take_profit"))
    assert eng.state.paper_down is None
    # shares = 5/0.50 = 10; proceeds = 0.60 * 10 = 6.0; pnl = 1.0
    assert eng.state.paper_realized_pnl == pytest.approx(1.0)
    assert eng.state.paper_balance == pytest.approx(51.0)


# ── Dispatcher tests: latency, in-flight dedupe, balance guard ──────────────


@pytest.mark.asyncio
async def test_dispatcher_schedules_fill_after_latency(monkeypatch):
    """_apply_paper_action schedules a delayed fill, not an immediate one."""
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 20.0)   # 20ms for fast test
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0}

    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    # Fill has NOT happened yet — dispatcher just scheduled the task.
    assert eng.state.paper_up is None
    assert "up" in eng._in_flight

    await asyncio.sleep(0.05)  # > 20ms latency
    assert eng.state.paper_up is not None
    assert "up" not in eng._in_flight


@pytest.mark.asyncio
async def test_dispatcher_dedupes_in_flight_per_side(monkeypatch):
    """Second dispatch on same side while one is in flight is silently dropped."""
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 50.0)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0}

    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    eng._apply_paper_action(BuyUp(trigger="strat_b"))   # should be dropped

    await asyncio.sleep(0.1)
    # Only one fill happened — trigger is "strat_a" (the first dispatched).
    assert eng.state.paper_up is not None
    assert eng.state.paper_up.trigger == "strat_a"
    # And balance was only decremented once.
    assert eng.state.paper_balance == pytest.approx(45.0)


@pytest.mark.asyncio
async def test_dispatcher_skips_buy_when_balance_insufficient(monkeypatch):
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 10.0)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0}
    eng.state.paper_balance = 2.0   # less than entry size

    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    await asyncio.sleep(0.05)

    assert eng.state.paper_up is None
    assert "up" not in eng._in_flight
    assert eng.state.paper_balance == 2.0   # untouched


@pytest.mark.asyncio
async def test_dispatcher_up_and_down_dispatch_independently(monkeypatch):
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 20.0)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0}
    eng.state.down_asks = {0.55: 100.0}

    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    eng._apply_paper_action(BuyDown(trigger="strat_a"))
    await asyncio.sleep(0.05)

    assert eng.state.paper_up is not None
    assert eng.state.paper_down is not None
    assert eng.state.paper_balance == pytest.approx(40.0)  # 50 - 5 - 5


@pytest.mark.asyncio
async def test_dispatcher_logs_book_moved_to_empty_during_latency(monkeypatch):
    """If the book becomes empty during the 200ms wait, the fill is rejected
    and the dispatcher cleans up the in-flight slot."""
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 30.0)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.up_asks = {0.50: 100.0}

    eng._apply_paper_action(BuyUp(trigger="strat_a"))
    # Simulate book emptying mid-flight (e.g., poly_ws cleared it).
    eng.state.up_asks = {}
    await asyncio.sleep(0.05)

    assert eng.state.paper_up is None
    assert eng.state.paper_balance == 50.0  # entry refunded because fill never happened
    assert "up" not in eng._in_flight


# ── Worker integration tests ────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_worker_strategy_short_circuits_when_disabled(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", False)
    eng = BotEngine()
    await asyncio.wait_for(eng._worker_strategy(), timeout=1.0)


@pytest.mark.asyncio
async def test_worker_strategy_dispatches_actions_on_tick(monkeypatch):
    monkeypatch.setattr("engine.STRAT_ENABLED", True)
    monkeypatch.setattr("engine.STRAT_LATENCY_MS", 20.0)
    monkeypatch.setattr("engine.STRAT_SIZE_USD", 5.0)
    eng = BotEngine()
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test", condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1_000_000.0,
    )
    eng.state.btc_price = 107_500
    eng.state.target_price = 107_400
    eng.state.up_asks = {0.50: 100.0}
    eng.state.last_10_prices = deque([107_493] * 10, maxlen=10)

    monkeypatch.setattr("engine.time.time", lambda: 1_000_000.0 - 200)

    eng._tick_event.set()
    task = asyncio.create_task(eng._worker_strategy())
    await asyncio.sleep(0.1)   # > 20ms latency + scheduling slack
    eng._stopped = True
    eng._tick_event.set()
    await asyncio.wait_for(task, timeout=1.0)

    assert eng.state.paper_up is not None
    assert eng.state.paper_up.trigger == "strat_a"


# ── helpers ─────────────────────────────────────────────────────────────────


def monkeypatch_size_usd(value: float) -> None:
    """Small helper to set STRAT_SIZE_USD inline without a fixture
    (used by sync tests that don't take monkeypatch)."""
    import engine
    engine.STRAT_SIZE_USD = value
