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
PYTH_WS_URL  = "wss://hermes.pyth.network/ws"
PYTH_BTC_ID  = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43"
CHAIN_ID     = 137

# ── Pyth Pro (Lazer) low-latency feed ────────────────────────────────────────
PYTH_PRO_ENABLED  = os.getenv("PYTH_PRO_ENABLED", "0") == "1"
PYTH_PRO_API_KEY  = os.getenv("PYTH_PRO_API_KEY", "")
PYTH_PRO_CHANNEL  = os.getenv("PYTH_PRO_CHANNEL", "fixed_rate@50ms")
PYTH_PRO_WS_URL   = "wss://pyth-lazer-0.dourolabs.app/v1/stream"
PYTH_PRO_BTC_ID   = 1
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
