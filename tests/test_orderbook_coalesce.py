import asyncio

import pytest

from engine import BotEngine


@pytest.mark.asyncio
async def test_burst_collapses_to_one_orderbook_event():
    eng = BotEngine()
    q = eng.subscribe()

    eng.state.up_bids = {0.40: 100.0}
    eng.state.up_asks = {0.45: 100.0}

    # Three fast updates within the 100 ms coalesce window
    eng._mark_ob_dirty()
    await asyncio.sleep(0.02)
    eng.state.up_asks = {0.46: 50.0}
    eng._mark_ob_dirty()
    await asyncio.sleep(0.02)
    eng.state.up_asks = {0.47: 25.0}
    eng._mark_ob_dirty()

    await asyncio.sleep(0.15)

    events = []
    while not q.empty():
        events.append(await q.get())
    ob_events = [e for e in events if e["type"] == "orderbook"]
    # Should be exactly 1 (all three dirty marks coalesced)
    assert len(ob_events) == 1
    # And it reflects the latest state (0.47 ask)
    assert dict(ob_events[0]["data"]["up_asks"]) == {0.47: 25.0}
