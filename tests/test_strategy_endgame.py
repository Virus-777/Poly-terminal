"""Unit tests for strategy_endgame.py."""

from models import InventoryState
from strategy_endgame import (
    EndgameAction,
    EndgameParams,
    certain_winner_buy,
    force_flat,
)
from strategy_maker import BookSnapshot


def _book_with_bids(up_bid: float = 0.48, down_bid: float = 0.50) -> BookSnapshot:
    return BookSnapshot(
        up_bids={up_bid: 100.0}, up_asks={up_bid + 0.04: 100.0},
        down_bids={down_bid: 100.0}, down_asks={down_bid + 0.04: 100.0},
    )


def _params() -> EndgameParams:
    return EndgameParams(
        endgame_t_s=60.0, force_flat_t_s=20.0,
        certain_threshold=2.0, certain_min_price=0.93, certain_max_price=0.99,
        endgame_size=5.0, adaptive_cut_threshold=1.0,
    )


def test_force_flat_returns_no_action_when_flat():
    inv = InventoryState()
    actions = force_flat(book=_book_with_bids(), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert actions == []


def test_force_flat_sells_up_inventory():
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    actions = force_flat(book=_book_with_bids(up_bid=0.45), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert len(actions) == 1
    a = actions[0]
    assert a.kind == "FAK_SELL"
    assert a.token == "0xUP"
    assert a.price == 0.45
    assert a.size == 10.0


def test_force_flat_sells_both_sides_when_both_held():
    inv = InventoryState(shares_up=5.0, shares_down=8.0,
                         entry_up_price=0.50, entry_down_price=0.50,
                         entry_up_ts=1000.0, entry_down_ts=1000.0)
    actions = force_flat(book=_book_with_bids(), inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    tokens = sorted(a.token for a in actions)
    assert tokens == ["0xDN", "0xUP"]
    assert all(a.kind == "FAK_SELL" for a in actions)


def test_force_flat_skips_side_with_no_bid():
    """If a side has no bids in the book, we can't FAK out — skip it."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.50, entry_up_ts=1000.0)
    empty_book = BookSnapshot(up_bids={}, up_asks={}, down_bids={}, down_asks={})
    actions = force_flat(book=empty_book, inventory=inv,
                         up_token="0xUP", down_token="0xDN")
    assert actions == []


def test_certain_winner_skips_below_threshold():
    """|delta_sigma| < threshold → no action."""
    actions = certain_winner_buy(
        spot=100.5, open_price=100.0, sigma=0.05, T_remaining=45.0,
        book=_book_with_bids(),
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_certain_winner_buys_up_on_strong_upmove():
    """BTC up >2σ, UP ask in [0.93, 0.99] → post GTC BUY at ask."""
    # sigma=0.005 for full window, T_remaining=45s → sigma_T = 0.005 * sqrt(0.15) ≈ 0.00194
    # spot=101, open=100 → delta = 100*log(101/100) ≈ 1.0; delta_sigma ≈ 1.0/100/0.00194 ≈ 5.1
    book = BookSnapshot(
        up_bids={0.95: 100.0}, up_asks={0.97: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].kind == "GTC_BUY"
    assert actions[0].token == "0xUP"
    assert actions[0].price == 0.97


def test_certain_winner_buys_down_on_strong_downmove():
    book = BookSnapshot(
        up_bids={0.01: 100.0}, up_asks={0.03: 100.0},
        down_bids={0.95: 100.0}, down_asks={0.97: 100.0},
    )
    actions = certain_winner_buy(
        spot=99.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert len(actions) == 1
    assert actions[0].token == "0xDN"


def test_certain_winner_skips_when_ask_too_low():
    """If winning-side ask is below certain_min_price, no action — too risky a price."""
    book = BookSnapshot(
        up_bids={0.50: 100.0}, up_asks={0.80: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []


def test_certain_winner_skips_when_ask_too_high():
    """Ask above certain_max_price → no edge left."""
    book = BookSnapshot(
        up_bids={0.99: 100.0}, up_asks={0.995: 100.0},
        down_bids={0.01: 100.0}, down_asks={0.03: 100.0},
    )
    actions = certain_winner_buy(
        spot=101.0, open_price=100.0, sigma=0.005, T_remaining=45.0,
        book=book,
        up_token="0xUP", down_token="0xDN", params=_params(),
    )
    assert actions == []
