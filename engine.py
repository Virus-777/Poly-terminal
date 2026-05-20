"""BotEngine — headless trading core."""
from __future__ import annotations

import asyncio
import json
import logging
import math
import random
import re
import socket
import time

# py-clob-client v2 logs every non-200 response at ERROR with the URL + body.
# In Polymarket's order flow, 400s are normal (FOK partial-fill rejection,
# insufficient-balance guard, "wallet already has API key"). Our own
# _submit_order / _refresh_orders code paths parse the response and surface
# the error via BotEngine.log with engine context — the library line is
# redundant noise. Silence it; real transport errors still raise exceptions
# to the caller and get logged via our own handlers.
logging.getLogger("py_clob_client_v2.http_helpers.helpers").setLevel(logging.CRITICAL)
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

import httpx
import websockets

from api import fetch_market, fetch_positions
from config import (
    AUTO_SIZE_DEFAULT,
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    OpenOrderParams,
    POLY_WS_URL,
    PRIVATE_KEY,
    PYTH_BTC_ID,
    PYTH_PRO_API_KEY,
    PYTH_PRO_BTC_ID,
    PYTH_PRO_CHANNEL,
    PYTH_PRO_ENABLED,
    PYTH_PRO_WS_URL,
    SIG_TYPE,
    STRAT_ADAPTIVE_CUT_THRESHOLD,
    STRAT_ADVERSE_CANCEL_RATE_KILL,
    STRAT_ADVERSE_K,
    STRAT_BUFFER,
    STRAT_CERTAIN_MAX_PRICE,
    STRAT_CERTAIN_MIN_PRICE,
    STRAT_CERTAIN_THRESHOLD,
    STRAT_COMPLEMENT_MARGIN,
    STRAT_COMPLEMENT_SIZE,
    STRAT_CONSEC_LOSS_KILL,
    STRAT_DAILY_LOSS_KILL,
    STRAT_ENDGAME_SIZE,
    STRAT_ENDGAME_T_S,
    STRAT_EXTREME_GUARD,
    STRAT_FORCE_FLAT_T_S,
    STRAT_GAMMA,
    STRAT_MAKER_SIZE,
    STRAT_MAKER_TICK,
    STRAT_MAKER_TP,
    STRAT_MAX_QUOTE_AGE_S,
    STRAT_MID_T_MAX_S,
    STRAT_MIN_BOOK_DEPTH,
    STRAT_PAPER_MODE,
    STRAT_REPRICE_THRESHOLD,
    STRAT_SIGMA_LOOKBACK_S,
    STRAT_SIGMA_REFRESH_S,
    STRAT_SINGLE_WINDOW_KILL,
    WALLET_ADDR,
)
from models import (
    BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd,
    OpenOrderTrack, InventoryState, SigmaState,
)


@dataclass
class AutoState:
    enabled:        bool  = False
    size:           float = AUTO_SIZE_DEFAULT
    # FAK (Fill-And-Kill): take whatever liquidity is available at the limit
    # price and cancel the unfilled remainder. Better than FOK for scalping —
    # a single CLOB-side tick between WS read and order arrival turns an FOK
    # into status=cancelled; FAK partially fills instead. GTC is the limit
    # option for resting orders.
    order_type:     str   = "FAK"
    busy:           bool  = False
    buy_count:      int   = 0
    # Cumulative realized P&L since process start. Updated in _place_sell on
    # successful fills. Drives the paper-balance widget on the frontend
    # (paper_balance_init + realized_pnl_today). Intentionally not reset at
    # market-window rotation — it tracks session totals, not per-window.
    realized_pnl_today: float = 0.0
    # Strategy v3: tracks resting maker quotes by client_id. Independent of
    # `state.open_orders` (which is the Polymarket positions/open_orders feed).
    open_orders_v3: dict[str, OpenOrderTrack] = field(default_factory=dict)
    # Strategy v3 inventory + sigma cache (replaces holding_up/holding_down
    # logic when the v3 orchestrator is active — see _check_strategy).
    inventory:   InventoryState = field(default_factory=InventoryState)
    sigma_state: SigmaState     = field(default_factory=SigmaState)
    # Strategy v3 risk envelope counters.
    consec_losing_windows: int   = 0
    daily_loss:            float = 0.0    # absolute $ of realized loss today
    daily_loss_kill_at:    float = 0.0    # ts when daily kill triggered (0 = not killed)
    pause_until_ts:        float = 0.0    # ts when consec-loss pause expires
    adverse_cancels_min:   list[float] = field(default_factory=list)  # cancel timestamps in trailing 60s
    window_entry_balance:  float = 0.0    # auto.realized_pnl_today at start of current window


@dataclass
class EngineState:
    # ── Price feeds ─────────────────────────────────────────────────────────
    btc_price:        float = 0.0
    btc_prev:         float = 0.0
    target_price:     float = 0.0
    chainlink_price:  float = 0.0
    chainlink_ts:     float = 0.0
    # Deque so the per-tick retention trim is O(1) amortized (popleft) instead
    # of an O(n) list-comprehension rebuild. The frontend wire shape is still
    # a JSON array — see `snapshot()` for the deque→list coercion.
    spot_history:     deque[tuple[float, float]] = field(default_factory=deque)   # [(ts, price), ...]
    # Last 10 BTC prices, newest at index 0, oldest at the last position.
    # Passed to _check_strategy as the `track` argument each tick.
    btc_price_track:  list[float] = field(default_factory=list)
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


# ── Log helpers ───────────────────────────────────────────────────────────────
_MARKUP_RE = re.compile(r"\[/?[\w\s]+\]")
_KNOWN_SOURCES = {
    "pyth", "poly", "auto", "clob", "market", "chainlink",
    "preflight", "approve", "engine", "signal",
}


def _strip_markup(s: str) -> str:
    """Remove Rich markup tags like [cyan]…[/cyan]."""
    return _MARKUP_RE.sub("", s)


def _infer_level_and_source(raw_msg: str) -> tuple[Optional[str], str]:
    """Look at the original Rich-markup string and infer (source, level).

    Source: first known tag-name found inside any [color]TAG[/color] segment.
    Level: keywords in the markup or stripped text.
    """
    # Try to find a known source word inside the first markup pair
    src: Optional[str] = None
    for m in re.finditer(r"\[([^\[\]/]+)\]([^\[\]]+)\[/[^\[\]]+\]", raw_msg):
        candidate = m.group(2).strip().lower()
        if candidate in _KNOWN_SOURCES:
            src = candidate
            break
        # Sometimes the tag wraps a noun like "PolyWS"
        if candidate.lower() == "polyws":
            src = "poly"
            break

    plain = _strip_markup(raw_msg).lower()
    markup = raw_msg.lower()
    if "red" in markup or "error" in plain or "failed" in plain or "✗" in plain:
        lvl = "error"
    elif "yellow" in markup or "warn" in plain or "missing" in plain:
        lvl = "warn"
    else:
        lvl = "info"
    return src, lvl


