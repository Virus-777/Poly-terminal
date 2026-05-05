"""Tests for BotEngine._intra_side_spread_ok."""
import pytest

from engine import BotEngine


def _make_engine_with_book(up_bids=None, up_asks=None,
                           down_bids=None, down_asks=None):
    eng = BotEngine()
    if up_bids is not None:    eng.state.up_bids   = dict(up_bids)
    if up_asks is not None:    eng.state.up_asks   = dict(up_asks)
    if down_bids is not None:  eng.state.down_bids = dict(down_bids)
    if down_asks is not None:  eng.state.down_asks = dict(down_asks)
    return eng


def test_tight_spread_passes():
    """1¢ spread on UP, threshold 5¢ → passes."""
    eng = _make_engine_with_book(
        up_bids={0.49: 100.0}, up_asks={0.50: 100.0},
    )
    assert eng._intra_side_spread_ok("UP", 0.05) is True


def test_wide_spread_fails():
    """10¢ spread on UP, threshold 5¢ → fails."""
    eng = _make_engine_with_book(
        up_bids={0.40: 100.0}, up_asks={0.50: 100.0},
    )
    assert eng._intra_side_spread_ok("UP", 0.05) is False


def test_empty_bid_fails():
    """No bid → can't compute spread → defensive False."""
    eng = _make_engine_with_book(up_asks={0.50: 100.0})
    assert eng._intra_side_spread_ok("UP", 0.05) is False


def test_empty_ask_fails():
    eng = _make_engine_with_book(up_bids={0.49: 100.0})
    assert eng._intra_side_spread_ok("UP", 0.05) is False


def test_exact_threshold_inclusive():
    """5¢ spread vs 5¢ threshold → passes (inclusive boundary)."""
    eng = _make_engine_with_book(
        up_bids={0.45: 100.0}, up_asks={0.50: 100.0},
    )
    assert eng._intra_side_spread_ok("UP", 0.05) is True
