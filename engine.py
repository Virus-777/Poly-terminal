"""BotEngine — headless trading core."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from config import AUTO_SIZE_DEFAULT
from models import BtcMarket, OpenOrder, Position


@dataclass
class Holding:
    direction:    str          # "UP" or "DOWN"
    token:        str
    entry_price:  float
    shares:       float
    ts:           str          # display timestamp, "MM-DD HH:MM"


@dataclass
class AutoState:
    enabled:        bool  = False
    size:           float = AUTO_SIZE_DEFAULT
    order_type:     str   = "FOK"
    busy:           bool  = False
    signal_pending: bool  = False
    buy_count:      int   = 0
    holding_up:     Optional[Holding] = None
    holding_down:   Optional[Holding] = None


@dataclass
class EngineState:
    # ── Price feeds ─────────────────────────────────────────────────────────
    btc_price:        float = 0.0
    btc_prev:         float = 0.0
    target_price:     float = 0.0
    chainlink_price:  float = 0.0
    chainlink_ts:     float = 0.0
    spot_history:     list[tuple[float, float]] = field(default_factory=list)   # [(ts, price), ...]
    # ── Connections ─────────────────────────────────────────────────────────
    pyth_connected:      bool = False
    poly_connected:      bool = False
    clob_authenticated:  bool = False
    # ── Market window ───────────────────────────────────────────────────────
    market:    Optional[BtcMarket] = None
    target_ts: float = 0.0
    # ── Order book ──────────────────────────────────────────────────────────
    up_bids:    dict[float, float] = field(default_factory=dict)
    up_asks:    dict[float, float] = field(default_factory=dict)
    down_bids:  dict[float, float] = field(default_factory=dict)
    down_asks:  dict[float, float] = field(default_factory=dict)
    # ── Wallet ──────────────────────────────────────────────────────────────
    balance:        float = -1.0
    portfolio_val:  float = 0.0
    # ── Polymarket positions / open orders ──────────────────────────────────
    positions:    list[Position] = field(default_factory=list)
    open_orders:  list[OpenOrder] = field(default_factory=list)
    # ── Auto-trade ──────────────────────────────────────────────────────────
    auto: AutoState = field(default_factory=AutoState)
