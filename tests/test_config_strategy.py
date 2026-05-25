"""Verify config.py reads strategy env vars with the right defaults."""
import importlib

import pytest


def _reload_config(monkeypatch, **env):
    for k, v in env.items():
        if v is None:
            monkeypatch.delenv(k, raising=False)
        else:
            monkeypatch.setenv(k, v)
    # Stub load_dotenv so the .env file can't re-inject values we just cleared.
    # Patch at the source module so reimport during importlib.reload picks it up.
    import dotenv
    monkeypatch.setattr(dotenv, "load_dotenv", lambda *a, **kw: False)
    import config
    return importlib.reload(config)


def test_strat_defaults(monkeypatch):
    # Clear any that might be set in the user's actual .env
    for k in [
        "STRAT_ENABLED", "STRAT_SIZE_USD",
        "STRAT_AVG_GAP", "STRAT_TARGET_GAP_A", "STRAT_TARGET_GAP_B",
        "STRAT_B_SUSTAIN_S", "STRAT_TAKE_PROFIT", "STRAT_FLUSH_WINDOW_S",
        "STRAT_MAX_ENTRY_PRICE", "STRAT_MIN_TIME_TO_CLOSE_S", "STRAT_DEAD_ZONE",
    ]:
        monkeypatch.delenv(k, raising=False)
    cfg = _reload_config(monkeypatch)
    assert cfg.STRAT_ENABLED is False
    assert cfg.STRAT_SIZE_USD == 5.0
    assert cfg.STRAT_CFG.avg_gap == 5.0
    assert cfg.STRAT_CFG.target_gap_a == 10.0
    assert cfg.STRAT_CFG.target_gap_b == 50.0
    assert cfg.STRAT_CFG.b_sustain_seconds == 10.0
    assert cfg.STRAT_CFG.take_profit == 0.08
    assert cfg.STRAT_CFG.max_entry_price == 0.90
    assert cfg.STRAT_CFG.min_time_to_close == 30.0
    assert cfg.STRAT_CFG.dead_zone == 10.0
    assert cfg.STRAT_CFG.flush_window_s == 10.0


def test_strat_overrides(monkeypatch):
    cfg = _reload_config(
        monkeypatch,
        STRAT_ENABLED="1",
        STRAT_SIZE_USD="7.50",
        STRAT_AVG_GAP="3.0",
        STRAT_TAKE_PROFIT="0.10",
    )
    assert cfg.STRAT_ENABLED is True
    assert cfg.STRAT_SIZE_USD == 7.50
    assert cfg.STRAT_CFG.avg_gap == 3.0
    assert cfg.STRAT_CFG.take_profit == 0.10
    # untouched defaults stay
    assert cfg.STRAT_CFG.target_gap_b == 50.0
