from collections import deque
from dataclasses import FrozenInstanceError

import pytest

from engine import EngineState
from models import BtcMarket, PaperPosition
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


def test_strat_a_up_fires_under_canonical_conditions():
    s = _state_for_window(
        btc=107_500,                        # 7 above avg (102), 10+ above target+10
        target=107_400,                     # avg-target gap = 92 (way > 10)
        last_10=[107_493] * 10,             # avg = 107_493 (5+ below btc)
        up_asks={0.50: 100.0},              # under 0.90
        end_ts=1_000_000.0,
    )
    # time_to_close = 200s (> 30), abs(btc-target)=100 (>= 10)
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 200)
    assert out == [BuyUp(trigger="strat_a")]


def test_strat_a_up_blocked_by_warmup():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 9,              # only 9 entries, not 10
        up_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_dead_zone():
    s = _state_for_window(
        btc=107_405, target=107_400,        # gap = 5, < 10 = dead zone
        last_10=[107_400] * 10,
        up_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_max_entry_price():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.95: 100.0},              # > 0.90
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_by_min_time_to_close():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.50: 100.0},
    )
    # t_remaining = 20s < 30s
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 20) == []


def test_strat_a_up_blocked_by_existing_position():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={0.50: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_999.0, "strat_a"),
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_when_no_ask_liquidity():
    s = _state_for_window(
        btc=107_500, target=107_400,
        last_10=[107_493] * 10,
        up_asks={},                          # empty book
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_up_blocked_when_target_not_set():
    """Cold start: target_price not yet captured (=0.0). No entry should fire."""
    s = _state_for_window(
        btc=107_500,
        target=0.0,                          # target not yet captured
        last_10=[107_493] * 10,
        up_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_down_fires_under_canonical_conditions():
    s = _state_for_window(
        btc=107_300,                        # 7 below avg (107)
        target=107_400,
        last_10=[107_307] * 10,             # avg = 107_307 (10+ below target-10)
        down_asks={0.50: 100.0},
    )
    out = compute_actions(s, StratCfg(), now=1_000_000.0 - 200)
    assert out == [BuyDown(trigger="strat_a")]


def test_strat_a_down_blocked_by_dead_zone():
    s = _state_for_window(
        btc=107_395, target=107_400,        # gap = 5, < 10 = dead zone
        last_10=[107_400] * 10,
        down_asks={0.50: 100.0},
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_a_down_blocked_by_existing_position():
    s = _state_for_window(
        btc=107_300, target=107_400,
        last_10=[107_307] * 10,
        down_asks={0.50: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_999.0, "strat_a"),
    )
    assert compute_actions(s, StratCfg(), now=1_000_000.0 - 200) == []


def test_strat_b_up_fires_after_10s_continuous_above_band():
    s = _state_for_window(
        btc=107_460,                        # above target+50
        target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
    )
    # now=999_911 → 11s since first crossing (>= 10)
    out = compute_actions(s, StratCfg(), now=999_911.0)
    # Strat A also might fire here if last_10 is empty — but warmup gate blocks it.
    assert BuyUp(trigger="strat_b") in out


def test_strat_b_up_does_not_fire_at_9s():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_902.0,
    )
    # now=999_911 → 9s since first crossing (< 10)
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_does_not_fire_if_band_since_is_zero():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=0.0,           # never crossed (or reset)
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_existing_position():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
        paper_up=PaperPosition("up", 0.50, 10.0, 999_900.0, "strat_b"),
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_max_entry_price():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.95: 100.0},              # > 0.90
        btc_above_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyUp(trigger="strat_b") not in out


def test_strat_b_up_blocked_by_min_time_to_close():
    s = _state_for_window(
        btc=107_460, target=107_400,
        up_asks={0.70: 100.0},
        btc_above_band_since=999_870.0,
        end_ts=999_900.0,
    )
    # t_remaining = 11s (< 30s)
    out = compute_actions(s, StratCfg(), now=999_889.0)
    assert BuyUp(trigger="strat_b") not in out


def test_only_one_buy_up_when_both_strategies_would_fire():
    """During a strong sustained breakout both A and B can match.
    The spec mandates A wins (first evaluated)."""
    s = _state_for_window(
        btc=107_460,                        # also > avg+5
        target=107_400,                     # also avg > target+10 below
        last_10=[107_450] * 10,             # avg = 107_450
        up_asks={0.70: 100.0},
        btc_above_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    up_buys = [a for a in out if isinstance(a, BuyUp)]
    assert up_buys == [BuyUp(trigger="strat_a")]


def test_strat_b_down_fires_after_10s_continuous_below_band():
    s = _state_for_window(
        btc=107_340,                        # target-60, below target-50
        target=107_400,
        down_asks={0.70: 100.0},
        btc_below_band_since=999_900.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyDown(trigger="strat_b") in out


def test_strat_b_down_does_not_fire_at_9s():
    s = _state_for_window(
        btc=107_340, target=107_400,
        down_asks={0.70: 100.0},
        btc_below_band_since=999_902.0,
    )
    out = compute_actions(s, StratCfg(), now=999_911.0)
    assert BuyDown(trigger="strat_b") not in out


def test_take_profit_up_fires_when_bid_reaches_entry_plus_8c():
    s = _state_for_window(
        btc=107_450, target=107_400,
        up_bids={0.53: 100.0, 0.52: 50.0},  # best bid 0.53
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") in out


def test_take_profit_up_does_not_fire_below_threshold():
    s = _state_for_window(
        btc=107_450, target=107_400,
        up_bids={0.52: 100.0},              # 0.52 < 0.45 + 0.08
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") not in out


def test_take_profit_up_ignores_dead_zone():
    s = _state_for_window(
        btc=107_405, target=107_400,        # in dead zone
        up_bids={0.53: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellUp(reason="take_profit") in out


def test_take_profit_down_fires_when_bid_reaches_entry_plus_8c():
    s = _state_for_window(
        btc=107_350, target=107_400,
        down_bids={0.53: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_950.0)
    assert SellDown(reason="take_profit") in out


def test_flush_loser_up_fires_at_window_end_when_underwater():
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.40: 100.0},              # best bid 0.40 < entry 0.45
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
        end_ts=1_000_000.0,
    )
    # t_remaining = 5s (< 10s flush window)
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellUp(reason="flush_loser") in out


def test_flush_loser_up_does_not_fire_when_winning():
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.46: 100.0},              # best bid 0.46 >= entry 0.45
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellUp(reason="flush_loser") not in out


def test_flush_loser_up_does_not_fire_outside_window():
    s = _state_for_window(
        btc=107_400, target=107_400,
        up_bids={0.40: 100.0},
        paper_up=PaperPosition("up", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    # t_remaining = 20s (> 10s flush window)
    out = compute_actions(s, StratCfg(), now=999_980.0)
    assert SellUp(reason="flush_loser") not in out


def test_flush_loser_down_fires_at_window_end_when_underwater():
    s = _state_for_window(
        btc=107_400, target=107_400,
        down_bids={0.40: 100.0},
        paper_down=PaperPosition("down", 0.45, 11.1, 999_900.0, "strat_a"),
    )
    out = compute_actions(s, StratCfg(), now=999_995.0)
    assert SellDown(reason="flush_loser") in out
