"""Tests for BotEngine._cancel_order."""

import pytest

from engine import BotEngine
from models import OpenOrderTrack


@pytest.mark.asyncio
async def test_cancel_order_paper_mode_removes_from_open_orders(monkeypatch):
    """In paper mode, _cancel_order removes the entry from open_orders_v3.

    Removing (not just status=CANCELLED) is required so the orchestrator's
    reconcile loop in desired_quotes doesn't iterate the entry next tick
    and emit another CANCEL on it (infinite loop in paper mode).
    """
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    track = OpenOrderTrack(
        client_id="cid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=1000.0, spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3 = {"cid-1": track}

    ok = await eng._cancel_order("cid-1", "test")
    assert ok is True
    assert "cid-1" not in eng.state.auto.open_orders_v3
    assert track.status == "CANCELLED"


@pytest.mark.asyncio
async def test_cancel_order_unknown_id_returns_false():
    eng = BotEngine()
    ok = await eng._cancel_order("nonexistent", "test")
    assert ok is False
