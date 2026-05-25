from dataclasses import FrozenInstanceError

import pytest

from strategy import BuyUp, BuyDown, SellUp, SellDown, StratCfg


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
