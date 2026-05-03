from strategy_risk import DailyPnL


def test_daily_pnl_starts_at_zero():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    assert p.realized == 0.0
    assert p.killed() is False


def test_daily_pnl_accumulates_within_day():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    p.add(0.30)
    p.add(-0.20)
    p.add(0.50)
    assert p.realized == pytest.approx(0.60, abs=1e-9)


def test_daily_pnl_killed_at_threshold():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    for _ in range(99):
        p.add(-0.20)         # -19.80
    assert p.killed() is False
    p.add(-0.20)             # -20.00 → killed (≤ -threshold)
    assert p.killed() is True


def test_daily_pnl_resets_on_day_change():
    today = ["2026-05-03"]
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: today[0])
    p.add(-25.0)
    assert p.killed() is True
    today[0] = "2026-05-04"      # day rolled over
    p.add(-1.0)                   # this triggers reset before adding
    assert p.realized == pytest.approx(-1.0, abs=1e-9)
    assert p.killed() is False


def test_daily_pnl_killed_returns_bool_not_truthy_value():
    p = DailyPnL(kill_threshold=20.0, today_fn=lambda: "2026-05-03")
    assert p.killed() is False
    p.add(-21.0)
    assert p.killed() is True


import pytest  # placed at bottom so this file is concise
