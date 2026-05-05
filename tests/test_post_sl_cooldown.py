"""Tests for BotEngine._post_sl_cooldown_ok and last_sl_ts state."""
import time
import pytest

from engine import BotEngine


def test_no_prior_sl_returns_true():
    """No SL ever recorded on this side → cooldown allows entry."""
    eng = BotEngine()
    assert eng._post_sl_cooldown_ok("UP", 10.0) is True
    assert eng._post_sl_cooldown_ok("DOWN", 10.0) is True


def test_recent_sl_blocks_same_side():
    """SL recorded 1s ago, cooldown 10s → same-side entry blocked."""
    eng = BotEngine()
    eng.state.auto.last_sl_ts["UP"] = time.time() - 1.0
    assert eng._post_sl_cooldown_ok("UP", 10.0) is False


def test_old_sl_no_longer_blocks():
    """SL recorded 11s ago, cooldown 10s → same-side entry allowed again."""
    eng = BotEngine()
    eng.state.auto.last_sl_ts["UP"] = time.time() - 11.0
    assert eng._post_sl_cooldown_ok("UP", 10.0) is True


def test_other_side_unaffected():
    """SL on UP → DOWN entry still allowed (cooldown is same-side only)."""
    eng = BotEngine()
    eng.state.auto.last_sl_ts["UP"] = time.time() - 1.0
    assert eng._post_sl_cooldown_ok("DOWN", 10.0) is True


def test_cooldown_zero_disables_gate():
    """cooldown_sec=0 → always returns True regardless of last_sl_ts."""
    eng = BotEngine()
    eng.state.auto.last_sl_ts["UP"] = time.time()    # just SL'd
    assert eng._post_sl_cooldown_ok("UP", 0.0) is True
