"""Tests for the auto.busy interlock during v3 dispatcher coroutines.

After a v3 dispatcher (e.g., _dispatch_maker_post) calls _place_buy and
registers the resulting OpenOrderTrack, auto.busy MUST remain True
until the dispatcher returns. Otherwise a concurrent Pyth tick can
fire _check_strategy and double-post.
"""

import asyncio
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket
from strategy_maker import QuoteAction


def _seed_market(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.btc_price = 101.0
    eng.state.balance = 100.0
    eng.state.up_asks = {0.50: 100.0}


@pytest.mark.asyncio
async def test_dispatch_maker_post_holds_busy_through_track_registration(monkeypatch):
    """auto.busy is True from before _place_buy until after the OpenOrderTrack is added."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng)
    eng.state.auto.busy = True  # set by orchestrator before calling _dispatch_maker_post

    captured_busy_values: list[bool] = []

    async def fake_place_buy(*args, **kwargs):
        # Snapshot busy state inside _place_buy: it MUST still be True
        # (manage_busy=False means the dispatcher owns the lock).
        captured_busy_values.append(eng.state.auto.busy)
        return True, "oid-x", 0.0

    eng._place_buy = fake_place_buy

    action = QuoteAction(kind="POST", token="0xUP", side="BUY", price=0.49, size=5.0)
    await eng._dispatch_maker_post(action, eng.state.market, spot_now=101.0)

    # Inside _place_buy, busy stayed True.
    assert captured_busy_values == [True]
    # After dispatcher returns, busy is released.
    assert eng.state.auto.busy is False
    # The track was registered while busy was held.
    assert "oid-x" in eng.state.auto.open_orders_v3


@pytest.mark.asyncio
async def test_place_buy_default_resets_busy(monkeypatch):
    """When called directly (e.g., from manual REST handler), _place_buy still resets busy."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    eng.state.auto.busy = True
    with patch.object(eng, "_submit_order", return_value=(True, "oid-y", 0.0)):
        await eng._place_buy("UP", "0xUP", 0.50, 5.0, "FAK", "MANUAL")
    assert eng.state.auto.busy is False  # default manage_busy=True applied
