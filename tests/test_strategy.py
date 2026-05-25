from collections import deque
from dataclasses import FrozenInstanceError

import pytest

from engine import EngineState
from models import BtcMarket
from strategy import BuyUp, BuyDown, SellUp, SellDown, StratCfg, compute_actions


def test_action_types_are_frozen_dataclasses():
    a = BuyUp(trigger="strat_a")
    assert a.trigger == "strat_a"
    with pytest.raises(FrozenInstanceError):
        a.trigger = "strat_b"  # type: ignore[misc]


def test_all_four_actions_exist():
    BuyUp(trigger="strat_a")
    BuyDown(trigger="strat_b")
    SellUp(reason="take_profit")
    SellDown(reason="flush_loser")
    SellUp(reason="resolution")


def test_stratcfg_defaults_match_spec():
    c = StratCfg()
    assert c.avg_gap == 5.0
    assert c.target_gap_a == 10.0
    assert c.target_gap_b == 50.0
    assert c.b_sustain_seconds == 10.0
    assert c.take_profit == 0.08
    assert c.max_entry_price == 0.90
    assert c.min_time_to_close == 30.0
    assert c.dead_zone == 10.0
    assert c.flush_window_s == 10.0


def _state_for_window(
    *,
    btc: float,
    target: float,
    last_10: list[float] | None = None,
    up_asks: dict[float, float] | None = None,
    up_bids: dict[float, float] | None = None,
    down_asks: dict[float, float] | None = None,
    down_bids: dict[float, float] | None = None,
    paper_up=None,
    paper_down=None,
    btc_above_band_since: float = 0.0,
    btc_below_band_since: float = 0.0,
    end_ts: float = 1_000_000.0,
) -> EngineState:
    """Build an EngineState pinned for strategy tests."""
    s = EngineState()
    s.btc_price = btc
    s.target_price = target
    s.last_10_prices = deque(last_10 or [], maxlen=10)
    s.up_asks = up_asks or {}
    s.up_bids = up_bids or {}
    s.down_asks = down_asks or {}
    s.down_bids = down_bids or {}
    s.paper_up = paper_up
    s.paper_down = paper_down
    s.btc_above_band_since = btc_above_band_since
    s.btc_below_band_since = btc_below_band_since
    s.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=end_ts,
    )
    return s


def test_compute_actions_empty_state_returns_no_actions():
    s = EngineState()
    out = compute_actions(s, StratCfg(), now=0.0)
    assert out == []


def test_compute_actions_no_market_returns_no_actions():
    s = _state_for_window(btc=100_000, target=100_000)
    s.market = None
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 100)
    assert out == []
