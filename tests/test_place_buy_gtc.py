"""Tests for the GTC vs FAK inventory-credit accounting in _place_buy.

The strategy v3 maker strategy posts GTC bids and relies on them NOT
being credited as filled inventory until they actually match. This test
locks in that behavior.
"""

import asyncio
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket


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
    eng.state.down_asks = {0.50: 100.0}


@pytest.mark.asyncio
async def test_gtc_post_with_zero_fill_does_not_credit_inventory(monkeypatch):
    """A GTC post that didn't match anything (fill_price=0.0) leaves inventory flat."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    with patch.object(eng, "_submit_order", return_value=(True, "oid-123", 0.0)):
        ok, oid, fill = await eng._place_buy(
            "UP", "0xUP", 0.49, 5.0, "GTC", "MAKER_BID",
        )
    assert ok is True
    assert oid == "oid-123"
    assert eng.state.auto.inventory.shares_up == 0.0
    assert eng.state.auto.inventory.shares_down == 0.0


@pytest.mark.asyncio
async def test_gtc_post_with_partial_fill_credits_partial(monkeypatch):
    """A GTC post that partially matched (fill_price > 0) credits the matched portion."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    with patch.object(eng, "_submit_order", return_value=(True, "oid-456", 0.50)):
        ok, _oid, _fill = await eng._place_buy(
            "UP", "0xUP", 0.50, 5.0, "GTC", "MAKER_BID",
        )
    assert ok is True
    assert eng.state.auto.inventory.shares_up > 0


@pytest.mark.asyncio
async def test_fak_post_credits_inventory_regardless_of_fill_price(monkeypatch):
    """FAK orders ALWAYS credit on `ok` since FAK is atomic match-or-cancel."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    with patch.object(eng, "_submit_order", return_value=(True, "oid-789", 0.0)):
        ok, _oid, _fill = await eng._place_buy(
            "UP", "0xUP", 0.50, 5.0, "FAK", "MOMENT",
        )
    assert ok is True
    assert eng.state.auto.inventory.shares_up > 0
