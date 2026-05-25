from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Optional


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


@dataclass
class PaperPosition:
    side:        str      # "up" | "down"
    entry_price: float    # share price we "filled" at
    size_shares: float    # STRAT_SIZE_USD / entry_price
    entry_ts:    float
    trigger:     str      # "strat_a" | "strat_b"


# ── Helpers ───────────────────────────────────────────────────────────────────
def _window_ts() -> int:
    return int(time.time() // 300) * 300


def _btc_slug(ts: Optional[int] = None) -> str:
    return f"btc-updown-5m-{ts or _window_ts()}"


def _fmt_usd(v: float) -> str:
    return f"${v:,.2f}"
