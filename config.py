from __future__ import annotations
import os
from dotenv import load_dotenv

load_dotenv()

# ── Wallet credentials ────────────────────────────────────────────────────────
PRIVATE_KEY  = os.getenv("PRIVATE_KEY", "")
WALLET_ADDR  = os.getenv("WALLET_ADDRESS", "")
FUNDER_ADDR  = os.getenv("FUNDER_ADDRESS", WALLET_ADDR)
SIG_TYPE     = int(os.getenv("SIG_TYPE", "0"))

# ── Server ────────────────────────────────────────────────────────────────────
SERVER_HOST  = os.getenv("SERVER_HOST", "127.0.0.1")
SERVER_PORT  = int(os.getenv("SERVER_PORT", "8000"))

# ── Network endpoints ─────────────────────────────────────────────────────────
CLOB_HOST    = "https://clob.polymarket.com"
GAMMA_HOST   = "https://gamma-api.polymarket.com"
DATA_HOST    = "https://data-api.polymarket.com"
POLY_WS_URL  = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
CHAIN_ID     = 137

# ── Binance spot feed (BTC/USDT trade stream) ────────────────────────────────
# Per-trade prints; cadence tracks Binance match-engine activity. Single-stream
# endpoint requires no subscribe message — the path selects the topic.
BINANCE_WS_URL = "wss://stream.binance.com:9443/ws/btcusdt@trade"

OUTCOME_TOKEN_DECIMALS = 6

# ── Strategy v4 (paper) ──────────────────────────────────────────────────────
# StratCfg is imported from strategy.py; it's a pure dataclass with no I/O.
from strategy import StratCfg

STRAT_ENABLED          = os.getenv("STRAT_ENABLED", "0") == "1"
STRAT_SIZE_USD         = float(os.getenv("STRAT_SIZE_USD", "5.0"))
STRAT_INITIAL_BALANCE  = float(os.getenv("STRAT_INITIAL_BALANCE", "50.0"))
# Round-trip latency from decision to fill (ms). Simulates real Polymarket
# taker-order latency so paper PnL reflects what live trading would do.
STRAT_LATENCY_MS       = float(os.getenv("STRAT_LATENCY_MS", "200"))

STRAT_CFG = StratCfg(
    avg_gap            = float(os.getenv("STRAT_AVG_GAP",             "5.0")),
    target_gap_a       = float(os.getenv("STRAT_TARGET_GAP_A",        "10.0")),
    target_gap_b       = float(os.getenv("STRAT_TARGET_GAP_B",        "50.0")),
    b_sustain_seconds  = float(os.getenv("STRAT_B_SUSTAIN_S",         "10.0")),
    take_profit        = float(os.getenv("STRAT_TAKE_PROFIT",         "0.08")),
    max_entry_price    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",     "0.90")),
    min_time_to_close  = float(os.getenv("STRAT_MIN_TIME_TO_CLOSE_S", "30.0")),
    dead_zone          = float(os.getenv("STRAT_DEAD_ZONE",           "10.0")),
    flush_window_s     = float(os.getenv("STRAT_FLUSH_WINDOW_S",      "10.0")),
)

# ── Optional CLOB client (read-only consumers only) ───────────────────────────
try:
    from py_clob_client_v2 import (
        ClobClient,
        AssetType,
        BalanceAllowanceParams,
        OpenOrderParams,
    )
    CLOB_OK = True
except ImportError:
    CLOB_OK = False
    ClobClient = None           # type: ignore[assignment,misc]
    AssetType = BalanceAllowanceParams = None  # type: ignore[assignment,misc]
    OpenOrderParams = None      # type: ignore[assignment,misc]
