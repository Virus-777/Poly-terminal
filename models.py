from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Optional, Tuple


# ── Data models ───────────────────────────────────────────────────────────────
@dataclass
class BtcMarket:
    slug:         str
    condition_id: str
    up_token:     str
    down_token:   str
    end_ts:       float
    up_price:     float = 0.5
    down_price:   float = 0.5


@dataclass
class Position:
    label:      str      # "Up" | "Down"
    size:       float
    avg_price:  float
    cur_price:  float
    created_at: str = ""

    @property
    def pnl(self)     -> float: return self.size * (self.cur_price - self.avg_price)
    @property
    def pnl_pct(self) -> float:
        return ((self.cur_price / self.avg_price) - 1) * 100 if self.avg_price else 0.0


@dataclass
class OpenOrder:
    order_id:      str
    label:         str
    side:          str
    price:         float
    original_size: float
    size_matched:  float
    status:        str
    created_at:    str = ""


# ── Helpers ───────────────────────────────────────────────────────────────────
def _window_ts() -> int:
    return int(time.time() // 300) * 300


def _btc_slug(ts: Optional[int] = None) -> str:
    return f"btc-updown-5m-{ts or _window_ts()}"


def _fmt_usd(v: float) -> str:
    return f"${v:,.2f}"


def _fmt_ts_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%H:%M:%S")


def _depth_bar(size: float, max_size: float, width: int = 14) -> str:
    if max_size <= 0:
        return " " * width
    n = int(min(size / max_size, 1.0) * width)
    return "█" * n + "░" * (width - n)


def _countdown(end_ts: float) -> Tuple[str, str]:
    """Returns (bar_str, time_str)."""
    left = max(0.0, end_ts - time.time())
    m, s = divmod(int(left), 60)
    pct   = left / 300.0
    width = 18
    filled = int(pct * width)
    bar = "█" * filled + "░" * (width - filled)
    return bar, f"{m}:{s:02d}"
