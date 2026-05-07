import pytest

import config
from engine import BotEngine
from models import BtcMarket


def _make_engine_with_market(end_offset=200.0):
    import time as _time
    eng = BotEngine()
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-1234",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=_time.time() + end_offset,
    )
    eng.state.target_price = 60_000.0
    eng.state.balance = 50.0
    eng._clob = object()       # truthy stand-in (no auth in test)
    return eng


def test_cap_sell_shares_paper_mode_no_haircut(monkeypatch):
    """Paper mode must NOT apply the 0.99/0.998 sell-shares haircut.

    The haircut is a live-mode safety margin against on-chain floating-point
    drift. Paper holdings have no on-chain reality, so applying it leaks 1%
    of P&L per round-trip.
    """
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    eng = _make_engine_with_market()
    capped = eng._cap_sell_shares("0xup", 10.20408)
    assert capped == pytest.approx(10.20408, abs=1e-6)


def test_cap_sell_shares_live_mode_keeps_haircut(monkeypatch):
    """Live mode without on-chain balance still applies the 0.99 haircut.

    Defends against floating-point drift when no CLOB-reported balance is
    available; flooring to 6 decimal places.
    """
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", False)
    eng = _make_engine_with_market()
    capped = eng._cap_sell_shares("0xup", 10.0)
    assert capped == pytest.approx(9.9, abs=1e-6)
