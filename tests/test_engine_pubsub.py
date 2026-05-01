import asyncio

import pytest

from engine import BotEngine


@pytest.mark.asyncio
async def test_subscribe_receives_events():
    eng = BotEngine()
    q = eng.subscribe()
    eng.broadcast({"type": "test", "ts": 1.0, "data": {"x": 42}})
    ev = await asyncio.wait_for(q.get(), timeout=0.5)
    assert ev["type"] == "test"
    assert ev["data"]["x"] == 42


@pytest.mark.asyncio
async def test_unsubscribe_stops_receiving():
    eng = BotEngine()
    q = eng.subscribe()
    eng.unsubscribe(q)
    eng.broadcast({"type": "test", "ts": 1.0, "data": {}})
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(q.get(), timeout=0.05)


@pytest.mark.asyncio
async def test_full_queue_drops_oldest():
    eng = BotEngine(subscriber_queue_size=2)
    q = eng.subscribe()
    eng.broadcast({"type": "a", "ts": 1.0, "data": {}})
    eng.broadcast({"type": "b", "ts": 2.0, "data": {}})
    eng.broadcast({"type": "c", "ts": 3.0, "data": {}})  # forces drop
    received = []
    while not q.empty():
        received.append(await q.get())
    types = [e["type"] for e in received]
    # oldest ("a") was dropped
    assert types == ["b", "c"]


@pytest.mark.asyncio
async def test_initial_snapshot_has_recent_logs():
    eng = BotEngine()
    eng.log("test", "hello")
    eng.log("test", "world")
    snap = eng.snapshot()
    assert snap["type"] == "snapshot"
    assert "logs" in snap["data"]
    assert any(l["msg"] == "hello" for l in snap["data"]["logs"])
    assert "state" in snap["data"]
