"""Strategy labels like [FV+5.2c x $8.00] must survive _strip_markup."""
from engine import _strip_markup


def test_strip_markup_strips_rich_color_tags():
    """Rich tags like [bold red]TEXT[/bold red] are stripped as before."""
    assert _strip_markup("[bold red]hello[/bold red]") == "hello"
    assert _strip_markup("[cyan]world[/cyan]") == "world"


def test_strip_markup_preserves_fv_label():
    """Labels containing non-word chars (+, ., $) must not be stripped."""
    line = "→ BUY UP @ 0.50 size=$1.50 [FV+5.2c x $8.00]"
    assert _strip_markup(line) == line, "FV label should survive"


def test_strip_markup_preserves_spike_label():
    line = "→ BUY DOWN @ 0.40 size=$8.00 [SPIKE+12.0 x $8.00]"
    assert _strip_markup(line) == line, "SPIKE label should survive"
