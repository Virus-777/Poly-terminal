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
