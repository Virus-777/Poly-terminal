"""End-to-end paper-mode smoke test for the strategy v3 orchestrator.

Runs a synthetic 5-min window: warmup → mid-window quoting → endgame.
No real network. All side effects (orders, cancels) routed through
paper-mode short-circuits.
"""

import asyncio

import pytest

from engine import BotEngine
from models import BtcMarket


@pytest.mark.asyncio
async def test_full_window_paper_mode(monkeypatch):
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()

    start = 1_700_000_000.0   # frozen clock baseline
    end_ts = start + 300.0
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.50, down_price=0.50,
    )
    eng.state.target_price = 100.0
    eng.state.up_bids   = {0.48: 100.0}
    eng.state.up_asks   = {0.52: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.52: 100.0}

    # 30 s of warmup ticks
    for i in range(30):
        ts = start + i
        price = 100.0 + 0.01 * ((i % 3) - 1)
        eng.state.spot_history.append((ts, price))
        eng.state.btc_price = price
        await eng._check_strategy(ts, price, [price])
        # let any pending ensure_future complete
        await asyncio.sleep(0)

    # 200 s of mid-window: small noise, BTC drifts up by $0.50 by T_remaining=70.
    for i in range(30, 230):
        ts = start + i
        price = 100.0 + 0.0025 * (i - 30)
        eng.state.btc_price = price
        eng.state.spot_history.append((ts, price))
        await eng._check_strategy(ts, price, [price])
        await asyncio.sleep(0)

    # Endgame: BTC spikes to make UP clearly winning.
    for i in range(230, 300):
        ts = start + i
        price = 100.5 + 0.1 * (i - 230) / 70.0
        eng.state.btc_price = price
        # raise UP bid to make adaptive/force-flat feasible
        eng.state.up_bids = {0.85: 100.0}
        eng.state.spot_history.append((ts, price))
        await eng._check_strategy(ts, price, [price])
        await asyncio.sleep(0)

    # Drain any pending endgame cancel-sweeps. Each tick the orchestrator
    # only fires one ensure_future, so if multiple POSTED orders need to be
    # cancelled they require multiple ticks. Run extra ticks with
    # T_remaining < FORCE_FLAT_T_S, draining all pending tasks between each.
    for i in range(300, 360):
        ts = start + i
        eng.state.spot_history.append((ts, eng.state.btc_price))
        await eng._check_strategy(ts, eng.state.btc_price, [eng.state.btc_price])
        # Drain ALL pending tasks (not just one event-loop yield) so cancel
        # coroutines fully complete before the next tick.
        pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)

    # At T_remaining < 0: no stuck POSTED quotes left.
    posted_left = [
        cid for cid, t in eng.state.auto.open_orders_v3.items()
        if t.status == "POSTED"
    ]
    assert posted_left == [], f"Stuck POSTED quotes at window end: {posted_left}"

    # Inventory should be flat (force-flat triggered).
    assert eng.state.auto.inventory.is_flat()
