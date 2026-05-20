"""Tests for paper-mode book-walk fill simulator (strategy._simulate_paper_fill)."""
from __future__ import annotations

import pytest

import config
from engine import BotEngine
from py_clob_client_v2.order_builder.constants import BUY, SELL


@pytest.fixture
def eng(monkeypatch):
    """Clean BotEngine with paper-mode enabled and deterministic RNG."""
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    e = BotEngine()
    # Deterministic RNG for the latency-reject probability gate.
    e._paper_rng = staticmethod(lambda: 0.5)   # type: ignore[method-assign]
    return e


def test_paper_fill_buy_single_level(eng):
    """BUY against a single-level ask book fills at exactly that level."""
    eng.state.up_asks = {0.45: 100.0}                 # 100 shares @ $0.45
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, direction="UP",
        requested_usd=4.50, requested_shares=None,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.45)


def test_paper_fill_buy_walks_book(eng):
    """BUY consumes top level then walks to next-best ask."""
    eng.state.up_asks = {0.45: 5.0, 0.46: 100.0}      # top is small
    # Buy $5 USD: top level = 5 shares * $0.45 = $2.25; remaining $2.75 at $0.46.
    # Total shares: 5 + 2.75/0.46 ≈ 5 + 5.978 = 10.978
    # Avg price: 5 / 10.978 ≈ 0.4554
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, direction="UP",
        requested_usd=5.00, requested_shares=None,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.4554, abs=0.001)


def test_paper_fill_sell_single_level(eng):
    """SELL against a single-level bid book fills at exactly that level."""
    eng.state.up_bids = {0.55: 100.0}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.55)


def test_paper_fill_sell_walks_book(eng):
    """SELL consumes top bid then walks to next-best bid."""
    eng.state.up_bids = {0.55: 3.0, 0.54: 100.0}      # top has only 3 shares
    # Sell 10 shares: 3 @ $0.55 + 7 @ $0.54
    # Avg = (3*0.55 + 7*0.54) / 10 = (1.65 + 3.78) / 10 = 0.543
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is True
    assert err is None
    assert avg_price == pytest.approx(0.543)


def test_paper_fill_buy_empty_book_returns_no_liq(eng):
    eng.state.up_asks = {}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, direction="UP",
        requested_usd=1.50, requested_shares=None,
    )
    assert ok is False
    assert err == "no_liq"
    assert avg_price == 0.0


def test_paper_fill_buy_insufficient_liq(eng):
    """Total ask liquidity < requested USD -> insufficient_liq."""
    eng.state.up_asks = {0.45: 1.0}                    # only $0.45 of liquidity
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, direction="UP",
        requested_usd=10.00, requested_shares=None,
    )
    assert ok is False
    assert err == "insufficient_liq"
    assert avg_price == 0.0


def test_paper_fill_sell_empty_book(eng):
    eng.state.up_bids = {}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is False
    assert err == "no_liq"
    assert avg_price == 0.0


def test_paper_fill_sell_insufficient_liq(eng):
    eng.state.up_bids = {0.55: 5.0}                    # only 5 shares of bid
    ok, err, avg_price = eng._simulate_paper_fill(
        side=SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
    )
    assert ok is False
    assert err == "insufficient_liq"
    assert avg_price == 0.0


def test_paper_fill_buy_down_uses_down_asks(eng):
    """Direction='DOWN' walks down_asks, not up_asks."""
    eng.state.up_asks   = {0.45: 100.0}
    eng.state.down_asks = {0.55: 100.0}
    ok, err, avg_price = eng._simulate_paper_fill(
        side=BUY, direction="DOWN",
        requested_usd=4.50, requested_shares=None,
    )
    assert ok is True
    assert avg_price == pytest.approx(0.55)


def test_submit_order_paper_buy_returns_avg_fill(eng, monkeypatch):
    """In paper mode, _submit_order returns (ok, oid, fill_price).

    The middle field is overloaded: on success it's a synthetic paper order
    ID (used by the v3 orchestrator to register OpenOrderTrack); on failure
    it's the error message.
    """
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_asks = {0.45: 100.0}
    ok, oid, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is True
    assert oid is not None and oid.startswith("paper-")
    assert fill == pytest.approx(0.45)


def test_submit_order_paper_latency_reject(eng, monkeypatch):
    """When _paper_rng returns < STRAT_PAPER_REJECT_PROB, return False."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.10)
    eng._paper_rng = staticmethod(lambda: 0.05)        # below threshold
    eng.state.up_asks = {0.45: 100.0}
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is False
    assert err == "paper_latency_reject"
    assert fill == 0.0


def test_submit_order_paper_no_liq_propagates(eng, monkeypatch):
    """Empty book in paper mode -> (False, 'no_liq', 0.0)."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_asks = {}
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=4.50, side=BUY,
    )
    assert ok is False
    assert err == "no_liq"
    assert fill == 0.0


def test_submit_order_paper_sell_returns_avg_fill(eng, monkeypatch):
    """Paper SELL through _submit_order returns (ok, paper_oid, avg_bid)."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_bids = {0.55: 100.0}
    ok, oid, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=10.0, side=SELL,
    )
    assert ok is True
    assert oid is not None and oid.startswith("paper-")
    assert fill == pytest.approx(0.55)


def test_submit_order_paper_insufficient_liq_propagates(eng, monkeypatch):
    """insufficient_liq from _simulate_paper_fill propagates through _submit_order."""
    monkeypatch.setattr(config, "STRAT_PAPER_REJECT_PROB", 0.0)
    eng.state.up_asks = {0.45: 1.0}                    # only $0.45 of liquidity
    ok, err, fill = eng._submit_order(
        token_id="UP_TOKEN", direction="UP", order_type="FOK",
        price=None, size=10.00, side=BUY,
    )
    assert ok is False
    assert err == "insufficient_liq"
    assert fill == 0.0
