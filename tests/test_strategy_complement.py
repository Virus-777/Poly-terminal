"""Unit tests for strategy_complement.py."""

from strategy_complement import ArbOrder, ComplementParams, complement_opportunity
from strategy_maker import BookSnapshot


def _params(margin: float = 0.03, size: float = 10.0) -> ComplementParams:
    return ComplementParams(margin=margin, size=size)


def test_no_opportunity_when_cost_above_threshold():
    book = BookSnapshot(
        up_bids={0.49: 100.0}, up_asks={0.50: 100.0},
        down_bids={0.49: 100.0}, down_asks={0.50: 100.0},
    )
    assert complement_opportunity(book, _params()) is None  # cost=1.00, margin=0.03


def test_opportunity_when_cost_below_threshold():
    """ask_up + ask_down = 0.93 → cost < 0.97 → opportunity."""
    book = BookSnapshot(
        up_bids={0.45: 100.0}, up_asks={0.46: 100.0},
        down_bids={0.46: 100.0}, down_asks={0.47: 100.0},
    )
    arb = complement_opportunity(book, _params())
    assert arb is not None
    assert arb.buy_up_at == 0.46
    assert arb.buy_down_at == 0.47


def test_size_capped_by_top_of_book_thin_side():
    """If top-of-book size on either side is smaller than params.size, use the smaller."""
    book = BookSnapshot(
        up_bids={0.45: 100.0}, up_asks={0.46: 4.0},     # only 4 shares offered
        down_bids={0.46: 100.0}, down_asks={0.47: 100.0},
    )
    arb = complement_opportunity(book, _params(size=10.0))
    assert arb is not None
    assert arb.size_usd == 4.0 * 0.46 + 4.0 * 0.47   # 4 share-pairs notional


def test_no_opportunity_on_empty_book():
    book = BookSnapshot(up_bids={}, up_asks={}, down_bids={}, down_asks={})
    assert complement_opportunity(book, _params()) is None


def test_opportunity_at_exact_threshold_excluded():
    """cost = 1.0 − margin exactly → NOT an opportunity (strict <)."""
    book = BookSnapshot(
        up_bids={0.485: 100.0}, up_asks={0.485: 100.0},
        down_bids={0.485: 100.0}, down_asks={0.485: 100.0},
    )
    assert complement_opportunity(book, _params(margin=0.03)) is None  # 0.97 + 0 → not <
