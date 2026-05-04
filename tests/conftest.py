import pytest


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def _isolate_log_trade(monkeypatch):
    """Block BotEngine.log_trade from writing to the real logs/ directory.

    Several rotation/resolution tests instantiate a real BotEngine and trigger
    code paths that call log_trade, which appends to logs/YYYY-MM-DD.log on
    disk. Without this fixture each pytest run adds resolution lines to the
    operator's daily trade log. Tests that need to assert on log_trade
    contents can override by re-patching with their own capturer.
    """
    try:
        from engine import BotEngine
    except ImportError:
        return
    monkeypatch.setattr(BotEngine, "log_trade", lambda self, msg: None)
