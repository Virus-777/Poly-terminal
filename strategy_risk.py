"""Strategy v2 risk-state classes — small, stateful, no I/O, no project imports."""
from __future__ import annotations

import time as _time
from datetime import datetime, timezone
from typing import Callable


def utc_today_str() -> str:
    """Current UTC date as 'YYYY-MM-DD'."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


class DailyPnL:
    """Cumulative realized P&L for the current UTC day with kill-switch.

    `today_fn` is injected so tests can simulate day boundaries.
    `kill_threshold` is a positive USD value; killed() returns True when
    realized <= -kill_threshold.
    """

    def __init__(
        self,
        kill_threshold: float,
        today_fn: Callable[[], str] = utc_today_str,
    ) -> None:
        self.kill_threshold = float(kill_threshold)
        self._today_fn = today_fn
        self._day = today_fn()
        self.realized = 0.0

    def _maybe_roll(self) -> None:
        cur = self._today_fn()
        if cur != self._day:
            self._day = cur
            self.realized = 0.0

    def add(self, pnl_usd: float) -> None:
        self._maybe_roll()
        self.realized += float(pnl_usd)

    def killed(self) -> bool:
        self._maybe_roll()
        # Small epsilon absorbs floating-point drift from accumulated add()s
        # so that e.g. 100 * -0.20 still trips a -20.0 threshold.
        return self.realized <= -self.kill_threshold + 1e-9
