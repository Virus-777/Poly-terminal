from models import PaperPosition


def test_paper_position_construction():
    p = PaperPosition(
        side="up",
        entry_price=0.45,
        size_shares=11.111,
        entry_ts=1000.0,
        trigger="strat_a",
    )
    assert p.side == "up"
    assert p.entry_price == 0.45
    assert p.size_shares == 11.111
    assert p.entry_ts == 1000.0
    assert p.trigger == "strat_a"