# ── Engine ────────────────────────────────────────────────────────────────────
class BotEngine:
    """Headless trading core. No HTTP/WebSocket awareness."""

    LOG_BUFFER_SIZE = 500

    def __init__(self, subscriber_queue_size: int = 256) -> None:
        self.state = EngineState()
        self._lock = asyncio.Lock()
        self._tasks: list[asyncio.Task] = []
        self._subscribers: list[asyncio.Queue] = []
        self._subscriber_queue_size = subscriber_queue_size
        self._log_buffer: deque[dict] = deque(maxlen=self.LOG_BUFFER_SIZE)
        self._started_at: float = 0.0
        self._stopped: bool = False
        self._ob_dirty: bool = False
        self._ob_flusher_task: Optional[asyncio.Task] = None
        self._clob = None  # Optional[ClobClient]
        # Paper-mode synthetic client_id sequence — see _submit_order paper branch.
        self._paper_oid_seq: int = 0
        # Latency-instrumentation handshake between _submit_order and the
        # wrapped client._post (installed in _clob_init_sync). When _submit_order
        # sets _http_post_active=True, every subsequent _post call records its
        # own wall time into _last_http_post_ms. Order-submit serialization
        # via auto.busy means at most one _post is in flight per ts read.
        self._http_post_active:  bool  = False
        self._last_http_post_ms: float = 0.0
        # On-chain CONDITIONAL (outcome-token) share balance cache.
        # token_id -> (shares_on_chain, refreshed_at_ts). Populated by
        # _worker_positions_loop's periodic refresh and by _place_buy /
        # _place_sell after a confirmed fill. _cap_sell_shares reads this
        # to skip the per-SELL get_balance_allowance HTTP round-trip
        # (~150–300 ms) whenever the cached entry is < COND_BALANCE_TTL old.
        self._cond_balance: dict[str, tuple[float, float]] = {}

    # Max age of a _cond_balance entry that can satisfy a SELL without a
    # synchronous on-chain re-read. Must be < the background refresh interval
    # in _worker_positions_loop so the cache is essentially always hot.
    COND_BALANCE_TTL_SEC = 5.0

    # ── Trade event emission ─────────────────────────────────────────────────
    def _emit_trade(
        self, *, action: str, direction: str, reason: str,
        price: float, size: float, status: str, error: Optional[str] = None,
    ) -> None:
        self.broadcast({
            "type": "trade",
            "ts":   time.time(),
            "data": {
                "action":    action,
                "direction": direction,
                "reason":    reason,
                "price":     price,
                "size":      size,
                "status":    status,
                "error":     error,
            },
        })

    # ── Paper-mode book-walking fill simulator ───────────────────────────────
    _paper_rng = staticmethod(random.random)

    def _simulate_paper_fill(
        self, *, side: str, direction: str,
        requested_usd: Optional[float], requested_shares: Optional[float],
        limit_price: Optional[float] = None,
        order_type: str = "FAK",
    ) -> tuple[bool, Optional[str], float]:
        """Walk the visible book to estimate a realistic fill.

        Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure
        or on a GTC order that's resting on the book without crossing.

        For GTC orders:
          - BUY with limit_price < best_ask: rests, returns (True, None, 0.0).
          - SELL with limit_price > best_bid: rests, returns (True, None, 0.0).
          - Else: crosses spread, walks book up to limit (taker behavior).

        For FAK orders: walks book regardless of limit (taker semantics).

        Failure modes (all return ok=False):
          - "no_liq"           — book is empty
          - "insufficient_liq" — cumulative liquidity at any price < requested
        """
        from config import _BUY, _SELL
        if side == _BUY:
            book = self.state.up_asks if direction == "UP" else self.state.down_asks
            levels = sorted(book.items(), key=lambda kv: kv[0])             # asks ascending
            if not levels:
                return False, "no_liq", 0.0
            best_ask = levels[0][0]
            # GTC that doesn't cross: order rests on book; no fill yet.
            if order_type == "GTC" and limit_price is not None and limit_price < best_ask:
                return True, None, 0.0
            if requested_usd is None:
                raise ValueError("BUY requires requested_usd")
            target_usd = float(requested_usd)
            consumed_usd, consumed_shares = 0.0, 0.0
            for price, shares_at_level in levels:
                # Respect the limit price: don't walk past it.
                if limit_price is not None and price > limit_price:
                    break
                level_usd = price * shares_at_level
                remaining_usd = target_usd - consumed_usd
                if remaining_usd <= level_usd:
                    take_shares = remaining_usd / price
                    consumed_shares += take_shares
                    consumed_usd += take_shares * price
                    break
                consumed_usd += level_usd
                consumed_shares += shares_at_level
            else:
                # Walked all levels without breaking — check if we got enough.
                if consumed_usd < target_usd:
                    return False, "insufficient_liq", 0.0
            if consumed_shares <= 0:
                return False, "insufficient_liq", 0.0
            avg_price = consumed_usd / consumed_shares
            return True, None, avg_price

        # SELL
        book = self.state.up_bids if direction == "UP" else self.state.down_bids
        levels = sorted(book.items(), key=lambda kv: kv[0], reverse=True)   # bids descending
        if not levels:
            return False, "no_liq", 0.0
        best_bid = levels[0][0]
        # GTC that doesn't cross: order rests.
        if order_type == "GTC" and limit_price is not None and limit_price > best_bid:
            return True, None, 0.0
        if requested_shares is None:
            raise ValueError("SELL requires requested_shares")
        target_shares = float(requested_shares)
        consumed_usd, consumed_shares = 0.0, 0.0
        for price, shares_at_level in levels:
            # Respect the limit price: don't walk past it (downward for SELLs).
            if limit_price is not None and price < limit_price:
                break
            remaining_shares = target_shares - consumed_shares
            if remaining_shares <= shares_at_level:
                consumed_shares += remaining_shares
                consumed_usd += remaining_shares * price
                break
            consumed_shares += shares_at_level
            consumed_usd += shares_at_level * price
        else:
            if consumed_shares < target_shares:
                return False, "insufficient_liq", 0.0
        if consumed_shares <= 0:
            return False, "insufficient_liq", 0.0
        avg_price = consumed_usd / consumed_shares
        return True, None, avg_price

    # ── Auto-trade flag flippers (no strategy attached) ──────────────────────
    def toggle_auto(self) -> dict:
        self.state.auto.enabled = not self.state.auto.enabled
        if self.state.auto.enabled:
            self.log("auto", "Auto-trade ENABLED (no strategy attached)")
        else:
            self.log("auto", "Auto-trade DISABLED")
        return self._broadcast_auto_state()

    def set_auto_config(self, *, size: Optional[float], order_type: Optional[str]) -> dict:
        if size is not None and size > 0:
            self.state.auto.size = float(size)
        if order_type in ("FAK", "GTC"):
            self.state.auto.order_type = order_type
        return self._broadcast_auto_state()

    def _auto_stop(self, reason: str) -> None:
        self.state.auto.enabled = False
        self.state.auto.busy    = False
        self._broadcast_auto_state()
        self.log("auto", f"⛔ AUTO STOPPED  {reason}", level="error")

    def _broadcast_auto_state(self) -> dict:
        from dataclasses import asdict
        d = asdict(self.state.auto)
        self.broadcast({
            "type": "auto_state",
            "ts":   time.time(),
            "data": d,
        })
        return d

    # ── Place buy ────────────────────────────────────────────────────────────
    async def _place_buy(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, label: str,
        *, manage_busy: bool = True,
    ) -> tuple[bool, Optional[str], float]:
        if manage_busy:
            self.state.auto.busy = True
        try:
            m = self.state.market
            T = int(m.end_ts - time.time()) if m else 0
            bp  = self.state.btc_price
            tgt = self.state.target_price
            # Legacy momentum preflight: skip the buy when BTC is on the wrong
            # side of target. This is a holdover from the v2 momentum strategy
            # — irrelevant for v3 maker (which uses extreme_guard) and for
            # complement-arb (which is directionless). Only apply for legacy
            # labels and explicit operator labels.
            _STRATEGY_V3_LABELS = {
                "MAKER_BID", "MAKER_ASK",
                "COMPLEMENT_ARB",
                "CERTAIN_WINNER",
                "FORCE_FLAT", "ADAPTIVE_CUT", "SINGLE_WINDOW_KILL",
            }
            if tgt and bp and label not in _STRATEGY_V3_LABELS:
                if direction == "UP" and bp <= tgt:
                    self.log("auto", f"▷ BUY UP skipped — BTC ${bp:,.2f} not above target ${tgt:,.2f} [{label}]")
                    return False, None, 0.0
                if direction == "DOWN" and bp >= tgt:
                    self.log("auto", f"▷ BUY DOWN skipped — BTC ${bp:,.2f} not below target ${tgt:,.2f} [{label}]")
                    return False, None, 0.0

            ask_book = self.state.up_asks if direction == "UP" else self.state.down_asks
            available_usdc = sum(p * s for p, s in ask_book.items()) if ask_book else 0.0
            actual_size = min(size, available_usdc)

            # Cap to wallet USDC (with 1% headroom for fees) so we never fire
            # a doomed over-budget order. The CLOB rejection of an over-budget
            # FOK costs a full ~300–500 ms round-trip; clipping client-side is
            # ~free. state.balance is refreshed every 2 s by _worker_positions_loop.
            wallet_usdc = self.state.balance
            if wallet_usdc > 0:
                actual_size = min(actual_size, wallet_usdc * 0.99)

            if actual_size < 1.0:
                if wallet_usdc > 0 and actual_size < wallet_usdc:
                    self.log("auto", f"▷ BUY {direction} skipped — ask liquidity ${available_usdc:.2f} < $1")
                else:
                    self.log("auto", f"▷ BUY {direction} skipped — wallet USDC ${wallet_usdc:.2f} too low")
                return False, None, 0.0

            self.log(
                "auto",
                f"▶ BUY {direction} [{label}] @ {token_price:.3f} size=${actual_size:.2f} T={T}s"
                + (f" (capped from ${size:.2f}, liq=${available_usdc:.2f})" if actual_size < size else "")
            )
            self._emit_trade(
                action="buy", direction=direction, reason=label,
                price=token_price, size=actual_size, status="submitted",
            )
            from config import _BUY
            price_arg: Optional[float] = None
            if order_type == "GTC":
                # Use the caller's intended limit price (token_price), NOT the
                # best ask. The v3 maker strategy posts GTC bids deliberately
                # below the ask (capped by STRAT_MAKER_TICK); overriding to
                # best_ask would convert every maker post into a crossing
                # taker order, defeating the maker design and silently paying
                # taker fees.
                price_arg = token_price
            self.log_trade(
                f"→ BUY {direction}  @ {token_price:.3f}  size=${actual_size:.2f}  "
                f"liq=${available_usdc:.2f}  T={T}s  [{label}]"
            )
            if STRAT_PAPER_MODE:
                # Paper mode short-circuit is pure-Python (no blocking I/O);
                # mirror _place_sell and call directly to avoid an unnecessary
                # thread hop that breaks deterministic test ordering.
                ok, err, fill_price = self._submit_order(
                    token_id, direction, order_type, price_arg, actual_size, _BUY,
                )
            else:
                ok, err, fill_price = await asyncio.to_thread(
                    self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
                )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                gtc_resting = (order_type == "GTC" and fill_price <= 0.0)
                if not gtc_resting:
                    shares = round(actual_size / effective_price, 6) if effective_price else 0.0
                    inv = self.state.auto.inventory
                    fills_ts = time.time()
                    if direction == "UP":
                        total_shares = inv.shares_up + shares
                        if total_shares > 0:
                            inv.entry_up_price = (
                                (inv.entry_up_price * inv.shares_up + effective_price * shares)
                                / total_shares
                            )
                        inv.shares_up = total_shares
                        inv.entry_up_ts = fills_ts
                    else:
                        total_shares = inv.shares_down + shares
                        if total_shares > 0:
                            inv.entry_down_price = (
                                (inv.entry_down_price * inv.shares_down + effective_price * shares)
                                / total_shares
                            )
                        inv.shares_down = total_shares
                        inv.entry_down_ts = fills_ts
                    self.state.auto.buy_count += 1
                    # Bump the on-chain share-balance cache so the immediately
                    # following TP-SELL doesn't pay for a synchronous balance
                    # refetch. The next _worker_positions_loop tick (≤ 2 s)
                    # will reconcile with the authoritative CLOB value.
                    prior_shares = (self._cond_balance.get(token_id) or (0.0, 0.0))[0]
                    self._cond_balance[token_id] = (prior_shares + shares, time.time())
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=effective_price, size=actual_size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="failed", error=err,
                )
            return ok, err, fill_price
        finally:
            # Always reset busy AND broadcast the final state — covers early
            # returns (skipped paths), success, and failure. Broadcasting in
            # the finally is what unsticks the frontend's `auto.busy` flag,
            # which gates the manual buy/sell buttons.
            # When manage_busy=False the calling dispatcher owns the lock.
            if manage_busy:
                self.state.auto.busy = False
                self._broadcast_auto_state()

    # ── Place sell ───────────────────────────────────────────────────────────
    async def _place_sell(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, reason: str = "",
        *, manage_busy: bool = True,
    ) -> tuple[bool, Optional[str], float]:
        if manage_busy:
            self.state.auto.busy = True
        size = self._cap_sell_shares(token_id, size)
        # Pre-flight: on-chain balance is zero. Tracked holding is stale
        # (unsettled buy, wrong token, or lost state). Clear it so the
        # strategy stops re-firing SELL on phantom shares every tick, and
        # skip the doomed CLOB round-trip entirely.
        if size <= 0:
            self.log(
                "auto",
                f"▷ SELL {direction} skipped — on-chain balance is 0 (clearing stale inventory)",
                level="warn",
            )
            if direction == "UP":
                self.state.auto.inventory.shares_up = 0.0
                self.state.auto.inventory.entry_up_price = 0.0
            else:
                self.state.auto.inventory.shares_down = 0.0
                self.state.auto.inventory.entry_down_price = 0.0
            if self.state.auto.inventory.is_flat():
                self.state.auto.buy_count = 0
            if manage_busy:
                self.state.auto.busy = False
                self._broadcast_auto_state()
            return False, None, 0.0
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        inv = self.state.auto.inventory
        entry = (inv.entry_up_price if direction == "UP" else inv.entry_down_price)
        self.log(
            "auto",
            f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f} ATTEMPT  T={T}s"
        )
        self._emit_trade(
            action="sell", direction=direction, reason=reason,
            price=token_price, size=size, status="submitted",
        )
        from config import _SELL, STRAT_PAPER_MODE
        price_arg: Optional[float] = None
        if order_type == "GTC":
            # Use the caller's intended limit price (token_price), NOT the
            # best bid. Same reasoning as _place_buy: the v3 maker strategy
            # posts GTC asks deliberately above the bid (capped by
            # STRAT_MAKER_TICK); overriding to best_bid would silently
            # convert every maker SELL into a crossing taker order.
            price_arg = token_price
        try:
            if STRAT_PAPER_MODE:
                ok, err, fill_price = self._submit_order(
                    token_id, direction, order_type, price_arg, size, _SELL,
                )
            else:
                ok, err, fill_price = await asyncio.to_thread(
                    self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
                )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                actual_pnl = (effective_price - entry) * size if entry > 0 else 0.0
                self.log(
                    "auto",
                    f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
                    + f"  entry={entry:.3f} → fill={effective_price:.3f}"
                    f"  PnL=${actual_pnl:+.2f}  T={T}s"
                )
                self.log_trade(
                    f"→ SELL {direction}  entry={entry:.3f}  fill={effective_price:.3f}  "
                    f"PnL=${actual_pnl:+.2f}  T={T}s"
                )
                # Accrue realized P&L on this fill. Drives the paper-balance
                # widget on the frontend (paper_balance_init + realized_pnl_today).
                # In live mode it tracks session-cumulative realized P&L.
                if entry > 0 and size > 0:
                    self.state.auto.realized_pnl_today += actual_pnl
                    self._maybe_trip_daily_kill()
                inv = self.state.auto.inventory
                if direction == "UP":
                    inv.shares_up = max(0.0, inv.shares_up - size)
                    if inv.shares_up == 0:
                        inv.entry_up_price = 0.0
                else:
                    inv.shares_down = max(0.0, inv.shares_down - size)
                    if inv.shares_down == 0:
                        inv.entry_down_price = 0.0
                if inv.is_flat():
                    self.state.auto.buy_count = 0
                # Decrement the cached on-chain share balance. The
                # _worker_positions_loop refresh will reconcile to the
                # authoritative CLOB value on the next tick (≤ 2 s).
                prior_shares = (self._cond_balance.get(token_id) or (0.0, 0.0))[0]
                self._cond_balance[token_id] = (max(0.0, prior_shares - size), time.time())
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=effective_price, size=size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="failed", error=err,
                )
            return ok, err, fill_price
        finally:
            # Reset busy AND broadcast the final state. Same rationale as
            # _place_buy: without the finally-broadcast, the frontend stays
            # stuck on busy=True and disables the manual buttons forever.
            # When manage_busy=False the calling dispatcher owns the lock.
            if manage_busy:
                self.state.auto.busy = False
                self._broadcast_auto_state()

    # ── Conditional balance helpers ──────────────────────────────────────────
    def _conditional_balance_shares(self, token_id: str) -> Optional[float]:
        from config import AssetType, BalanceAllowanceParams, CLOB_OK, OUTCOME_TOKEN_DECIMALS
        if not self._clob or not CLOB_OK or AssetType is None or BalanceAllowanceParams is None:
            return None
        try:
            r = self._clob.get_balance_allowance(BalanceAllowanceParams(
                asset_type=AssetType.CONDITIONAL,
                token_id=token_id,
            ))
            if not isinstance(r, dict):
                return None
            raw = r.get("balance")
            if raw is None:
                return None
            units = int(float(str(raw)))
            return units / (10**OUTCOME_TOKEN_DECIMALS)
        except Exception:
            return None

    def _cap_sell_shares(self, token_id: str, tracked_shares: float) -> float:
        from config import STRAT_PAPER_MODE
        tracked_shares = max(0.0, float(tracked_shares))
        if STRAT_PAPER_MODE:
            # Paper holdings have no on-chain reality, so the live-mode
            # safety margin (a 0.99/0.998 haircut against floating-point
            # drift) would just leak 1% of P&L per round-trip. Return the
            # full tracked share count (floored to 6 decimal precision to
            # match Polymarket's outcome-token granularity).
            return math.floor(tracked_shares * 1_000_000) / 1_000_000

        # Read the cached on-chain share count first — _worker_positions_loop
        # refreshes the cache every ~2 s in the background, and successful
        # BUY/SELL fills update it synchronously. The synchronous CLOB GET
        # only fires when the cache is empty or stale (cold start or a long
        # network stall). This is the SELL hot-path latency win.
        now = time.time()
        cached = self._cond_balance.get(token_id)
        if cached is not None and (now - cached[1]) < self.COND_BALANCE_TTL_SEC:
            on_chain: Optional[float] = cached[0]
        else:
            on_chain = self._conditional_balance_shares(token_id)
            if on_chain is not None:
                self._cond_balance[token_id] = (on_chain, now)

        if on_chain is None:
            # CLOB unreachable AND cache empty — fall back to tracked count
            # with a 1% safety haircut against float drift.
            cap = tracked_shares * 0.99
        elif on_chain <= 0:
            # Definitively zero on-chain. Submitting anyway burns ~400ms per
            # doomed attempt against the CLOB. Return 0 so _submit_order's
            # `amt <= 0` guard short-circuits with no network round-trip.
            return 0.0
        else:
            cap = min(tracked_shares, on_chain * 0.998)
        cap = math.floor(max(0.0, cap) * 1_000_000) / 1_000_000
        return cap

    @staticmethod
    def _parse_raw_balance_from_clob_error(err: str) -> Optional[int]:
        m = re.search(r"balance:\s*(\d+)", err, re.I)
        return int(m.group(1)) if m else None

    # ── Order submission (sync, runs in thread) — returns (ok, err_msg, fill_price) ──────
    def _submit_order(
        self, token_id: str, direction: str, order_type: str,
        price: Optional[float], size: float, side: str,
    ) -> tuple[bool, Optional[str], float]:
        from config import (
            _BUY, _SELL,
            MarketOrderArgs, OrderArgs, OrderType, OUTCOME_TOKEN_DECIMALS,
            STRAT_PAPER_MODE, STRAT_PAPER_REJECT_PROB,
        )
        side_label = "BUY" if side == _BUY else "SELL"
        # ── Paper mode: book-walk simulation with optional latency reject ──
        if STRAT_PAPER_MODE:
            sz_log = f"${size:.2f}" if side == _BUY else f"{size:.6f} sh"

            if self._paper_rng() < STRAT_PAPER_REJECT_PROB:
                self.log("auto", f"📝 PAPER {side_label} {direction} REJECTED — paper_latency_reject")
                self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  FAILED (paper_latency_reject)")
                return False, "paper_latency_reject", 0.0

            ok, err, avg_price = self._simulate_paper_fill(
                side=side, direction=direction,
                requested_usd=(size if side == _BUY else None),
                requested_shares=(size if side == _SELL else None),
                limit_price=price,
                order_type=order_type,
            )
            if not ok:
                self.log("auto", f"📝 PAPER {side_label} {direction} FAILED — {err}")
                self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  FAILED ({err})")
                return False, err, 0.0

            # Synthesize a client_id so the v3 orchestrator can register and
            # later reconcile/cancel this paper order. Without a non-None oid
            # _dispatch_maker_post would skip the OpenOrderTrack registration
            # and every Pyth tick would re-post the same resting bid forever
            # (the reconcile loop in desired_quotes wouldn't see it as an
            # existing order and would emit POST again).
            paper_oid = f"paper-{int(time.time() * 1000)}-{self._paper_oid_seq}"
            self._paper_oid_seq += 1
            self.log("auto", f"📝 PAPER {side_label} {direction} size={sz_log} avg_fill={avg_price:.4f} id={paper_oid}")
            self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  avg_fill={avg_price:.4f}")
            return True, paper_oid, avg_price

        if self._clob is None:
            msg = "CLOB not authenticated – cannot place order"
            self.log("auto", f"✗ {side_label} {direction} FAILED: {msg}", level="error")
            return False, msg, 0.0

        # FAK slippage cap is computed per-attempt from the live WS book
        # (see inside the loop). The pad below is the worst-case price
        # tolerance: 5¢ on top of the current top-of-book for BUY, 5¢
        # below for SELL. Widened from 3¢ after observing that by the time
        # our HTTP POST reaches the CLOB (~300–500 ms), market makers have
        # already repriced and the 3¢ cushion was being cleared on volatile
        # ticks. 5¢ is ~7–10 % worst-case slippage on a $0.50–0.70 share.
        SLIP_PAD = 0.05

        work_size  = size
        for attempt in range(2):
            # Per-attempt latency breakdown — all in milliseconds:
            #   cap    = synchronous get_balance_allowance(CONDITIONAL) when
            #            _cond_balance cache is cold/stale (SELL only; BUY skips).
            #            Steady state with the 2 s fast-tier refresh: 0 ms.
            #   sdk    = SDK-internal time (EIP-712 sign + cache reads +
            #            __ensure_market_info_cached on cold-cache markets +
            #            retry-wrapper bookkeeping). = submit - post.
            #   post   = pure HTTP POST round-trip to clob.polymarket.com,
            #            captured via the _timed_post wrapper installed at
            #            auth. This is the geographic-RTT floor.
            #   submit = total time spent inside create_and_post_* (sdk + post).
            #   total  = full _submit_order attempt including cap + exception handling.
            t_start = time.perf_counter()
            t_cap_ms = t_submit_ms = t_post_ms = 0.0
            # Recompute the FAK slippage cap from the LIVE WS book on every
            # attempt. Between attempt 1 and attempt 2 we typically see 1-2 s
            # of latency during which the book may drift further away — using
            # attempt 1's stale slip_price for attempt 2 was a leading cause
            # of double-kills observed in production logs.
            slip_price: Optional[float] = None
            if order_type == "FAK":
                book_top = price if attempt == 0 else 0.0  # only trust caller's price on attempt 1
                if not book_top:
                    book = (self.state.up_asks if side == _BUY and direction == "UP" else
                            self.state.down_asks if side == _BUY else
                            self.state.up_bids if direction == "UP" else
                            self.state.down_bids)
                    book_top = (min(book) if side == _BUY else max(book)) if book else 0.0
                if book_top > 0:
                    slip_price = (min(book_top + SLIP_PAD, 0.99) if side == _BUY
                                  else max(book_top - SLIP_PAD, 0.01))
            try:
                t0 = time.perf_counter()
                amt = self._cap_sell_shares(token_id, work_size) if side == _SELL else work_size
                t_cap_ms = (time.perf_counter() - t0) * 1000.0
                if side == _SELL and amt <= 0:
                    total_ms = (time.perf_counter() - t_start) * 1000.0
                    self.log(
                        "auto",
                        f"✗ SELL {direction} FAILED: no spendable shares  "
                        f"[cap={t_cap_ms:.0f}ms total={total_ms:.0f}ms]",
                        level="error",
                    )
                    return False, "no spendable shares", 0.0

                # For FOK BUY only: pass user_usdc_balance so the SDK's
                # adjust_market_buy_amount caps `amount` client-side using
                # the latest USDC balance + market fees. Without this, an
                # over-budget order still gets signed and POSTed and then
                # rejected by the CLOB with "balance is not enough" —
                # wasting a full ~300–500 ms round-trip per attempt. The
                # 0.99 headroom covers fee_rate * fee_exponent rounding
                # the SDK adds back on top of `amount`.
                usdc_bal = self.state.balance
                # Enable the _post timing capture for the duration of this
                # submit only — see _clob_init_sync for the wrapper.
                self._last_http_post_ms = 0.0
                self._http_post_active  = True
                t1 = time.perf_counter()
                try:
                    if order_type == "FAK":
                        resp = self._clob.create_and_post_market_order(
                            MarketOrderArgs(
                                token_id=token_id, amount=amt, side=side,
                                price=slip_price or 0,
                                user_usdc_balance=(usdc_bal * 0.99 if side == _BUY and usdc_bal > 0 else 0),
                            ),
                            order_type=OrderType.FAK,
                        )
                    else:
                        resp = self._clob.create_and_post_order(
                            OrderArgs(
                                token_id=token_id, price=price, size=amt, side=side,
                            ),
                            order_type=OrderType.GTC,
                        )
                finally:
                    self._http_post_active = False
                t_submit_ms = (time.perf_counter() - t1) * 1000.0
                t_post_ms   = self._last_http_post_ms
                t_sdk_ms    = max(0.0, t_submit_ms - t_post_ms)
                total_ms    = (time.perf_counter() - t_start) * 1000.0

                oid    = (resp.get("orderID", "") or "")[:16] if isinstance(resp, dict) else ""
                status = resp.get("status", "")               if isinstance(resp, dict) else str(resp)
                filled = resp.get("size_matched", "")         if isinstance(resp, dict) else ""
                slip_log = f" slip={slip_price:.3f}" if slip_price else ""
                lat = (
                    f"[cap={t_cap_ms:.0f}ms sdk={t_sdk_ms:.0f}ms "
                    f"post={t_post_ms:.0f}ms submit={t_submit_ms:.0f}ms "
                    f"total={total_ms:.0f}ms attempt={attempt+1}{slip_log}]"
                )
                msg = (
                    f"✓ {side_label} {direction} CONFIRMED  id={oid}  status={status}"
                    + (f"  filled={filled}" if filled else "")
                    + f"  {lat}"
                )
                self.log("auto", msg)
                sz_log = f"${amt:.2f}" if side == _BUY else f"{amt:.6f} sh"
                price_log = slip_price if order_type == "FAK" else price
                self.log_trade(
                    f"✓ {side_label} {direction}  size={sz_log}  price={price_log}  "
                    f"id={oid}  status={status}  {lat}"
                )
                return True, oid or None, 0.0

            except Exception as e:
                # Make sure the capture flag is cleared if create_and_post_*
                # raised — the inner try/finally already does this for the
                # happy path, but a raise from inside the with-block above
                # would also flow through here. Idempotent.
                self._http_post_active = False
                total_ms = (time.perf_counter() - t_start) * 1000.0
                t_post_ms = self._last_http_post_ms
                t_sdk_ms  = max(0.0, t_submit_ms - t_post_ms) if t_submit_ms else 0.0
                raw = e.args[0] if e.args else e
                if hasattr(raw, "text"):
                    err = raw.text or str(raw)
                elif hasattr(raw, "content"):
                    err = raw.content.decode(errors="replace")
                else:
                    err = (getattr(e, "error", None) or getattr(e, "message", None)
                           or str(e) or repr(e))
                err = str(err).strip()
                slip_log = f" slip={slip_price:.3f}" if slip_price else ""
                lat = (
                    f"[cap={t_cap_ms:.0f}ms sdk={t_sdk_ms:.0f}ms "
                    f"post={t_post_ms:.0f}ms submit={t_submit_ms:.0f}ms "
                    f"total={total_ms:.0f}ms{slip_log}]"
                )
                self.log_trade(
                    f"✗ {side_label} {direction}  attempt={attempt+1}  size={work_size:.6f}  "
                    f"{lat}  error={err}"
                )

                if side == _BUY and any(k in err.lower() for k in
                                        ("insufficient", "not enough", "balance", "allowance")):
                    self._auto_stop(f"Insufficient USDC – BUY {direction} ${work_size:.2f}: {err}")
                    return False, err, 0.0

                if side == _SELL and attempt == 0:
                    raw_bal = self._parse_raw_balance_from_clob_error(err)
                    if raw_bal is not None and raw_bal > 0:
                        work_size = (raw_bal / (10**OUTCOME_TOKEN_DECIMALS)) * 0.998
                        work_size = math.floor(work_size * 1_000_000) / 1_000_000
                        self.log("auto", "↻ Retrying SELL (size capped to CLOB-reported balance)")
                        continue

                if attempt == 0:
                    self.log("auto", f"↻ Retrying {side_label} {direction}… {err[:160]}", level="warn")
                    continue

                self.log("auto", f"✗ {side_label} {direction} FAILED: {err}", level="error")
                return False, err, 0.0

        return False, "exhausted attempts", 0.0

    # ── Strategy v3 orchestrator ─────────────────────────────────────────────
    async def _check_strategy(
        self,
        now: float,
        price: float,
        track: list[float],
    ) -> None:
        """Strategy v3 orchestrator. Called every Pyth tick from _on_pyth_tick.

        Priority order: complement-arb → endgame → mid-window maker.
        """
        from strategy_fair       import compute_fair
        from strategy_maker      import BookSnapshot, MakerParams, desired_quotes
        from strategy_endgame    import EndgameParams, endgame_action
        from strategy_complement import ComplementParams, complement_opportunity

        m    = self.state.market
        auto = self.state.auto
        if m is None or auto.busy:
            return

        # Risk-envelope short-circuit
        if auto.daily_loss_kill_at > 0:
            return
        if now < auto.pause_until_ts:
            return

        # Single-window kill: if this window's mark-to-realized P&L is below
        # the threshold, force-flat all inventory and pause until window end.
        window_pnl = auto.realized_pnl_today - auto.window_entry_balance
        if window_pnl < -STRAT_SINGLE_WINDOW_KILL:
            if not auto.inventory.is_flat():
                self.log(
                    "auto",
                    f"SINGLE-WINDOW KILL: pnl=${window_pnl:.2f} < limit=-${STRAT_SINGLE_WINDOW_KILL:.2f}",
                    "warn",
                )
                if auto.inventory.shares_up > 0:
                    top_bid = max(self.state.up_bids.keys()) if self.state.up_bids else 0.0
                    if top_bid > 0:
                        auto.busy = True
                        asyncio.ensure_future(self._place_sell(
                            "UP", m.up_token, top_bid, auto.inventory.shares_up,
                            "FAK", "SINGLE_WINDOW_KILL",
                        ))
                if auto.inventory.shares_down > 0:
                    top_bid = max(self.state.down_bids.keys()) if self.state.down_bids else 0.0
                    if top_bid > 0:
                        auto.busy = True
                        asyncio.ensure_future(self._place_sell(
                            "DOWN", m.down_token, top_bid, auto.inventory.shares_down,
                            "FAK", "SINGLE_WINDOW_KILL",
                        ))
            auto.pause_until_ts = m.end_ts
            return

        T_remaining = m.end_ts - now
        book = BookSnapshot(
            up_bids=dict(self.state.up_bids),
            up_asks=dict(self.state.up_asks),
            down_bids=dict(self.state.down_bids),
            down_asks=dict(self.state.down_asks),
        )

        # ── 1. Complement arb (highest priority, every tick) ─────────────
        comp_params = ComplementParams(
            margin=STRAT_COMPLEMENT_MARGIN, size=STRAT_COMPLEMENT_SIZE,
        )
        arb = complement_opportunity(book, comp_params)
        if arb is not None:
            self.log("auto", f"complement arb: cost={arb.buy_up_at + arb.buy_down_at:.4f}", "info")
            auto.busy = True
            asyncio.ensure_future(self._fire_complement(arb, m.up_token, m.down_token))
            return

        # Compute σ once per orchestrator call, with caching.
        sigma = self._maybe_recompute_sigma(now)
        target = self.state.target_price
        if target <= 0:
            return

        # ── 2. Endgame ────────────────────────────────────────────────────
        if T_remaining <= STRAT_ENDGAME_T_S:
            end_params = EndgameParams(
                endgame_t_s=STRAT_ENDGAME_T_S,
                force_flat_t_s=STRAT_FORCE_FLAT_T_S,
                certain_threshold=STRAT_CERTAIN_THRESHOLD,
                certain_min_price=STRAT_CERTAIN_MIN_PRICE,
                certain_max_price=STRAT_CERTAIN_MAX_PRICE,
                endgame_size=STRAT_ENDGAME_SIZE,
                adaptive_cut_threshold=STRAT_ADAPTIVE_CUT_THRESHOLD,
            )
            actions = endgame_action(
                spot=price, open_price=target, sigma=sigma, T_remaining=T_remaining,
                book=book, inventory=auto.inventory,
                up_token=m.up_token, down_token=m.down_token, params=end_params,
            )
            # First sweep: cancel all open v3 quotes (we are exiting maker regime).
            for cid in list(auto.open_orders_v3.keys()):
                if auto.open_orders_v3[cid].status == "POSTED":
                    auto.busy = True
                    asyncio.ensure_future(self._fire_cancel(cid, "endgame-sweep"))
                    return
            # Then issue the first endgame action.
            for action in actions:
                auto.busy = True
                asyncio.ensure_future(self._dispatch_endgame(action, m))
                return
            return

        # ── 3. Mid-window maker ───────────────────────────────────────────
        if T_remaining > STRAT_MID_T_MAX_S:
            return   # warmup, no σ history yet
        maker_params = MakerParams(
            buffer=STRAT_BUFFER, gamma=STRAT_GAMMA,
            maker_size=STRAT_MAKER_SIZE, maker_tp=STRAT_MAKER_TP,
            reprice_threshold=STRAT_REPRICE_THRESHOLD,
            max_quote_age_s=STRAT_MAX_QUOTE_AGE_S,
            adverse_k=STRAT_ADVERSE_K,
            min_book_depth=STRAT_MIN_BOOK_DEPTH,
            extreme_guard=STRAT_EXTREME_GUARD,
            maker_tick=STRAT_MAKER_TICK,
        )
        p_fair = compute_fair(price, target, sigma, T_remaining)

        # Adverse-cancel pass (independent of desired_quotes).
        adverse_cid = self._first_adverse_quote(price, sigma, STRAT_ADVERSE_K)
        if adverse_cid is not None:
            self._record_adverse_cancel(now)
            if self._adverse_cancel_rate(now) >= STRAT_ADVERSE_CANCEL_RATE_KILL:
                self.log("auto", "adverse-cancel-rate kill: pause 5min", "warn")
                auto.pause_until_ts = now + 300.0
            auto.busy = True
            asyncio.ensure_future(self._fire_cancel(adverse_cid, "adverse"))
            return

        actions = desired_quotes(
            p_fair=p_fair, book=book, inventory=auto.inventory,
            sigma=sigma, T_remaining=T_remaining,
            current_orders=auto.open_orders_v3,
            up_token=m.up_token, down_token=m.down_token,
            params=maker_params,
        )
        # Process CANCEL first (clean state), then POST. One action per tick.
        for action in actions:
            if action.kind == "CANCEL":
                auto.busy = True
                asyncio.ensure_future(self._fire_cancel(action.client_id, "reprice"))
                return
        for action in actions:
            if action.kind == "POST":
                auto.busy = True
                asyncio.ensure_future(self._dispatch_maker_post(action, m, price))
                return
        # All remaining are LEAVE_ALONE → no-op.

    # ── Strategy v3 helpers ──────────────────────────────────────────────────
    def _maybe_trip_daily_kill(self) -> None:
        """Set auto.daily_loss_kill_at if realized loss exceeds STRAT_DAILY_LOSS_KILL.

        Idempotent: once tripped, the timestamp is not overwritten.
        """
        if self.state.auto.daily_loss_kill_at > 0:
            return
        loss = -self.state.auto.realized_pnl_today
        if loss > STRAT_DAILY_LOSS_KILL:
            self.state.auto.daily_loss_kill_at = time.time()
            self.log(
                "auto",
                f"DAILY-LOSS KILL: realized=-${loss:.2f} > limit=${STRAT_DAILY_LOSS_KILL:.2f}",
                "error",
            )

    def _maybe_recompute_sigma(self, now: float) -> float:
        from strategy_fair import compute_sigma
        s = self.state.auto.sigma_state
        if now - s.last_computed_ts < STRAT_SIGMA_REFRESH_S and s.last_sigma > 0:
            return s.last_sigma
        sigma = compute_sigma(list(self.state.spot_history), STRAT_SIGMA_LOOKBACK_S)
        s.last_computed_ts = now
        s.last_sigma = sigma
        s.history_window_s = STRAT_SIGMA_LOOKBACK_S
        return sigma

    def _first_adverse_quote(self, spot_now: float, sigma: float, k: float) -> str | None:
        if sigma <= 0:
            return None
        threshold = k * sigma * spot_now    # adverse if |Δlog_p| × spot exceeds k×σ×spot
        for cid, t in self.state.auto.open_orders_v3.items():
            if t.status != "POSTED":
                continue
            if t.spot_at_post <= 0:
                continue
            drift = spot_now - t.spot_at_post
            # BID is adverse when spot dropped (we'd buy too high).
            # ASK is adverse when spot rose (we'd sell too low).
            if t.side == "BUY" and -drift > threshold:
                return cid
            if t.side == "SELL" and drift > threshold:
                return cid
        return None

    def _record_adverse_cancel(self, now: float) -> None:
        a = self.state.auto.adverse_cancels_min
        a.append(now)
        cutoff = now - 60.0
        while a and a[0] < cutoff:
            a.pop(0)

    def _adverse_cancel_rate(self, now: float) -> int:
        self._record_adverse_cancel(now)   # idempotent prune
        return len(self.state.auto.adverse_cancels_min)

    async def _fire_cancel(self, client_id: str, reason: str) -> None:
        """Wrapper for orchestrator-fired cancels that resets auto.busy.

        The orchestrator sets auto.busy=True before scheduling a cancel via
        ensure_future. Without this wrapper resetting busy in a finally, a
        single cancel would lock the orchestrator forever (every subsequent
        tick short-circuits at `if auto.busy: return`).
        """
        try:
            await self._cancel_order(client_id, reason)
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()

    async def _fire_complement(self, arb, up_token: str, down_token: str) -> None:
        """Two simultaneous FAK BUYs for a complement-arb opportunity."""
        try:
            size_up   = arb.shares * arb.buy_up_at
            size_down = arb.shares * arb.buy_down_at
            await asyncio.gather(
                self._place_buy("UP",   up_token,   arb.buy_up_at,   size_up,   "FAK", "COMPLEMENT_ARB", manage_busy=False),
                self._place_buy("DOWN", down_token, arb.buy_down_at, size_down, "FAK", "COMPLEMENT_ARB", manage_busy=False),
                return_exceptions=True,
            )
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()

    async def _dispatch_endgame(self, action, market) -> None:
        """Translate one EndgameAction into the engine call."""
        from strategy_endgame import EndgameAction
        try:
            if not isinstance(action, EndgameAction):
                self.log("auto", f"endgame: unknown action {action}", "error")
                return
            if action.kind == "FAK_SELL":
                direction = "UP" if action.token == market.up_token else "DOWN"
                await self._place_sell(direction, action.token, action.price, action.size, "FAK", action.reason, manage_busy=False)
            elif action.kind == "GTC_BUY":
                direction = "UP" if action.token == market.up_token else "DOWN"
                await self._place_buy(direction, action.token, action.price, action.size * action.price, "GTC", action.reason, manage_busy=False)
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()

    async def _dispatch_maker_post(self, action, market, spot_now: float) -> None:
        """Translate one maker POST QuoteAction into _place_buy / _place_sell."""
        from strategy_maker import QuoteAction
        from models import OpenOrderTrack
        try:
            assert isinstance(action, QuoteAction)
            direction = "UP" if action.token == market.up_token else "DOWN"
            if action.side == "BUY":
                # action.size for BUY is in USDC (set to params.maker_size, which
                # is documented as "$ per resting quote"). _place_buy takes size
                # in USDC, so pass it directly — do NOT multiply by price.
                # (Old code had `action.price * action.size` which double-
                # converted, shrinking a $5 desired quote into a $2.75 actual.)
                ok, cid, _fill = await self._place_buy(
                    direction, action.token, action.price, action.size,
                    "GTC", "MAKER_BID", manage_busy=False,
                )
            else:
                # action.size for SELL is in shares (set to inventory.shares_<side>).
                # _place_sell takes size in shares, so pass directly.
                ok, cid, _fill = await self._place_sell(
                    direction, action.token, action.price, action.size,
                    "GTC", "MAKER_ASK", manage_busy=False,
                )
            if ok and cid:
                self.state.auto.open_orders_v3[cid] = OpenOrderTrack(
                    client_id=cid,
                    token=action.token,
                    side=action.side,
                    price=action.price,
                    size=action.size,
                    posted_ts=time.time(),
                    spot_at_post=spot_now,
                )
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()

    async def _cancel_order(self, client_id: str, reason: str) -> bool:
        """Cancel a resting limit order tracked in auto.open_orders_v3.

        Returns True on success, False if the order_id is unknown or the
        remote cancel fails. In paper mode (STRAT_PAPER_MODE=1) the cancel
        is local-only: we mark the track CANCELLED and return.
        """
        track = self.state.auto.open_orders_v3.get(client_id)
        if track is None:
            self.log("auto", f"cancel: unknown client_id={client_id}", "warn")
            return False

        if STRAT_PAPER_MODE:
            track.status = "CANCELLED"
            # Remove from open_orders_v3 so the orchestrator's reconcile loop
            # in desired_quotes doesn't iterate this entry and emit another
            # CANCEL on it (which would loop forever in paper mode).
            self.state.auto.open_orders_v3.pop(client_id, None)
            self.log("auto", f"paper-cancel id={client_id} reason={reason}", "info")
            return True

        if self._clob is None:
            self.log("auto", "cancel: CLOB not authenticated", "warn")
            return False

        track.status = "CANCEL_INFLIGHT"
        t0 = time.time()
        try:
            await asyncio.to_thread(self._clob.cancel_order, order_id=client_id)
        except Exception as e:
            self.log("auto", f"cancel failed id={client_id}: {e}", "error")
            track.status = "POSTED"   # roll back optimistic state
            return False
        track.status = "CANCELLED"
        # Same reasoning as paper mode: drop the entry so the reconcile loop
        # doesn't keep emitting CANCEL on an order the CLOB has already removed.
        self.state.auto.open_orders_v3.pop(client_id, None)
        lat_ms = (time.time() - t0) * 1000
        self.log("auto", f"cancel ok id={client_id} reason={reason} lat={lat_ms:.0f}ms", "info")
        return True

    # ── Worker: Pyth SSE price feed ──────────────────────────────────────────
    async def _worker_pyth(self) -> None:
        url = f"https://hermes.pyth.network/v2/updates/price/stream?ids[]={PYTH_BTC_ID}"
        self.log("pyth", "Connecting (SSE)…")
        while not self._stopped:
            try:
                async with httpx.AsyncClient(timeout=None) as c:
                    async with c.stream(
                        "GET", url,
                        # read=30 detects silent TCP stalls (e.g., NAT entry
                        # dropped during network instability) — without this,
                        # aiter_lines() blocks forever and the worker never
                        # reconnects. Pyth Hermes ticks every ~400ms when
                        # healthy, so 30s is ~75x normal cadence.
                        timeout=httpx.Timeout(connect=8, read=30, write=8, pool=8),
                    ) as resp:
                        self._set_pyth_connected(True)
                        self.log("pyth", "Connected")
                        async for line in resp.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            data = json.loads(line[5:])
                            parsed = data.get("parsed", [])
                            if not parsed:
                                continue
                            p = parsed[0]["price"]
                            price = float(p["price"]) * (10 ** int(p["expo"]))
                            self._on_pyth_tick(price)
            except Exception as e:
                self._set_pyth_connected(False)
                self.log("pyth", f"Disconnected – {e}", level="warn")
                await asyncio.sleep(3)

    # ── Worker: Pyth Pro (Lazer) low-latency WebSocket feed ──────────────────
    async def _worker_pyth_pro(self) -> None:
        url = PYTH_PRO_WS_URL
        headers = {"Authorization": f"Bearer {PYTH_PRO_API_KEY}"}
        sub_msg = json.dumps({
            "type":               "subscribe",
            "subscriptionId":     1,
            "channel":            PYTH_PRO_CHANNEL,
            "formats":            [],
            "properties":         ["price", "exponent"],
            "priceFeedIds":       [PYTH_PRO_BTC_ID],
            "parsed":             True,
            "deliveryFormat":     "json",
            "jsonBinaryEncoding": "hex",
        })
        retry_delay = 3
        self.log("pyth", f"Connecting (Pro / {PYTH_PRO_CHANNEL})…")
        while not self._stopped:
            try:
                async with websockets.connect(
                    url,
                    additional_headers=headers,
                    ping_interval=20, ping_timeout=20,
                    open_timeout=10,
                ) as ws:
                    await ws.send(sub_msg)
                    self._set_pyth_connected(True)
                    retry_delay = 3
                    self.log("pyth", f"Connected (Pro / {PYTH_PRO_CHANNEL})")
                    while not self._stopped:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=30)
                        except asyncio.TimeoutError:
                            # Lazer should push within the channel cadence; 30s without
                            # a single message means the connection is stalled.
                            raise RuntimeError("no message for 30s")
                        msg = json.loads(raw)
                        if msg.get("type") != "streamUpdated":
                            continue
                        feeds = (msg.get("parsed") or {}).get("priceFeeds") or []
                        if not feeds:
                            continue
                        f = feeds[0]
                        # price is i64 mantissa as a string; exponent is i16.
                        price = float(f["price"]) * (10 ** int(f["exponent"]))
                        self._on_pyth_tick(price)
            except Exception as e:
                self._set_pyth_connected(False)
                self.log("pyth", f"Disconnected (Pro) – {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)

    def _set_pyth_connected(self, ok: bool) -> None:
        if self.state.pyth_connected != ok:
            self.state.pyth_connected = ok
            self.broadcast({
                "type": "connection",
                "ts":   time.time(),
                "data": {
                    "pyth": self.state.pyth_connected,
                    "poly": self.state.poly_connected,
                    "clob": self.state.clob_authenticated,
                },
            })

    def _on_pyth_tick(self, price: float) -> None:
        prev = self.state.btc_price or price
        self.state.btc_prev  = prev
        self.state.btc_price = price

        now = time.time()
        sh = self.state.spot_history
        sh.append((now, price))
        cutoff = now - 310
        # Amortized O(1) trim: pop the oldest item while it's outside the
        # 310s window. Replaces the prior O(n) list-comprehension rebuild.
        while sh and sh[0][0] < cutoff:
            sh.popleft()

        # Rolling last-10 price track (newest first, oldest last).
        track = self.state.btc_price_track
        track.insert(0, price)
        del track[10:]

        # btc_tick — high frequency
        self.broadcast({
            "type": "btc_tick",
            "ts":   now,
            "data": {"price": price, "prev": prev},
        })

        asyncio.ensure_future(self._check_strategy(now, price, track))

    # ── Worker: Market rotation every 30s ────────────────────────────────────
    async def _worker_market_loop(self) -> None:
        last_slug = ""
        while not self._stopped:
            slug   = _btc_slug()
            market = await fetch_market(slug)
            if market:
                if slug != last_slug:
                    self.log("market", slug)
                    last_slug = slug
                    await self._on_market_rotation(market)
                self.state.market = market
                self.broadcast({
                    "type": "market",
                    "ts":   time.time(),
                    "data": {
                        "slug":       market.slug,
                        "end_ts":     market.end_ts,
                        "up_token":   market.up_token,
                        "down_token": market.down_token,
                        "up_price":   market.up_price,
                        "down_price": market.down_price,
                    },
                })
            else:
                self.log("market", f"Not found: {slug}", level="warn")
            await asyncio.sleep(30)

    async def _on_market_rotation(self, market) -> None:
        async with self._lock:
            # ── Settle any held positions BEFORE clearing them. ──────────
            # Polymarket resolves the binary at $1 (win) or $0 (loss). We
            # approximate the resolution using the last Pyth tick vs the
            # window's openPrice (target_price). Without this, an open
            # position at rotation would be silently abandoned and the
            # paper-balance widget would tick back up by openCost — looking
            # exactly like a "balance reset to init" bug.
            #
            # If target_price was never populated for this window we cannot
            # settle reliably; we log a warning and skip the credit. The
            # cost of the entry is effectively forfeited (paid for, never
            # realized) — same behavior as the prior strategy code.
            btc_price    = self.state.btc_price
            target_price = self.state.target_price
            inv          = self.state.auto.inventory
            # Settle any open inventory positions before clearing them.
            for direction, shares, entry_price in (
                ("UP",   inv.shares_up,   inv.entry_up_price),
                ("DOWN", inv.shares_down, inv.entry_down_price),
            ):
                if shares <= 0:
                    continue
                if target_price <= 0.0:
                    self.log(
                        "auto",
                        f"⏰ {direction} resolved but target_price=0 "
                        f"— skipping P&L credit (entry={entry_price:.3f}, "
                        f"shares={shares:.2f})",
                        level="warn",
                    )
                    continue
                # Polymarket resolves UP=YES on BTC_END >= BTC_START (ties go to UP).
                if direction == "UP":
                    settle_value_per_share = 1.0 if btc_price >= target_price else 0.0
                else:  # DOWN
                    settle_value_per_share = 1.0 if btc_price < target_price else 0.0
                pnl_usd = (settle_value_per_share - entry_price) * shares
                self.state.auto.realized_pnl_today += pnl_usd
                outcome = "WIN" if settle_value_per_share > 0.0 else "LOSS"
                self.log(
                    "auto",
                    f"⏰ {direction} resolved {outcome} "
                    f"entry={entry_price:.3f} pnl={pnl_usd:+.2f}",
                )
                self.log_trade(
                    f"⏰ {direction} resolved {outcome}  "
                    f"entry={entry_price:.3f}  "
                    f"settle={settle_value_per_share:.0f}  "
                    f"pnl={pnl_usd:+.2f}"
                )
                self._emit_trade(
                    action="sell",
                    direction=direction,
                    reason="Resolution",
                    price=settle_value_per_share,
                    size=shares,
                    status="confirmed",
                )

            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # Consec-loss kill: bookkeep prior window's P&L.
            prior_window_pnl = self.state.auto.realized_pnl_today - self.state.auto.window_entry_balance
            if prior_window_pnl < 0:
                self.state.auto.consec_losing_windows += 1
            elif prior_window_pnl > 0:
                self.state.auto.consec_losing_windows = 0
            if self.state.auto.consec_losing_windows >= STRAT_CONSEC_LOSS_KILL:
                self.state.auto.pause_until_ts = time.time() + 1800.0
                self.log(
                    "auto",
                    f"CONSEC-LOSS KILL: {self.state.auto.consec_losing_windows} losing windows → pause 30m",
                    "warn",
                )
            # Reset strategy v3 state on rotation.
            self.state.auto.inventory        = InventoryState()
            self.state.auto.open_orders_v3   = {}
            self.state.auto.sigma_state      = SigmaState()
            self.state.auto.window_entry_balance = self.state.auto.realized_pnl_today
            self.state.auto.buy_count        = 0
            # Drop cached on-chain share counts for the previous window's
            # tokens — they were settled at rotation, so any cached value
            # is meaningless. _worker_positions_loop will repopulate for
            # the new window within ~2 s.
            self._cond_balance.clear()
            # spot_history is intentionally NOT cleared so the chart line
            # carries continuously across the 5-minute market boundary.
            # The 310-second retention in _on_pyth_tick keeps it bounded.
        # Pre-warm the SDK's per-token caches (`tick_size`, `neg_risk`,
        # `fee_info`) so the first order of the new window doesn't pay the
        # ~100–200 ms lazy `__ensure_market_info_cached` HTTP GET. Fire and
        # forget — by the time the strategy signals, the cache is hot. The
        # SDK is sync-only, so wrap in to_thread.
        if self._clob is not None:
            asyncio.create_task(
                asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
                name="prewarm-market-info",
            )
        self._broadcast_auto_state()

    # ── Worker: Polymarket price-to-beat (openPrice) ─────────────────────────
    async def _worker_poly_price_to_beat(self) -> None:
        """Poll polymarket.com/api/crypto/crypto-price for openPrice (target)."""
        last_slug = ""
        while not self._stopped:
            await asyncio.sleep(3)
            m = self.state.market
            if not m or self.state.target_price:
                continue
            if m.slug != last_slug:
                last_slug = m.slug
            start_ts  = m.end_ts - 300
            end_iso   = datetime.fromtimestamp(m.end_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            start_iso = datetime.fromtimestamp(start_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            url = (
                "https://polymarket.com/api/crypto/crypto-price"
                f"?symbol=BTC&eventStartTime={start_iso}"
                f"&variant=fiveminute&endDate={end_iso}"
            )
            try:
                async with httpx.AsyncClient(timeout=8) as c:
                    r = await c.get(url)
                    if r.status_code != 200:
                        continue
                    data = r.json()
                    open_price = data.get("openPrice")
                    if open_price:
                        self.state.target_price = float(open_price)
                        self.log("market", f"Price-to-beat {_fmt_usd(float(open_price))}")
                        self.broadcast({
                            "type": "target",
                            "ts":   time.time(),
                            "data": {"price": float(open_price)},
                        })
            except Exception as e:
                self.log("market", f"Price-to-beat fetch error: {e}", level="warn")

    # ── Worker: Polymarket WS orderbook ──────────────────────────────────────
    async def _worker_poly_ws(self) -> None:
        self.log("poly", "Waiting for market…")
        current_up_token = ""
        retry_delay = 3
        while not self._stopped:
            if not self.state.market:
                await asyncio.sleep(1)
                continue
            market     = self.state.market
            up_token   = market.up_token
            down_token = market.down_token
            token_ids  = [up_token, down_token]
            if up_token == current_up_token:
                await asyncio.sleep(1)
                continue
            current_up_token = up_token
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.log("poly", "Subscribing…")
            try:
                async with websockets.connect(
                    POLY_WS_URL, ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    await ws.send(json.dumps({
                        "assets_ids":             token_ids,
                        "type":                   "market",
                        "initial_dump":           True,
                        "level":                  2,
                        "custom_feature_enabled": True,
                    }))
                    self._set_poly_connected(True)
                    retry_delay = 3
                    self.log("poly", "Connected")
                    while not self._stopped:
                        if self.state.market and self.state.market.up_token != current_up_token:
                            break
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=12)
                        except asyncio.TimeoutError:
                            await ws.send("PING")
                            continue
                        if raw == "PONG":
                            continue
                        events = json.loads(raw)
                        if isinstance(events, dict):
                            events = [events]
                        for ev in events:
                            self._apply_poly_ws_event(ev, up_token, down_token)
            except Exception as e:
                self._set_poly_connected(False)
                self.log("poly", f"Error – {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)
                current_up_token = ""

    def _set_poly_connected(self, ok: bool) -> None:
        if self.state.poly_connected != ok:
            self.state.poly_connected = ok
            self.broadcast({
                "type": "connection",
                "ts":   time.time(),
                "data": {
                    "pyth": self.state.pyth_connected,
                    "poly": self.state.poly_connected,
                    "clob": self.state.clob_authenticated,
                },
            })

    def _apply_poly_ws_event(self, ev: dict, up_token: str, down_token: str) -> None:
        asset = ev.get("asset_id", "")
        is_up   = (asset == up_token)
        is_down = (asset == down_token)
        if not is_up and not is_down:
            return
        etype = ev.get("event_type", "")

        if etype == "book":
            bids = {float(b["price"]): float(b["size"]) for b in ev.get("bids", []) if float(b["size"]) > 0}
            asks = {float(a["price"]): float(a["size"]) for a in ev.get("asks", []) if float(a["size"]) > 0}
            if is_up:
                self.state.up_bids = bids
                self.state.up_asks = asks
            else:
                self.state.down_bids = bids
                self.state.down_asks = asks
            self._mark_ob_dirty()

        elif etype == "price_change":
            price = float(ev.get("price", 0))
            size  = float(ev.get("size", 0))
            side  = ev.get("side", "")
            if is_up:
                book = self.state.up_bids if side == "BUY" else self.state.up_asks
            else:
                book = self.state.down_bids if side == "BUY" else self.state.down_asks
            if size == 0:
                book.pop(price, None)
            else:
                book[price] = size
            self._mark_ob_dirty()

        elif etype == "last_trade_price":
            lp = float(ev.get("price", 0))
            m = self.state.market
            if m and lp > 0:
                if is_up:
                    m.up_price   = lp
                    m.down_price = round(1.0 - lp, 4)
                else:
                    m.down_price = lp
                    m.up_price   = round(1.0 - lp, 4)
                self.broadcast({
                    "type": "market",
                    "ts":   time.time(),
                    "data": {
                        "slug":       m.slug,
                        "end_ts":     m.end_ts,
                        "up_token":   m.up_token,
                        "down_token": m.down_token,
                        "up_price":   m.up_price,
                        "down_price": m.down_price,
                    },
                })

    # ── Orderbook coalescing (100 ms) ────────────────────────────────────────
    def _mark_ob_dirty(self) -> None:
        self._ob_dirty = True
        if self._ob_flusher_task is None or self._ob_flusher_task.done():
            self._ob_flusher_task = asyncio.create_task(self._ob_flusher())

    async def _ob_flusher(self) -> None:
        await asyncio.sleep(0.1)
        if not self._ob_dirty:
            return
        self._ob_dirty = False
        s = self.state
        up_buy    = min(s.up_asks.keys())   if s.up_asks   else 0.0
        up_sell   = max(s.up_bids.keys())   if s.up_bids   else 0.0
        down_buy  = min(s.down_asks.keys()) if s.down_asks else 0.0
        down_sell = max(s.down_bids.keys()) if s.down_bids else 0.0
        self.broadcast({
            "type": "orderbook",
            "ts":   time.time(),
            "data": {
                "up_bids":   list(s.up_bids.items()),
                "up_asks":   list(s.up_asks.items()),
                "down_bids": list(s.down_bids.items()),
                "down_asks": list(s.down_asks.items()),
                "up_buy":    up_buy,
                "up_sell":   up_sell,
                "down_buy":  down_buy,
                "down_sell": down_sell,
            },
        })

    # ── Worker: Live Chainlink BTC/USD (P_current) ───────────────────────────
    async def _worker_chainlink_live(self) -> None:
        sub = {"action": "subscribe", "subscriptions": [{
            "topic":   "crypto_prices_chainlink",
            "type":    "*",
            "filters": "{\"symbol\":\"btc/usd\"}",
        }]}
        retry_delay = 3
        while not self._stopped:
            try:
                async with websockets.connect(
                    "wss://ws-live-data.polymarket.com",
                    ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    retry_delay = 3
                    await ws.send(json.dumps(sub))
                    last_ping = 0.0
                    while not self._stopped:
                        now = time.time()
                        if now - last_ping >= 5.0:
                            await ws.send("PING")
                            last_ping = now
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=6)
                        except asyncio.TimeoutError:
                            continue
                        if raw in ("PONG", "PING"):
                            continue
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            continue
                        if msg.get("topic") != "crypto_prices_chainlink":
                            continue
                        payload = msg.get("payload") or {}
                        if str(payload.get("symbol", "")).lower() != "btc/usd":
                            continue
                        val = payload.get("value")
                        if val:
                            self.state.chainlink_price = float(val)
                            self.state.chainlink_ts    = time.time()
                            self.broadcast({
                                "type": "chainlink",
                                "ts":   self.state.chainlink_ts,
                                "data": {"price": self.state.chainlink_price},
                            })
            except Exception as e:
                self.log("chainlink", f"live error: {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)

    # ── Worker: positions + orders + balance refresh loop ────────────────────
    async def _worker_positions_loop(self) -> None:
        """Two-tier refresh.

        Every 2 s ("fast tier"): USDC balance and the per-token CONDITIONAL
        share balances for the current up/down tokens. These feed the BUY
        size cap and the SELL `_cond_balance` cache that lets `_cap_sell_shares`
        skip its synchronous CLOB GET on the hot path.

        Every 10 s ("slow tier", every 5th iteration): the Data API positions
        list and open orders. These are display-only; their freshness doesn't
        affect order-submission latency.
        """
        FAST_INTERVAL_SEC = 2
        SLOW_EVERY_N = 5
        counter = 0
        while not self._stopped:
            await asyncio.sleep(FAST_INTERVAL_SEC)
            counter += 1
            run_slow = (counter % SLOW_EVERY_N == 0)

            # ── Fast tier (every 2 s) ─────────────────────────────────────
            if self._clob:
                await asyncio.to_thread(self._refresh_balance)
                await asyncio.to_thread(self._refresh_cond_balance)

            # ── Slow tier (every 10 s) ────────────────────────────────────
            if not run_slow:
                continue
            address = WALLET_ADDR
            if not address and self._clob:
                try:
                    address = self._clob.get_address()
                except Exception:
                    pass
            if address:
                positions = await fetch_positions(address)
                self.state.positions = positions
                portfolio = sum(p.size * p.cur_price for p in positions)
                self.state.portfolio_val = portfolio
                self.broadcast({
                    "type": "positions",
                    "ts":   time.time(),
                    "data": {
                        "positions": [self._position_to_dict(p) for p in positions],
                    },
                })
                self.broadcast({
                    "type": "balance",
                    "ts":   time.time(),
                    "data": {
                        "balance":       self.state.balance,
                        "portfolio_val": portfolio,
                    },
                })
            if self._clob:
                await asyncio.to_thread(self._refresh_orders)

    def _refresh_cond_balance(self) -> None:
        """Re-read on-chain CONDITIONAL share balances for the current
        market's up/down tokens. Keeps `_cond_balance` fresh enough that
        `_cap_sell_shares` never has to fetch synchronously on the hot path.
        """
        m = self.state.market
        if m is None:
            return
        now = time.time()
        for token in (m.up_token, m.down_token):
            if not token:
                continue
            shares = self._conditional_balance_shares(token)
            if shares is not None:
                self._cond_balance[token] = (shares, now)

    @staticmethod
    def _position_to_dict(p: Position) -> dict:
        return {
            "label":      p.label,
            "size":       p.size,
            "avg_price":  p.avg_price,
            "cur_price":  p.cur_price,
            "pnl":        p.pnl,
            "pnl_pct":    p.pnl_pct,
            "created_at": p.created_at,
        }

    @staticmethod
    def _open_order_to_dict(o: OpenOrder) -> dict:
        return {
            "order_id":      o.order_id,
            "label":         o.label,
            "side":          o.side,
            "price":         o.price,
            "original_size": o.original_size,
            "size_matched":  o.size_matched,
            "status":        o.status,
            "created_at":    o.created_at,
        }

    def _refresh_orders(self) -> None:
        try:
            raw = self._clob.get_open_orders(OpenOrderParams()) or []
            orders: list[OpenOrder] = []
            m = self.state.market
            for o in raw:
                if not m:
                    continue
                asset = o.get("asset_id", "")
                label = ("UP"   if asset == m.up_token else
                         "DOWN" if asset == m.down_token else "?")
                raw_ts = o.get("created_at") or o.get("createdAt") or ""
                created_at = ""
                if raw_ts:
                    try:
                        created_at = datetime.fromtimestamp(
                            int(raw_ts), tz=timezone.utc
                        ).strftime("%m-%d %H:%M")
                    except Exception:
                        try:
                            dt = datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00"))
                            created_at = dt.strftime("%m-%d %H:%M")
                        except Exception:
                            created_at = str(raw_ts)[:16]
                orders.append(OpenOrder(
                    order_id      = o.get("id", "")[-10:],
                    label         = label,
                    side          = o.get("side", ""),
                    price         = float(o.get("price", 0)),
                    original_size = float(o.get("original_size", 0)),
                    size_matched  = float(o.get("size_matched", 0)),
                    status        = o.get("status", ""),
                    created_at    = created_at,
                ))
            self.state.open_orders = orders
            self.broadcast({
                "type": "orders",
                "ts":   time.time(),
                "data": {"orders": [self._open_order_to_dict(o) for o in orders]},
            })
            try:
                self._reconcile_open_orders_v3(raw)
            except Exception as e:
                self.log("auto", f"reconcile_open_orders_v3 failed: {e}", "error")
        except Exception as e:
            # status_code=None marks transient transport errors (DNS hiccup,
            # connection reset, brief timeout) — they recover on the next 10s
            # tick and aren't worth logging. Real API errors carry a code.
            msg = str(e)
            if "status_code=None" in msg:
                return
            self.log("clob", f"Orders refresh error: {e}", level="warn")

    def _reconcile_open_orders_v3(self, raw_orders: list[dict]) -> None:
        """Reconcile auto.open_orders_v3 against CLOB get_open_orders snapshot.

        For each tracked OpenOrderTrack:
          - If the CLOB no longer reports it: assume fully matched or
            externally cancelled. Drop the entry.
          - Else: compute delta = current_size_matched - track.size_matched_observed.
            For BUY: shares_credit = delta / price; add to inventory.shares_<side>,
            update VWAP entry.
            For SELL: shares_debit = delta (size_matched is in shares for sells);
            decrement inventory.shares_<side>, clear entry_price if zero.

        size_matched semantics (per Polymarket CLOB API):
          - BUY: size_matched is USDC amount matched (price × shares).
          - SELL: size_matched is shares matched.
        """
        by_id = {o.get("id", ""): o for o in raw_orders if o.get("id")}
        m = self.state.market
        if m is None:
            return
        for cid in list(self.state.auto.open_orders_v3.keys()):
            track = self.state.auto.open_orders_v3[cid]
            o = by_id.get(cid)
            if o is None:
                # The CLOB no longer reports this order. Either fully filled
                # or externally cancelled. Drop the tracker; do not infer
                # additional fill (the last delta we observed was already
                # credited; if the final tail filled we'd miss it but the
                # next _refresh_cond_balance pass will reconcile via the
                # on-chain CONDITIONAL balance).
                track.status = "FILLED"
                del self.state.auto.open_orders_v3[cid]
                continue
            cur_size_matched = float(o.get("size_matched", 0))
            delta = cur_size_matched - track.size_matched_observed
            if delta > 0:
                inv = self.state.auto.inventory
                is_up = (track.token == m.up_token)
                if track.side == "BUY":
                    shares_credit = round(delta / track.price, 6) if track.price > 0 else 0.0
                    if is_up:
                        total = inv.shares_up + shares_credit
                        if total > 0:
                            inv.entry_up_price = (
                                (inv.entry_up_price * inv.shares_up + track.price * shares_credit)
                                / total
                            )
                        inv.shares_up = total
                        inv.entry_up_ts = time.time()
                    else:
                        total = inv.shares_down + shares_credit
                        if total > 0:
                            inv.entry_down_price = (
                                (inv.entry_down_price * inv.shares_down + track.price * shares_credit)
                                / total
                            )
                        inv.shares_down = total
                        inv.entry_down_ts = time.time()
                else:  # SELL — delta is in shares
                    shares_debit = delta
                    if is_up:
                        inv.shares_up = max(0.0, inv.shares_up - shares_debit)
                        if inv.shares_up == 0:
                            inv.entry_up_price = 0.0
                    else:
                        inv.shares_down = max(0.0, inv.shares_down - shares_debit)
                        if inv.shares_down == 0:
                            inv.entry_down_price = 0.0
            track.size_matched_observed = cur_size_matched
            # Fully filled?
            original_size = float(o.get("original_size", 0))
            if original_size > 0 and cur_size_matched >= original_size:
                track.status = "FILLED"
                del self.state.auto.open_orders_v3[cid]

    def _refresh_balance(self) -> None:
        # Authoritative balance source is py-clob-client's `get_balance_allowance`.
        # The SDK knows the funder/proxy address (via signature_type), so it
        # returns the wallet that actually holds the USDC — eth_call against
        # WALLET_ADDR would read $0 for proxy/safe setups.
        from config import AssetType, BalanceAllowanceParams, OUTCOME_TOKEN_DECIMALS
        if not self._clob or AssetType is None or BalanceAllowanceParams is None:
            return
        try:
            r = self._clob.get_balance_allowance(BalanceAllowanceParams(
                asset_type=AssetType.COLLATERAL,
            ))
        except Exception as e:
            msg = str(e)
            if "status_code=None" in msg:
                return
            self.log("clob", f"Balance fetch error: {e}", level="warn")
            return
        if not isinstance(r, dict):
            return
        raw = r.get("balance")
        if raw is None:
            return
        bal = int(float(str(raw))) / (10 ** OUTCOME_TOKEN_DECIMALS)
        self.state.balance = bal
        self.broadcast({
            "type": "balance",
            "ts":   time.time(),
            "data": {
                "balance":       bal,
                "portfolio_val": self.state.portfolio_val,
            },
        })

    # ── Worker: SDK-driven preflight (server health + allowances) ────────────
    async def _worker_preflight(self) -> None:
        """Verify CLOB reachability and on-chain allowances using py-clob-client.

        Replaces the prior `bullpen polymarket preflight` + `approve --check`
        subprocess calls. Two phases:

          1. Post-auth: `get_ok` + `get_server_time` confirm transport, then
             `get_balance_allowance(COLLATERAL)` confirms USDC balance and the
             USDC→Exchange allowance the CLOB will use for BUY orders.

          2. After the first market arrives: `get_balance_allowance(CONDITIONAL,
             token_id=up_token)` confirms the ERC-1155 sell approval.

        For EOA accounts (SIG_TYPE=0) the CTF Exchange settles by calling
        `transferFrom` on the user's wallet, so a non-zero allowance is
        required and `/balance-allowance` returns the real ERC-20 value.

        For POLY_PROXY / POLY_GNOSIS_SAFE accounts (SIG_TYPE>0) the proxy
        contract holds the funds and the CTF Exchange settles via a relayer
        that Polymarket pre-registers as a trusted operator inside the
        proxy. No ERC-20 allowance exists between the proxy and the
        Exchange — `/balance-allowance` correctly returns 0 even on a fully
        usable wallet. We surface the values but skip the "needs approval"
        warning since the on-chain storage we'd be checking is the wrong
        slot for this signature type.

        The CLOB caches per-wallet balance/allowance and only refreshes on
        explicit `update_balance_allowance` calls, on filled trades, or on
        TTL expiry. We call `update_balance_allowance` before each read to
        force a re-check against on-chain state, so the reported numbers
        are authoritative regardless of cache age.
        """
        from config import AssetType, BalanceAllowanceParams, OUTCOME_TOKEN_DECIMALS, SIG_TYPE
        for _ in range(60):
            if self._clob:
                break
            await asyncio.sleep(1)
        if not self._clob:
            self.log("preflight", "CLOB never authenticated — skipping", level="warn")
            return

        is_proxy = SIG_TYPE > 0
        sig_label = {0: "EOA", 1: "POLY_PROXY", 2: "POLY_GNOSIS_SAFE"}.get(SIG_TYPE, f"SIG_TYPE={SIG_TYPE}")
        self.log("preflight", f"Running SDK checks ({sig_label})…")

        # ── Phase 1: transport + USDC allowance ─────────────────────────────
        try:
            await asyncio.to_thread(self._clob.get_ok)
            srv_time = await asyncio.to_thread(self._clob.get_server_time)
            self.log("preflight", f"CLOB reachable ✓ (server_time={srv_time})")
        except Exception as e:
            self.log("preflight", f"CLOB unreachable: {e}", level="error")
            return

        try:
            # Force CLOB to re-read on-chain state for COLLATERAL (USDC). Without
            # this, the cache returns "0" on a cold bot start and yields a false
            # "allowance missing" warning even on fully-approved wallets.
            await asyncio.to_thread(
                self._clob.update_balance_allowance,
                BalanceAllowanceParams(asset_type=AssetType.COLLATERAL),
            )
            r = await asyncio.to_thread(
                self._clob.get_balance_allowance,
                BalanceAllowanceParams(asset_type=AssetType.COLLATERAL),
            )
            bal_raw  = int(float(str((r or {}).get("balance",  "0"))))
            allw_raw = int(float(str((r or {}).get("allowance", "0"))))
            bal_usdc = bal_raw  / (10 ** OUTCOME_TOKEN_DECIMALS)
            allw_usdc = allw_raw / (10 ** OUTCOME_TOKEN_DECIMALS)
            if is_proxy:
                # Proxy accounts don't use a standard ERC-20 allowance; the
                # value is informational only. The wallet is usable iff orders
                # actually fill, not iff this number is non-zero.
                self.log("preflight",
                         f"USDC balance ${bal_usdc:.2f}  "
                         f"(allowance n/a for {sig_label} — relayer settlement)")
            else:
                self.log("preflight", f"USDC balance ${bal_usdc:.2f}  allowance ${allw_usdc:.2f}")
                if allw_raw <= 0:
                    self.log(
                        "preflight",
                        "⚠ USDC allowance is 0 even after cache refresh — approve the "
                        "CTF Exchange to spend USDC before placing BUY orders",
                        level="warn",
                    )
        except Exception as e:
            self.log("preflight", f"USDC allowance check error: {e}", level="warn")

        # ── Phase 2: ERC-1155 (CONDITIONAL) allowance check ─────────────────
        # The CONDITIONAL allowance is a per-operator flag — when the user
        # calls setApprovalForAll(CTFExchange, true) once, the SDK reports
        # allowance=MaxUint256 for every outcome token. So we only need one
        # token to confirm: the current up_token.
        for _ in range(60):
            if self.state.market is not None:
                break
            await asyncio.sleep(1)
        m = self.state.market
        if m is None:
            self.log("approve", "No market arrived in 60s — skipping ERC-1155 check", level="warn")
            return
        try:
            # Same cold-cache-refresh dance for CONDITIONAL. Per-token, but the
            # setApprovalForAll boolean is per-operator, so refreshing once for
            # the current up_token is sufficient to surface the real state.
            await asyncio.to_thread(
                self._clob.update_balance_allowance,
                BalanceAllowanceParams(
                    asset_type=AssetType.CONDITIONAL,
                    token_id=m.up_token,
                ),
            )
            r = await asyncio.to_thread(
                self._clob.get_balance_allowance,
                BalanceAllowanceParams(
                    asset_type=AssetType.CONDITIONAL,
                    token_id=m.up_token,
                ),
            )
            allw_raw = int(float(str((r or {}).get("allowance", "0"))))
            if is_proxy:
                # Same proxy caveat as Phase 1: the ERC-1155 `isApprovedForAll`
                # slot we'd be reading is not the one the relayer-settled CTF
                # Exchange consults for SIG_TYPE>0. Show the value but skip
                # the "approval missing" warning.
                self.log("approve",
                         f"ERC-1155 allowance n/a for {sig_label} (relayer settlement); "
                         f"raw allowance={allw_raw}")
            elif allw_raw > 0:
                self.log("approve", "ERC-1155 sell approval verified ✓")
            else:
                self.log(
                    "approve",
                    "⚠ ERC-1155 sell approval missing even after cache refresh — "
                    "approve the CTF Exchange (setApprovalForAll) before placing SELL orders",
                    level="warn",
                )
        except Exception as e:
            self.log("approve", f"check error: {e}", level="warn")

    # ── Worker: CLOB client auth ─────────────────────────────────────────────
    async def _worker_clob_init(self) -> None:
        if not CLOB_OK:
            self.log("clob", "py-clob-client missing → read-only", level="warn")
            return
        if not PRIVATE_KEY:
            self.log("clob", "No PRIVATE_KEY in .env → read-only", level="warn")
            return
        # Retry indefinitely on transient transport errors (status_code=None,
        # 5xx). A single network hiccup at startup must not leave self._clob
        # as None for the rest of the session — without _clob, balance reads
        # the wrong (EOA) address and every order crashes with NoneType.
        delay = 3
        attempt = 0
        while not self._stopped:
            attempt += 1
            try:
                await asyncio.to_thread(self._clob_init_sync)
                return
            except Exception as e:
                msg = str(e)
                transient = (
                    "status_code=None" in msg
                    or "Request exception" in msg
                    or "timed out" in msg.lower()
                    or any(f"status_code={c}" in msg for c in (500, 502, 503, 504))
                )
                if not transient:
                    self.log("clob", f"Auth failed – {e}", level="error")
                    return
                self.log("clob",
                         f"Auth attempt {attempt} failed ({e}); retrying in {delay}s",
                         level="warn")
                await asyncio.sleep(delay)
                delay = min(delay * 2, 60)

    def _clob_init_sync(self) -> None:
        kwargs: dict = {"key": PRIVATE_KEY, "chain_id": CHAIN_ID}
        if SIG_TYPE:
            kwargs["signature_type"] = SIG_TYPE
        if FUNDER_ADDR and SIG_TYPE:
            kwargs["funder"] = FUNDER_ADDR
        # retry_on_error=True wraps every POST in a single 30 ms-delay retry
        # on transient errors (5xx, httpx network errors, status_code=None
        # timeouts). Stacks with our own 2-attempt loop in _submit_order.
        kwargs["retry_on_error"] = True
        client = ClobClient(CLOB_HOST, **kwargs)
        client.set_api_creds(client.create_or_derive_api_key())
        # Pre-warm `__cached_version` — without this, the first order of the
        # process pays an extra GET /version (~100–200 ms) inside the SDK's
        # __resolve_version. We're already on the network for set_api_creds,
        # so the marginal cost here is negligible.
        try:
            client.get_version()
        except Exception:
            # Non-fatal: __resolve_version's fallback returns 2 on error.
            pass

        # Wrap client._post so we can time the *actual* HTTP POST to the CLOB
        # (the network round-trip) separately from the SDK's surrounding work
        # (signing, cache lookups, header building, retry-wrapper bookkeeping).
        # _submit_order toggles _http_post_active around its create_and_post_*
        # call and reads _last_http_post_ms after; outside of that, the wrapper
        # is a transparent pass-through so other workers using _post (none today)
        # aren't affected.
        _orig_post = client._post
        def _timed_post(*args, **kwargs):  # noqa: ANN001 — match SDK signature
            if not self._http_post_active:
                return _orig_post(*args, **kwargs)
            t0 = time.perf_counter()
            try:
                return _orig_post(*args, **kwargs)
            finally:
                self._last_http_post_ms = (time.perf_counter() - t0) * 1000.0
        client._post = _timed_post

        self._clob = client
        self.state.clob_authenticated = True
        self.log("clob", "Authenticated ✓")
        self.broadcast({
            "type": "connection",
            "ts":   time.time(),
            "data": {
                "pyth": self.state.pyth_connected,
                "poly": self.state.poly_connected,
                "clob": self.state.clob_authenticated,
            },
        })

    # ── Lifecycle ─────────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Launch all worker tasks. Returns immediately; workers run in background."""
        self._started_at = time.time()
        # Pick the price-feed worker once at startup. PYTH_PRO_ENABLED+key
        # → Lazer WebSocket; otherwise Hermes SSE. Mismatch (enabled with
        # no key) falls back to SSE with a warning so the bot still runs.
        if PYTH_PRO_ENABLED and PYTH_PRO_API_KEY:
            self._tasks.append(asyncio.create_task(self._worker_pyth_pro(),      name="pyth-pro"))
        else:
            if PYTH_PRO_ENABLED and not PYTH_PRO_API_KEY:
                self.log("pyth", "PYTH_PRO_ENABLED=1 but PYTH_PRO_API_KEY is empty — falling back to Hermes SSE", level="warn")
            self._tasks.append(asyncio.create_task(self._worker_pyth(),          name="pyth"))
        self._tasks.append(asyncio.create_task(self._worker_market_loop(),       name="market-loop"))
        self._tasks.append(asyncio.create_task(self._worker_poly_price_to_beat(), name="price-to-beat"))
        self._tasks.append(asyncio.create_task(self._worker_chainlink_live(),    name="chainlink"))
        self._tasks.append(asyncio.create_task(self._worker_poly_ws(),          name="poly-ws"))
        self._tasks.append(asyncio.create_task(self._worker_clob_init(),        name="clob-init"))
        self._tasks.append(asyncio.create_task(self._worker_positions_loop(),   name="positions-loop"))
        self._tasks.append(asyncio.create_task(self._worker_preflight(),        name="preflight"))
        self.log("engine", "BotEngine started")

    async def stop(self) -> None:
        """Cancel all worker tasks and disconnect subscribers."""
        self._stopped = True
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            try:
                await t
            except (asyncio.CancelledError, Exception):
                pass
        self._tasks.clear()
        # Cancel the orderbook flusher (created ad-hoc, not in self._tasks)
        if self._ob_flusher_task and not self._ob_flusher_task.done():
            self._ob_flusher_task.cancel()
            try:
                await self._ob_flusher_task
            except (asyncio.CancelledError, Exception):
                pass
            self._ob_flusher_task = None
        # Signal subscribers to terminate
        for q in self._subscribers:
            try:
                q.put_nowait({"type": "shutdown", "ts": time.time(), "data": {}})
            except asyncio.QueueFull:
                pass
        self.log("engine", "BotEngine stopped")

    @property
    def uptime_seconds(self) -> float:
        return time.time() - self._started_at if self._started_at else 0.0

    # ── Logging ───────────────────────────────────────────────────────────────
    def log(self, source: str, msg: str, level: str = "info") -> None:
        """Append a structured log entry, broadcast it, and print to stdout.

        If `source` is empty, infer it from Rich-markup in `msg`.
        """
        ts = time.time()
        if not source:
            inferred_src, inferred_lvl = _infer_level_and_source(msg)
            source = inferred_src or "engine"
            if level == "info":
                level = inferred_lvl
        clean = _strip_markup(msg)
        entry = {"ts": ts, "source": source, "level": level, "msg": clean}
        self._log_buffer.append(entry)
        print(f"[{datetime.fromtimestamp(ts).strftime('%H:%M:%S')}] "
              f"{source:>9}  {clean}")
        self.broadcast({"type": "log", "ts": ts, "data": entry})

    def log_markup(self, raw_msg: str) -> None:
        """Backwards-compat for call sites that still pass Rich markup.

        Infers source and level from the markup, then strips and logs.
        """
        src, lvl = _infer_level_and_source(raw_msg)
        self.log(src or "engine", raw_msg, lvl)

    def recent_logs(self) -> list[dict]:
        return list(self._log_buffer)

    # ── Daily trade log ──────────────────────────────────────────────────────
    def log_trade(self, msg: str) -> None:
        """Append a plain-text line to logs/YYYY-MM-DD.log (strips Rich markup)."""
        try:
            log_dir = Path("logs")
            log_dir.mkdir(exist_ok=True)
            date_str = datetime.now().strftime("%Y-%m-%d")
            log_path = log_dir / f"{date_str}.log"
            clean = _strip_markup(msg)
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(f"{ts}  {clean}\n")
        except Exception:
            pass

    # ── Pub/sub ───────────────────────────────────────────────────────────────
    def broadcast(self, event: dict) -> None:
        """Fan out an event to every subscriber. Drops oldest on a full queue."""
        for q in self._subscribers:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                # drop oldest, then enqueue
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
                try:
                    q.put_nowait(event)
                except asyncio.QueueFull:
                    pass

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self._subscriber_queue_size)
        self._subscribers.append(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        try:
            self._subscribers.remove(q)
        except ValueError:
            pass

    def snapshot(self) -> dict:
        """Build a one-shot snapshot of the full engine state for new subscribers."""
        from dataclasses import asdict
        from config import STRAT_PAPER_MODE, STRAT_PAPER_BALANCE_INIT
        state = asdict(self.state)
        # asdict only walks fields, so it drops Position.pnl / pnl_pct (@property).
        state["positions"] = [self._position_to_dict(p) for p in self.state.positions]
        # spot_history is a deque internally for O(1) trim; coerce to list so
        # JSON serialization (and the frontend's array-typed wire schema) works.
        state["spot_history"] = list(self.state.spot_history)
        # Paper-mode metadata. STRAT_PAPER_MODE gates the frontend's paper-mode
        # indicator; STRAT_PAPER_BALANCE_INIT was used by the old Strategy v2
        # paper-balance widget alongside auto.realized_pnl_today, which no
        # longer exists in AutoState — the widget renders blank.
        state["paper_mode"]         = STRAT_PAPER_MODE
        state["paper_balance_init"] = STRAT_PAPER_BALANCE_INIT
        return {
            "type": "snapshot",
            "ts":   time.time(),
            "data": {
                "state": state,
                "logs":  list(self._log_buffer),
            },
        }
