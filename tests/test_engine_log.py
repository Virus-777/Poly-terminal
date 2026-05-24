import pytest

from engine import BotEngine, _strip_markup


def test_strip_markup_removes_rich_tags():
    assert _strip_markup("[cyan]Binance[/cyan] Connected") == "Binance Connected"
    assert _strip_markup("[bold red]✗ FAILED[/bold red]: nope") == "✗ FAILED: nope"
    assert _strip_markup("plain text") == "plain text"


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
