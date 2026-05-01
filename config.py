from __future__ import annotations
import os
from dotenv import load_dotenv

load_dotenv()

# ── Wallet credentials ────────────────────────────────────────────────────────
PRIVATE_KEY  = os.getenv("PRIVATE_KEY", "")
WALLET_ADDR  = os.getenv("WALLET_ADDRESS", "")
FUNDER_ADDR  = os.getenv("FUNDER_ADDRESS", WALLET_ADDR)
SIG_TYPE     = int(os.getenv("SIG_TYPE", "0"))

# ── Strategy parameters ───────────────────────────────────────────────────────
AUTO_SIZE_DEFAULT        = float(os.getenv("AUTO_SIZE",                "5.0"))
STRAT_DELTA_THRESHOLD    = float(os.getenv("STRAT_DELTA_THRESHOLD",    "100"))
STRAT_MOMENTUM_THRESHOLD = float(os.getenv("STRAT_MOMENTUM_THRESHOLD", "1.5"))
STRAT_MOMENTUM_WINDOW    = float(os.getenv("STRAT_MOMENTUM_WINDOW",    "2"))
STRAT_PRICE_CAP          = float(os.getenv("STRAT_PRICE_CAP",          "0.85"))
STRAT_PROFIT_TARGET      = float(os.getenv("STRAT_PROFIT_TARGET",      "0.05"))
STRAT_LAST_WINDOW_SECS   = float(os.getenv("STRAT_LAST_WINDOW_SECS",   "10"))
STRAT_LAST_WINDOW_PRICE  = float(os.getenv("STRAT_LAST_WINDOW_PRICE",  "0.93"))
STRAT_IDLE_BELOW_SECS    = float(os.getenv("STRAT_IDLE_BELOW_SECS",    "30"))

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
# Polymarket CLOB conditional outcome balances are in 10^6 raw units (see API errors: balance vs order amount).
OUTCOME_TOKEN_DECIMALS = 6

POLYGON_RPCS = [
    "https://rpc.ankr.com/polygon",
    "https://polygon-bor-rpc.publicnode.com",
    "https://polygon.llamarpc.com",
]

# ── Optional CLOB client ──────────────────────────────────────────────────────
try:
    from py_clob_client.client import ClobClient
    from py_clob_client.clob_types import (
        AssetType,
        BalanceAllowanceParams,
        MarketOrderArgs, OpenOrderParams, OrderArgs, OrderType,
    )
    from py_clob_client.order_builder.constants import BUY as _BUY, SELL as _SELL
    CLOB_OK = True
except ImportError:
    CLOB_OK = False
    ClobClient = None           # type: ignore[assignment,misc]
    AssetType = BalanceAllowanceParams = None  # type: ignore[assignment,misc]
    MarketOrderArgs = None      # type: ignore[assignment,misc]
    OpenOrderParams = None      # type: ignore[assignment,misc]
    OrderArgs = None            # type: ignore[assignment,misc]
    OrderType = None            # type: ignore[assignment,misc]
    _BUY = _SELL = None         # type: ignore[assignment]
