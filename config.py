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

# ── Strategy v2 (fair-value latency scalper) ─────────────────────────────────
STRAT_AUTO_SIZE          = float(os.getenv("STRAT_AUTO_SIZE",          "1.50"))
STRAT_TP_PER_SHARE       = float(os.getenv("STRAT_TP_PER_SHARE",       "0.10"))
STRAT_SL_PER_SHARE       = float(os.getenv("STRAT_SL_PER_SHARE",       "0.067"))
STRAT_DEEP_ITM_THRESHOLD = float(os.getenv("STRAT_DEEP_ITM_THRESHOLD", "0.92"))
STRAT_MIN_EDGE           = float(os.getenv("STRAT_MIN_EDGE",           "0.04"))
STRAT_MAX_ENTRY_PRICE    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",    "0.85"))
STRAT_MIN_BOOK_DEPTH     = float(os.getenv("STRAT_MIN_BOOK_DEPTH",     "1.50"))
STRAT_T_ENTRY_MIN        = float(os.getenv("STRAT_T_ENTRY_MIN",        "10"))
STRAT_T_ENTRY_MAX        = float(os.getenv("STRAT_T_ENTRY_MAX",        "280"))
STRAT_T_TIMEOUT_EXIT     = float(os.getenv("STRAT_T_TIMEOUT_EXIT",     "8"))
STRAT_DAILY_KILL_USD     = float(os.getenv("STRAT_DAILY_KILL_USD",     "20"))
STRAT_CONSEC_LOSS_LIMIT  = int(  os.getenv("STRAT_CONSEC_LOSS_LIMIT",  "5"))
STRAT_BREAKER_PAUSE_SEC  = float(os.getenv("STRAT_BREAKER_PAUSE_SEC",  "60"))
STRAT_SIGMA_LOOKBACK_SEC = float(os.getenv("STRAT_SIGMA_LOOKBACK_SEC", "60"))
STRAT_SIGMA_FLOOR        = float(os.getenv("STRAT_SIGMA_FLOOR",        "2.0"))
STRAT_SIGMA_CEIL         = float(os.getenv("STRAT_SIGMA_CEIL",         "20.0"))
STRAT_SIGMA_FALLBACK     = float(os.getenv("STRAT_SIGMA_FALLBACK",     "5.0"))
STRAT_BOOK_PAR_MIN       = float(os.getenv("STRAT_BOOK_PAR_MIN",       "0.96"))
STRAT_BOOK_PAR_MAX       = float(os.getenv("STRAT_BOOK_PAR_MAX",       "1.10"))
STRAT_OUTLIER_SIGMA_MUL  = float(os.getenv("STRAT_OUTLIER_SIGMA_MUL",  "5.0"))
STRAT_PAPER_MODE         = os.getenv("STRAT_PAPER_MODE", "0") == "1"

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
