import time as _time

import pytest

from engine import BotEngine, Holding
from models import BtcMarket


def _make_engine_with_market(end_offset=200.0):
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
    eng.state.auto.enabled = True
    eng._clob = object()       # truthy stand-in (no auth in test)
    return eng


def test_preflight_ok_passes_with_full_state():
    eng = _make_engine_with_market()
    # Need >= 30s of spot history
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0 + i * 0.1) for i in range(40)]
    assert eng._preflight_ok() is True


def test_preflight_blocks_without_clob():
    eng = _make_engine_with_market()
    eng._clob = None
    assert eng._preflight_ok() is False


def test_preflight_blocks_without_market():
    eng = _make_engine_with_market()
    eng.state.market = None
    assert eng._preflight_ok() is False


def test_preflight_blocks_without_target():
    eng = _make_engine_with_market()
    eng.state.target_price = 0.0
    assert eng._preflight_ok() is False


def test_preflight_blocks_when_balance_below_size(monkeypatch):
    import config
    from config import STRAT_AUTO_SIZE_BASE
    # Force live mode so the real-balance gate fires (paper bypasses it).
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", False)
    eng = _make_engine_with_market()
    eng.state.balance = STRAT_AUTO_SIZE_BASE - 0.01
    assert eng._preflight_ok() is False


def test_preflight_paper_mode_bypasses_balance_gate(monkeypatch):
    # Paper mode must let the strategy run end-to-end even when the real
    # wallet has no USDC — fills are synthesized in _submit_order.
    import config
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    eng = _make_engine_with_market()
    eng.state.balance = 0.0
    assert eng._preflight_ok() is True


def test_cap_sell_shares_paper_mode_no_haircut(monkeypatch):
    """Paper mode must NOT apply the 0.99/0.998 sell-shares haircut.

    The haircut is a live-mode safety margin against on-chain floating-point
    drift. Paper holdings have no on-chain reality, so applying it leaks 1%
    of P&L per round-trip.
    """
    import config
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    eng = _make_engine_with_market()
    # tracked = exactly the shares we believe we hold; paper mode returns it
    # back (modulo the 6-decimal floor).
    capped = eng._cap_sell_shares("0xup", 10.20408)
    assert capped == pytest.approx(10.20408, abs=1e-6)


def test_cap_sell_shares_live_mode_keeps_haircut(monkeypatch):
    """Live mode without on-chain balance still applies the 0.99 haircut.

    Defends against floating-point drift when no CLOB-reported balance is
    available; flooring to 6 decimal places.
    """
    import config
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", False)
    eng = _make_engine_with_market()
    # _conditional_balance_shares returns None (dummy _clob object raises
    # in the try/except) → falls into the `tracked * 0.99` branch.
    capped = eng._cap_sell_shares("0xup", 10.0)
    assert capped == pytest.approx(9.9, abs=1e-6)


def test_top_ask_with_depth_returns_min_ask_and_dollar_depth():
    eng = _make_engine_with_market()
    eng.state.up_asks = {0.65: 10.0, 0.70: 5.0}    # top ask = 0.65
    price, depth = eng._top_ask_with_depth("UP")
    assert price == 0.65
    assert depth == pytest.approx(0.65 * 10.0, abs=1e-9)


def test_top_ask_with_depth_returns_zero_when_book_empty():
    eng = _make_engine_with_market()
    eng.state.down_asks = {}
    price, depth = eng._top_ask_with_depth("DOWN")
    assert price == 0.0 and depth == 0.0


def test_iter_holdings_with_bids_pairs_holdings_with_top_bid():
    eng = _make_engine_with_market()
    eng.state.auto.holding_up = Holding("UP", "0xup", 0.50, 3.0, "01-01 00:00")
    eng.state.up_bids = {0.55: 100.0, 0.50: 50.0}      # top bid = 0.55
    pairs = list(eng._iter_holdings_with_bids())
    assert len(pairs) == 1
    holding, bid = pairs[0]
    assert holding.direction == "UP" and bid == 0.55


def test_iter_holdings_skips_when_no_holding():
    eng = _make_engine_with_market()
    assert list(eng._iter_holdings_with_bids()) == []


def test_iter_holdings_yields_zero_bid_when_book_empty():
    # Test still must yield the holding so caller's exit logic gets a chance.
    eng = _make_engine_with_market()
    eng.state.auto.holding_down = Holding("DOWN", "0xdn", 0.50, 3.0, "01-01 00:00")
    eng.state.down_bids = {}
    pairs = list(eng._iter_holdings_with_bids())
    assert len(pairs) == 1
    assert pairs[0][1] == 0.0


def test_book_sane_passes_for_normal_book():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.50: 10.0}
    eng.state.down_asks = {0.50: 10.0}    # sum = 1.00, in range
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is True


def test_book_sane_rejects_par_sum_too_low():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.40: 10.0}
    eng.state.down_asks = {0.50: 10.0}    # sum = 0.90 < 0.96
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is False


def test_book_sane_rejects_par_sum_too_high():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.60: 10.0}
    eng.state.down_asks = {0.55: 10.0}    # sum = 1.15 > 1.10
    now = _time.time()
    eng.state.spot_history = [(now - 60 + i, 60_000.0) for i in range(40)]
    assert eng._book_sane() is False


def test_book_sane_rejects_when_history_too_short():
    eng = _make_engine_with_market()
    eng.state.up_asks   = {0.50: 10.0}
    eng.state.down_asks = {0.50: 10.0}
    now = _time.time()
    # Only ~20s of history span (< 30s required)
    eng.state.spot_history = [(now - 20 + i, 60_000.0) for i in range(21)]
    assert eng._book_sane() is False


