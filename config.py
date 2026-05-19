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

# ── BUY-moment momentum signal ────────────────────────────────────────────────
# How far the current BTC price must run ahead of (or behind) the rolling
# 10-tick average — in USD — before _on_pyth_tick logs a "BUY UP/DOWN MOMENT".
# The signal also requires the current price to be on the same side of
# target_price as the move direction.
MOMENT_THRESHOLD_USD     = float(os.getenv("MOMENT_THRESHOLD_USD",     "5.0"))
# Per-side cooldown in seconds: once a BUY UP MOMENT fires, suppress further
# BUY UP MOMENT logs until this many seconds have passed (DOWN side tracked
# independently).
MOMENT_COOLDOWN_SEC      = float(os.getenv("MOMENT_COOLDOWN_SEC",      "5.0"))
# Suppress the signal when the relevant side's top ask (cost to buy a share,
# in $) already exceeds this. At >$0.95/share the market has priced in the
# outcome and the trade has almost no upside left.
MOMENT_MAX_SHARE_PRICE   = float(os.getenv("MOMENT_MAX_SHARE_PRICE",   "0.95"))
# Suppress the signal when the relevant side's top ask is below this (the
# "lottery-ticket" floor). A very cheap ask means the market is heavily
# skewed against that side; at $0.01 you'd lose the entry on settlement.
MOMENT_MIN_SHARE_PRICE   = float(os.getenv("MOMENT_MIN_SHARE_PRICE",   "0.30"))
# Take-profit per share (in $) for signal-triggered positions. Sell the
# held side when its top bid rises this far above entry. 0.08 = +8 ¢/sh.
MOMENT_TP_PER_SHARE      = float(os.getenv("MOMENT_TP_PER_SHARE",      "0.08"))

# ── Strategy v3 (hybrid maker) ───────────────────────────────────────────────
# Regime boundaries (all in seconds)
STRAT_MID_T_MAX_S        = float(os.getenv("STRAT_MID_T_MAX_S",        "240.0"))
STRAT_ENDGAME_T_S        = float(os.getenv("STRAT_ENDGAME_T_S",         "60.0"))
STRAT_FORCE_FLAT_T_S     = float(os.getenv("STRAT_FORCE_FLAT_T_S",      "20.0"))

# Fair value / sigma calibration
STRAT_SIGMA_LOOKBACK_S   = float(os.getenv("STRAT_SIGMA_LOOKBACK_S",    "60.0"))
STRAT_SIGMA_REFRESH_S    = float(os.getenv("STRAT_SIGMA_REFRESH_S",      "5.0"))

# Maker quote params
STRAT_BUFFER             = float(os.getenv("STRAT_BUFFER",               "2.0"))
STRAT_GAMMA              = float(os.getenv("STRAT_GAMMA",                "0.1"))
STRAT_MAKER_SIZE         = float(os.getenv("STRAT_MAKER_SIZE",           "5.0"))
STRAT_MAKER_TP           = float(os.getenv("STRAT_MAKER_TP",             "0.02"))
STRAT_REPRICE_THRESHOLD  = float(os.getenv("STRAT_REPRICE_THRESHOLD",    "0.005"))
STRAT_MAX_QUOTE_AGE_S    = float(os.getenv("STRAT_MAX_QUOTE_AGE_S",     "30.0"))
STRAT_ADVERSE_K          = float(os.getenv("STRAT_ADVERSE_K",            "1.5"))
STRAT_MIN_BOOK_DEPTH     = float(os.getenv("STRAT_MIN_BOOK_DEPTH",      "20.0"))
STRAT_EXTREME_GUARD      = float(os.getenv("STRAT_EXTREME_GUARD",        "0.45"))

# Endgame params
STRAT_CERTAIN_THRESHOLD   = float(os.getenv("STRAT_CERTAIN_THRESHOLD",    "2.0"))
STRAT_CERTAIN_MIN_PRICE   = float(os.getenv("STRAT_CERTAIN_MIN_PRICE",    "0.93"))
STRAT_CERTAIN_MAX_PRICE   = float(os.getenv("STRAT_CERTAIN_MAX_PRICE",    "0.99"))
STRAT_ENDGAME_SIZE        = float(os.getenv("STRAT_ENDGAME_SIZE",         "5.0"))
STRAT_ADAPTIVE_CUT_THRESHOLD = float(os.getenv("STRAT_ADAPTIVE_CUT_THRESHOLD", "1.0"))

# Complement arb params
STRAT_COMPLEMENT_MARGIN  = float(os.getenv("STRAT_COMPLEMENT_MARGIN",    "0.03"))
STRAT_COMPLEMENT_SIZE    = float(os.getenv("STRAT_COMPLEMENT_SIZE",     "10.0"))

# Risk envelope (kill switches)
STRAT_DAILY_LOSS_KILL          = float(os.getenv("STRAT_DAILY_LOSS_KILL",         "15.0"))
STRAT_CONSEC_LOSS_KILL         = int(os.getenv("STRAT_CONSEC_LOSS_KILL",            "5"))
STRAT_SINGLE_WINDOW_KILL       = float(os.getenv("STRAT_SINGLE_WINDOW_KILL",       "5.0"))
STRAT_ADVERSE_CANCEL_RATE_KILL = int(os.getenv("STRAT_ADVERSE_CANCEL_RATE_KILL",   "20"))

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

# ── Pyth Pro (Lazer) low-latency feed ────────────────────────────────────────
# When enabled, replaces the Hermes SSE worker with a WebSocket subscription
# to Pyth Pro at the chosen channel cadence (default 50 ms vs Hermes' ~400 ms).
# Falls back to Hermes if enabled but the API key is missing.
PYTH_PRO_ENABLED  = os.getenv("PYTH_PRO_ENABLED", "0") == "1"
PYTH_PRO_API_KEY  = os.getenv("PYTH_PRO_API_KEY", "")
PYTH_PRO_CHANNEL  = os.getenv("PYTH_PRO_CHANNEL", "fixed_rate@50ms")
PYTH_PRO_WS_URL   = "wss://pyth-lazer-0.dourolabs.app/v1/stream"
PYTH_PRO_BTC_ID   = 1   # numeric pyth_lazer_id for Crypto.BTC/USD
# Polymarket CLOB conditional outcome balances are in 10^6 raw units (see API errors: balance vs order amount).
OUTCOME_TOKEN_DECIMALS = 6

# ── Optional CLOB client ──────────────────────────────────────────────────────
try:
    from py_clob_client_v2 import (
        ClobClient,
        AssetType,
        BalanceAllowanceParams,
        MarketOrderArgs, OpenOrderParams, OrderArgs, OrderType,
    )
    from py_clob_client_v2.order_builder.constants import BUY as _BUY, SELL as _SELL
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
