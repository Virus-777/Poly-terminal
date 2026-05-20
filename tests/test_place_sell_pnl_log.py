"""Test that the auto-log shows realized PnL using actual fill prices."""

from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


def _seed(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.up_bids = {0.54: 100.0}
    eng.state.down_bids = {0.50: 100.0}


@pytest.mark.asyncio
async def test_logged_pnl_uses_actual_fill_not_limit(monkeypatch):
    """Sell at limit 0.62 with actual fill 0.54 against entry 0.60: PnL must show -0.06/sh."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed(eng)
    eng._clob = object()
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.60, entry_up_ts=1000.0,
    )
    # Capture log calls.
    log_calls: list[tuple[str, str, str]] = []
    real_log = eng.log
    def capture(src, msg, level="info"):
        log_calls.append((src, msg, level))
        real_log(src, msg, level)
    eng.log = capture

    with patch.object(eng, "_submit_order", return_value=(True, "oid-1", 0.54)):
        await eng._place_sell(
            "UP", "0xUP", 0.62, 10.0, "FAK", "TP",
        )

    # The post-fill log line must show PnL computed at fill 0.54 (not limit 0.62).
    pnl_lines = [m for (_, m, _) in log_calls if "PnL" in m and "SELL" in m]
    assert pnl_lines, f"No PnL log line found in: {log_calls}"
    # Expected actual PnL = (0.54 - 0.60) * 10 = -0.60
    last_pnl_line = pnl_lines[-1]
    assert "-0.60" in last_pnl_line or "-$0.60" in last_pnl_line, \
        f"Expected -0.60 in log, got: {last_pnl_line}"


@pytest.mark.asyncio
async def test_pre_submit_log_does_not_claim_pnl(monkeypatch):
    """The pre-submit log line (intent) must NOT include 'PnL≈'."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed(eng)
    eng._clob = object()
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.60, entry_up_ts=1000.0,
    )
    log_calls: list[str] = []
    real_log = eng.log
    def capture(src, msg, level="info"):
        log_calls.append(msg)
        real_log(src, msg, level)
    eng.log = capture

    # Mock _submit_order to NEVER return (raise before fill) — we want to inspect
    # only the pre-submit log lines.
    with patch.object(eng, "_submit_order", side_effect=RuntimeError("blocked")):
        try:
            await eng._place_sell("UP", "0xUP", 0.62, 10.0, "FAK", "TP")
        except RuntimeError:
            pass

    pre_submit_pnl_lines = [m for m in log_calls if "PnL" in m]
    assert pre_submit_pnl_lines == [], \
        f"Pre-submit logs should not claim PnL, got: {pre_submit_pnl_lines}"
