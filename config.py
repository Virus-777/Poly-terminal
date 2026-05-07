from __future__ import annotations
import os
from dotenv import load_dotenv

load_dotenv()

# ── Wallet credentials ────────────────────────────────────────────────────────
PRIVATE_KEY  = os.getenv("PRIVATE_KEY", "")
WALLET_ADDR  = os.getenv("WALLET_ADDRESS", "")
FUNDER_ADDR  = os.getenv("FUNDER_ADDRESS", WALLET_ADDR)
SIG_TYPE     = int(os.getenv("SIG_TYPE", "0"))

# ── Manual-trade defaults ─────────────────────────────────────────────────────
AUTO_SIZE_DEFAULT        = float(os.getenv("AUTO_SIZE",                "5.0"))

# ── Paper-mode (manual buy/sell book-walk simulator) ─────────────────────────
STRAT_PAPER_MODE         = os.getenv("STRAT_PAPER_MODE", "0") == "1"
STRAT_PAPER_REJECT_PROB  = float(os.getenv("STRAT_PAPER_REJECT_PROB", "0.01"))
STRAT_PAPER_BALANCE_INIT = float(os.getenv("STRAT_PAPER_BALANCE_INIT", "50.0"))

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
