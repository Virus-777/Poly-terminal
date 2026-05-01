import pytest

from engine import BotEngine, _strip_markup, _infer_level_and_source


def test_strip_markup_removes_rich_tags():
    assert _strip_markup("[cyan]Pyth[/cyan] Connected") == "Pyth Connected"
    assert _strip_markup("[bold red]✗ FAILED[/bold red]: nope") == "✗ FAILED: nope"
    assert _strip_markup("plain text") == "plain text"


def test_infer_level_and_source():
    src, lvl = _infer_level_and_source("[cyan]Pyth[/cyan] Connecting…")
    assert src == "pyth"
    assert lvl == "info"

    src, lvl = _infer_level_and_source("[yellow]Auto[/yellow] CLOB not ready")
    assert src == "auto"
    assert lvl == "warn"

    src, lvl = _infer_level_and_source("[magenta]PolyWS[/magenta] Connected")
    assert src == "poly"
    assert lvl == "info"

    src, lvl = _infer_level_and_source("[bold red]✗ BUY UP FAILED[/bold red]")
    assert src is None
    assert lvl == "error"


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
