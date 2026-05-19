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


# ── Strategy v3 state ─────────────────────────────────────────────────────────
@dataclass
class OpenOrderTrack:
    """One resting limit order tracked by the strategy orchestrator.

    `spot_at_post` is the BTC spot at the moment the post was issued.
    The mid-window maker uses it to evaluate adverse-selection cancellation
    (cancel when |spot_now − spot_at_post| / σ exceeds STRAT_ADVERSE_K).
    """
    client_id:    str
    token:        str
    side:         str            # "BUY" | "SELL"
    price:        float
    size:         float
    posted_ts:    float
    spot_at_post: float
    status:       str = "POSTED" # "POSTED" | "FILLED" | "CANCELLED" | "CANCEL_INFLIGHT"
    size_matched_observed: float = 0.0  # last-known size_matched from CLOB poll


@dataclass
class InventoryState:
    """Net inventory in UP and DOWN tokens, with entry tracking.

    Replaces the holding_up / holding_down singletons in AutoState. The
    `net_q()` helper is used by the Avellaneda-Stoikov skew term.
    """
    shares_up:         float = 0.0
    shares_down:       float = 0.0
    entry_up_price:    float = 0.0   # vwap of fills on UP token
    entry_down_price:  float = 0.0   # vwap of fills on DOWN token
    entry_up_ts:       float = 0.0
    entry_down_ts:     float = 0.0

    def is_flat(self) -> bool:
        return self.shares_up == 0.0 and self.shares_down == 0.0

    def net_q(self) -> float:
        """Signed inventory imbalance for AS skew. Positive = net-long UP."""
        return self.shares_up - self.shares_down


@dataclass
class SigmaState:
    """Cached rolling sigma so we don't recompute every Pyth tick."""
    last_computed_ts:   float = 0.0
    last_sigma:         float = 0.0
    history_window_s:   float = 0.0
