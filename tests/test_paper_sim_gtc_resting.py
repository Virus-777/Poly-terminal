"""Test that paper-mode GTC orders rest on the book when they don't cross."""

from engine import BotEngine
from models import BtcMarket


def _seed_book(eng: BotEngine):
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.up_bids = {0.48: 100.0}
    eng.state.up_asks = {0.54: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.54: 100.0}


def test_gtc_buy_below_ask_does_not_fill():
    """GTC BUY at limit 0.49 (best_ask=0.54) → rests on book, fill_price=0.0."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.49, order_type="GTC",
    )
    assert ok is True
    assert err is None
    assert fill == 0.0  # signal: posted, not filled


def test_gtc_buy_at_or_above_ask_fills():
    """GTC BUY at limit 0.55 (best_ask=0.54) → crosses spread, fills at 0.54."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.55, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.54  # best ask is touched


def test_gtc_sell_above_bid_does_not_fill():
    """GTC SELL at limit 0.55 (best_bid=0.48) → rests on book, fill_price=0.0."""
    from config import _SELL
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
        limit_price=0.55, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.0


def test_gtc_sell_at_or_below_bid_fills():
    """GTC SELL at limit 0.47 (best_bid=0.48) → crosses, fills at 0.48."""
    from config import _SELL
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
        limit_price=0.47, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.48


def test_fak_order_walks_book_regardless_of_limit():
    """FAK orders are taker semantics — fill at the book even when limit doesn't matter."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.55, order_type="FAK",
    )
    assert ok is True
    assert fill == 0.54


def test_no_limit_price_keeps_legacy_market_walk():
    """Backwards compat: if limit_price is None, walk the book as before (market order)."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=None, order_type="FAK",
    )
    assert ok is True
    assert fill == 0.54
