import pytest

from engine import BotEngine


@pytest.mark.asyncio
async def test_engine_log_ring_buffer():
    eng = BotEngine()
    eng.log("test", "first")
    eng.log("test", "second")
    eng.log("test", "third")
    history = eng.recent_logs()
    assert len(history) == 3
    assert history[0]["msg"] == "first"
    assert history[2]["source"] == "test"
    assert history[2]["level"] == "info"


@pytest.mark.asyncio
async def test_engine_log_preserves_bracket_tags():
    """Strategy log lines use `[strat_a]`, `[take_profit]`, etc.
    Previously _strip_markup ate them with a `[\\w]+` regex."""
    eng = BotEngine()
    eng.log("strategy", "Paper BUY UP @ 0.45 size 11.11sh ($5.00) [strat_a]")
    history = eng.recent_logs()
    assert "[strat_a]" in history[-1]["msg"]
