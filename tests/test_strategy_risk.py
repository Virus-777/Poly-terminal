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


from strategy_risk import CircuitBreaker


def test_breaker_starts_unpaused():
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: 1000.0)
    assert b.paused() is False


def test_breaker_winners_reset_consec_count():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(4):
        b.on_close(-0.20)
    b.on_close(+0.50)        # winner → reset
    b.on_close(-0.20)        # only 1 consec loss now
    assert b.paused() is False


def test_breaker_trips_at_exactly_loss_limit():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(4):
        b.on_close(-0.20)
    assert b.paused() is False
    b.on_close(-0.20)        # 5th consec loss → trip
    assert b.paused() is True


def test_breaker_pause_clears_after_pause_secs():
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(5):
        b.on_close(-0.20)
    assert b.paused() is True
    t[0] = 1059.9
    assert b.paused() is True
    t[0] = 1060.1
    assert b.paused() is False


def test_breaker_resets_consec_after_tripping():
    # After trip, consec count resets so we don't immediately re-trip.
    t = [1000.0]
    b = CircuitBreaker(loss_limit=5, pause_secs=60.0, time_fn=lambda: t[0])
    for _ in range(5):
        b.on_close(-0.20)    # trips
    t[0] = 1100.0            # past pause
    assert b.paused() is False
    b.on_close(-0.20)
    assert b.paused() is False    # only 1 consec since trip


def test_engine_init_creates_risk_state():
    from engine import BotEngine
    eng = BotEngine()
    assert hasattr(eng, "_daily_pnl")
    assert hasattr(eng, "_breaker")
    assert eng._daily_pnl.realized == 0.0
    assert eng._breaker.consec_losses == 0
    # Telemetry defaults present on AutoState
    assert eng.state.auto.realized_pnl_today == 0.0
    assert eng.state.auto.daily_killed is False
    assert eng.state.auto.sigma_per_sec == 0.0


import pytest  # placed at bottom so this file is concise
