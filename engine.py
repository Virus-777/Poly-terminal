"""BotEngine — headless monitor core."""
from __future__ import annotations

import asyncio
import json
import logging
import socket
import time

# py-clob-client v2 logs every non-200 response at ERROR with the URL + body.
# We don't read CLOB writes anymore, but the SDK still chatters on transient
# transport errors; silence it so logs stay clean. Real exceptions still
# raise to our handlers, which log them via BotEngine.log.
logging.getLogger("py_clob_client_v2.http_helpers.helpers").setLevel(logging.CRITICAL)
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Optional

import websockets

from api import fetch_market, fetch_positions
from config import (
    BINANCE_WS_URL,
    CHAIN_ID,
    CLOB_HOST,
    CLOB_OK,
    ClobClient,
    FUNDER_ADDR,
    OpenOrderParams,
    POLY_WS_URL,
    PRIVATE_KEY,
    SIG_TYPE,
    STRAT_CFG,
    STRAT_ENABLED,
    STRAT_INITIAL_BALANCE,
    STRAT_LATENCY_MS,
    STRAT_SIZE_USD,
    WALLET_ADDR,
)
from models import BtcMarket, OpenOrder, PaperPosition, Position, _btc_slug, _fmt_usd
from strategy import Action, BuyDown, BuyUp, SellDown, SellUp, compute_actions


@dataclass
class EngineState:
    # ── Price feeds ─────────────────────────────────────────────────────────
    btc_price:        float = 0.0
    btc_prev:         float = 0.0
    target_price:     float = 0.0
    chainlink_price:  float = 0.0
    chainlink_ts:     float = 0.0
    spot_history:     deque[tuple[float, float]] = field(default_factory=deque)
    # ── Connections ─────────────────────────────────────────────────────────
    spot_connected:      bool = False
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
    # ── Strategy v4 (paper) ─────────────────────────────────────────────────
    last_10_prices:        deque[float] = field(
        default_factory=lambda: deque(maxlen=10)
    )
    paper_up:              Optional[PaperPosition] = None
    paper_down:            Optional[PaperPosition] = None
    btc_above_band_since:  float = 0.0
    btc_below_band_since:  float = 0.0
    paper_realized_pnl:    float = 0.0
    paper_balance:         float = 0.0  # initialized to STRAT_INITIAL_BALANCE in BotEngine.__init__


# ── Log helpers ───────────────────────────────────────────────────────────────
# No Rich-markup stripping: strategy log lines use `[strat_a]`, `[take_profit]`,
# etc. which would be eaten by a `[\w]+` regex. Callers pass plain strings now.


# ── Engine ────────────────────────────────────────────────────────────────────
class BotEngine:
    """Headless monitor core. No HTTP/WebSocket awareness."""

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
        self._tick_event = asyncio.Event()
        # Per-side in-flight dispatch dedupe for the latency simulator:
        # key is "up"/"down", value is the pending Action. Cleared when the
        # delayed fill finalizes.
        self._in_flight: dict[str, "Action"] = {}
        self._clob = None  # Optional[ClobClient]
        # Paper-strategy starting balance. Real CLOB balance lives in
        # state.balance and comes from py_clob_client_v2.get_balance_allowance.
        self.state.paper_balance = STRAT_INITIAL_BALANCE

    # ── Worker: Binance BTC/USDT @trade WebSocket ────────────────────────────
    async def _worker_binance(self) -> None:
        url = BINANCE_WS_URL
        retry_delay = 3
        self.log("binance", "Connecting…")
        while not self._stopped:
            try:
                async with websockets.connect(
                    url,
                    ping_interval=20, ping_timeout=20,
                    open_timeout=10,
                ) as ws:
                    self._set_spot_connected(True)
                    retry_delay = 3
                    self.log("binance", "Connected")
                    while not self._stopped:
                        try:
                            raw = await asyncio.wait_for(ws.recv(), timeout=30)
                        except asyncio.TimeoutError:
                            raise RuntimeError("no message for 30s")
                        msg = json.loads(raw)
                        if msg.get("e") != "trade":
                            continue
                        price = float(msg["p"])
                        self._on_spot_tick(price)
            except Exception as e:
                self._set_spot_connected(False)
                self.log("binance", f"Disconnected – {e} (retry in {retry_delay}s)", level="warn")
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2, 60)

    def _set_spot_connected(self, ok: bool) -> None:
        if self.state.spot_connected != ok:
            self.state.spot_connected = ok
            self.broadcast({
                "type": "connection",
                "ts":   time.time(),
                "data": {
                    "spot": self.state.spot_connected,
                    "poly": self.state.poly_connected,
                    "clob": self.state.clob_authenticated,
                },
            })

    def _on_spot_tick(self, price: float) -> None:
        prev = self.state.btc_price or price
        self.state.btc_prev  = prev
        self.state.btc_price = price

        now = time.time()
        sh = self.state.spot_history
        sh.append((now, price))
        cutoff = now - 310
        while sh and sh[0][0] < cutoff:
            sh.popleft()

        # Cold-start / late-rotation fallback: if we haven't captured the
        # window-open target yet but the boundary is now in our history,
        # lock it in. Steady state captures it in _on_market_rotation.
        if (self.state.target_price == 0.0
                and self.state.target_ts > 0
                and now >= self.state.target_ts):
            self._capture_target_from_history()

        # ── Strategy v4 state maintenance ───────────────────────────────────────
        self.state.last_10_prices.append(price)
        if self.state.market is not None and self.state.target_price > 0:
            tp = self.state.target_price
            if price >= tp + STRAT_CFG.target_gap_b:
                if self.state.btc_above_band_since == 0.0:
                    self.state.btc_above_band_since = now
            else:
                self.state.btc_above_band_since = 0.0
            if price <= tp - STRAT_CFG.target_gap_b:
                if self.state.btc_below_band_since == 0.0:
                    self.state.btc_below_band_since = now
            else:
                self.state.btc_below_band_since = 0.0
        self._tick_event.set()

        self.broadcast({
            "type": "btc_tick",
            "ts":   now,
            "data": {"price": price, "prev": prev},
        })

    def _capture_target_from_history(self) -> None:
        """Set target_price to the Binance tick closest to target_ts.

        Mirrors Polymarket's method (snapshot the resolution feed at the
        5-minute boundary), but applied to our chosen live feed so the
        target and current price are on the same scale. Polymarket itself
        resolves on Chainlink BTC/USD — see the market description — so
        this number is a Binance-scale proxy, not the official resolution
        price.
        """
        target_ts = self.state.target_ts
        if not target_ts or not self.state.spot_history:
            return
        best_p: Optional[float] = None
        best_delta = float("inf")
        for ts, p in self.state.spot_history:
            delta = abs(ts - target_ts)
            if delta < best_delta:
                best_delta = delta
                best_p = p
        if best_p is None:
            return
        self.state.target_price = best_p
        self.log(
            "market",
            f"Target {_fmt_usd(best_p)} (Binance @ window open, "
            f"delta {best_delta:.1f}s)",
        )
        self.broadcast({
            "type": "target",
            "ts":   time.time(),
            "data": {"price": best_p},
        })

    def _apply_paper_action(self, a: Action) -> None:
        """Dispatch a strategy action to the latency-simulated fill task.

        Per-side dedupe: only one Action (buy or sell) is in flight per side
        at a time; new dispatches on a side already in flight are silently
        dropped. Realistic — a real venue would queue the second order but
        the strategy logic would never legitimately fire a second one anyway
        (the position-pending state covers both ends).

        For buys, also short-circuits on insufficient paper balance.

        Logs the SIGNAL at this point (after dedupe + balance check, before
        the 200ms latency wait) so the dashboard can pop a toast and the
        operator can see signals separately from fills.
        """
        side = "up" if isinstance(a, (BuyUp, SellUp)) else "down"
        if side in self._in_flight:
            return
        if isinstance(a, (BuyUp, BuyDown)):
            if self.state.paper_balance < STRAT_SIZE_USD:
                self.log(
                    "strategy",
                    f"Paper {type(a).__name__} skipped: balance "
                    f"${self.state.paper_balance:.2f} < entry ${STRAT_SIZE_USD:.2f} "
                    f"[{a.trigger}]",
                    level="warn",
                )
                return
        self._log_signal(a)
        self._in_flight[side] = a
        asyncio.create_task(
            self._finalize_paper_fill(a, side),
            name=f"paper-fill-{side}-{type(a).__name__}",
        )

    def _log_signal(self, a: Action) -> None:
        """Emit a 'Signal: …' log entry when a strategy action is dispatched.

        Fires once per dispatched action (the dedupe in _apply_paper_action
        ensures we don't spam during the 200ms latency window). The actual
        fill log arrives ~200ms later from _do_paper_fill, so the timestamp
        gap between Signal and Paper-BUY/SELL lines shows the latency cost.
        """
        if isinstance(a, BuyUp):
            self.log("strategy", f"Signal: BUY UP [{a.trigger}]")
        elif isinstance(a, BuyDown):
            self.log("strategy", f"Signal: BUY DOWN [{a.trigger}]")
        elif isinstance(a, SellUp):
            self.log("strategy", f"Signal: SELL UP [{a.reason}]")
        elif isinstance(a, SellDown):
            self.log("strategy", f"Signal: SELL DOWN [{a.reason}]")

    async def _finalize_paper_fill(self, a: "Action", side: str) -> None:
        """Sleep STRAT_LATENCY_MS, then attempt the fill against the CURRENT book."""
        try:
            await asyncio.sleep(STRAT_LATENCY_MS / 1000.0)
            if self._stopped:
                return
            self._do_paper_fill(a)
        finally:
            self._in_flight.pop(side, None)

    def _do_paper_fill(self, a: Action) -> None:
        """Synchronous fill against current book state. Updates paper_balance,
        paper_realized_pnl, paper_up/paper_down. Broadcasts a strategy event
        on every successful fill. Pure local function — no I/O beyond logging.
        """
        now = time.time()

        if isinstance(a, BuyUp):
            if not self.state.up_asks:
                self.log("strategy",
                         f"Paper BUY UP rejected: no UP asks "
                         f"({STRAT_LATENCY_MS:.0f}ms after signal) [{a.trigger}]",
                         level="warn")
                return
            best_ask = min(self.state.up_asks.keys())
            size_shares = STRAT_SIZE_USD / best_ask
            self.state.paper_up = PaperPosition(
                side="up", entry_price=best_ask, size_shares=size_shares,
                entry_ts=now, trigger=a.trigger,
            )
            self.state.paper_balance -= STRAT_SIZE_USD
            self.log(
                "strategy",
                f"Paper BUY UP @ {best_ask:.4f} size {size_shares:.2f}sh "
                f"(${STRAT_SIZE_USD:.2f}) [{a.trigger}] bal ${self.state.paper_balance:.2f}",
            )
            self._broadcast_strategy_state()
            return

        if isinstance(a, BuyDown):
            if not self.state.down_asks:
                self.log("strategy",
                         f"Paper BUY DOWN rejected: no DOWN asks "
                         f"({STRAT_LATENCY_MS:.0f}ms after signal) [{a.trigger}]",
                         level="warn")
                return
            best_ask = min(self.state.down_asks.keys())
            size_shares = STRAT_SIZE_USD / best_ask
            self.state.paper_down = PaperPosition(
                side="down", entry_price=best_ask, size_shares=size_shares,
                entry_ts=now, trigger=a.trigger,
            )
            self.state.paper_balance -= STRAT_SIZE_USD
            self.log(
                "strategy",
                f"Paper BUY DOWN @ {best_ask:.4f} size {size_shares:.2f}sh "
                f"(${STRAT_SIZE_USD:.2f}) [{a.trigger}] bal ${self.state.paper_balance:.2f}",
            )
            self._broadcast_strategy_state()
            return

        if isinstance(a, SellUp):
            pos = self.state.paper_up
            if pos is None or not self.state.up_bids:
                if pos is not None:
                    self.log("strategy",
                             f"Paper SELL UP rejected: no UP bids "
                             f"({STRAT_LATENCY_MS:.0f}ms after signal) [{a.reason}]",
                             level="warn")
                return
            best_bid = max(self.state.up_bids.keys())
            proceeds = best_bid * pos.size_shares
            pnl = proceeds - STRAT_SIZE_USD
            self.state.paper_balance += proceeds
            self.state.paper_realized_pnl += pnl
            self.state.paper_up = None
            sign = "+" if pnl >= 0 else ""
            cum = self.state.paper_realized_pnl
            cum_sign = "+" if cum >= 0 else ""
            self.log(
                "strategy",
                f"Paper SELL UP @ {best_bid:.4f} size {pos.size_shares:.2f}sh "
                f"[{a.reason}] PnL {sign}${pnl:.2f} cum {cum_sign}${cum:.2f} "
                f"bal ${self.state.paper_balance:.2f}",
            )
            self._broadcast_strategy_state()
            return

        if isinstance(a, SellDown):
            pos = self.state.paper_down
            if pos is None or not self.state.down_bids:
                if pos is not None:
                    self.log("strategy",
                             f"Paper SELL DOWN rejected: no DOWN bids "
                             f"({STRAT_LATENCY_MS:.0f}ms after signal) [{a.reason}]",
                             level="warn")
                return
            best_bid = max(self.state.down_bids.keys())
            proceeds = best_bid * pos.size_shares
            pnl = proceeds - STRAT_SIZE_USD
            self.state.paper_balance += proceeds
            self.state.paper_realized_pnl += pnl
            self.state.paper_down = None
            sign = "+" if pnl >= 0 else ""
            cum = self.state.paper_realized_pnl
            cum_sign = "+" if cum >= 0 else ""
            self.log(
                "strategy",
                f"Paper SELL DOWN @ {best_bid:.4f} size {pos.size_shares:.2f}sh "
                f"[{a.reason}] PnL {sign}${pnl:.2f} cum {cum_sign}${cum:.2f} "
                f"bal ${self.state.paper_balance:.2f}",
            )
            self._broadcast_strategy_state()
            return

    def _broadcast_strategy_state(self) -> None:
        """Emit a `strategy` event with the current paper-mode state."""
        self.broadcast({
            "type": "strategy",
            "ts":   time.time(),
            "data": {
                "enabled":       STRAT_ENABLED,
                "size_usd":      STRAT_SIZE_USD,
                "latency_ms":    STRAT_LATENCY_MS,
                "balance":       self.state.paper_balance,
                "realized_pnl":  self.state.paper_realized_pnl,
                "has_paper_up":   self.state.paper_up   is not None,
                "has_paper_down": self.state.paper_down is not None,
            },
        })

    async def _worker_strategy(self) -> None:
        """Evaluate the strategy module on every Binance tick, dispatch actions."""
        if not STRAT_ENABLED:
            self.log("strategy", "STRAT_ENABLED=0 — strategy disabled")
            self._broadcast_strategy_state()  # tell the FE we're disabled
            return
        self.log(
            "strategy",
            f"Paper mode, balance ${self.state.paper_balance:.2f}, "
            f"size ${STRAT_SIZE_USD:.2f}, latency {STRAT_LATENCY_MS:.0f}ms, "
            f"avg_gap=${STRAT_CFG.avg_gap:.1f} "
            f"target_gap_a=${STRAT_CFG.target_gap_a:.1f} "
            f"target_gap_b=${STRAT_CFG.target_gap_b:.1f} "
            f"sustain={STRAT_CFG.b_sustain_seconds:.0f}s "
            f"tp={STRAT_CFG.take_profit:.2f} "
            f"max_entry={STRAT_CFG.max_entry_price:.2f} "
            f"min_t={STRAT_CFG.min_time_to_close:.0f}s "
            f"dead_zone=${STRAT_CFG.dead_zone:.1f} "
            f"flush={STRAT_CFG.flush_window_s:.0f}s",
        )
        self._broadcast_strategy_state()  # initial state for the FE
        while not self._stopped:
            await self._tick_event.wait()
            self._tick_event.clear()
            if self._stopped:
                return
            if self.state.market is None:
                continue
            actions = compute_actions(self.state, STRAT_CFG, time.time())
            for a in actions:
                self._apply_paper_action(a)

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
        # Strategy v4: any paper position still held at rotation time gets
        # flushed at the current best bid as the held-to-resolution simulation.
        # Use _do_paper_fill (sync, no latency) — by rotation time the market
        # has already resolved, so simulating fill latency on the cleanup is
        # the wrong model.
        if self.state.paper_up is not None:
            self._do_paper_fill(SellUp(reason="resolution"))
        if self.state.paper_down is not None:
            self._do_paper_fill(SellDown(reason="resolution"))

        async with self._lock:
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # spot_history is intentionally NOT cleared so the chart line
            # carries continuously across the 5-minute market boundary,
            # and so we can look up the Binance tick at window open below.
        # Also reset the Strategy B band timers for the new window.
        self.state.btc_above_band_since = 0.0
        self.state.btc_below_band_since = 0.0
        # Capture target_price as the Binance tick closest to window open.
        # If spot_history doesn't yet reach that far (cold start), the next
        # _on_spot_tick at-or-past target_ts will lock it in.
        self._capture_target_from_history()
        # Pre-warm the SDK's per-token caches so the open-orders refresh
        # for the new window doesn't pay the lazy `__ensure_market_info_cached`
        # HTTP GET. Fire-and-forget.
        if self._clob is not None:
            asyncio.create_task(
                asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
                name="prewarm-market-info",
            )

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
                    "spot": self.state.spot_connected,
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

        Every 2 s ("fast tier"): USDC balance.

        Every 10 s ("slow tier", every 5th iteration): the Data API positions
        list and open orders.
        """
        FAST_INTERVAL_SEC = 2
        SLOW_EVERY_N = 5
        counter = 0
        while not self._stopped:
            await asyncio.sleep(FAST_INTERVAL_SEC)
            counter += 1
            run_slow = (counter % SLOW_EVERY_N == 0)

            if self._clob:
                await asyncio.to_thread(self._refresh_balance)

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
        except Exception as e:
            msg = str(e)
            if "status_code=None" in msg:
                return
            self.log("clob", f"Orders refresh error: {e}", level="warn")

    def _refresh_balance(self) -> None:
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

    # ── Worker: CLOB reachability ping ───────────────────────────────────────
    async def _worker_preflight(self) -> None:
        """Once CLOB is authenticated, ping it once to confirm reachability."""
        for _ in range(60):
            if self._clob:
                break
            await asyncio.sleep(1)
        if not self._clob:
            self.log("preflight", "CLOB never authenticated — skipping", level="warn")
            return
        try:
            await asyncio.to_thread(self._clob.get_ok)
            srv_time = await asyncio.to_thread(self._clob.get_server_time)
            self.log("preflight", f"CLOB reachable ✓ (server_time={srv_time})")
        except Exception as e:
            self.log("preflight", f"CLOB unreachable: {e}", level="error")

    # ── Worker: CLOB client auth ─────────────────────────────────────────────
    async def _worker_clob_init(self) -> None:
        if not CLOB_OK:
            self.log("clob", "py-clob-client missing → read-only", level="warn")
            return
        if not PRIVATE_KEY:
            self.log("clob", "No PRIVATE_KEY in .env → read-only", level="warn")
            return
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
        kwargs["retry_on_error"] = True
        client = ClobClient(CLOB_HOST, **kwargs)
        client.set_api_creds(client.create_or_derive_api_key())
        try:
            client.get_version()
        except Exception:
            pass

        self._clob = client
        self.state.clob_authenticated = True
        self.log("clob", "Authenticated ✓")
        self.broadcast({
            "type": "connection",
            "ts":   time.time(),
            "data": {
                "spot": self.state.spot_connected,
                "poly": self.state.poly_connected,
                "clob": self.state.clob_authenticated,
            },
        })

    # ── Lifecycle ─────────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Launch all worker tasks. Returns immediately; workers run in background."""
        self._started_at = time.time()
        self._tasks.append(asyncio.create_task(self._worker_binance(),          name="binance"))
        self._tasks.append(asyncio.create_task(self._worker_market_loop(),       name="market-loop"))
        self._tasks.append(asyncio.create_task(self._worker_chainlink_live(),    name="chainlink"))
        self._tasks.append(asyncio.create_task(self._worker_poly_ws(),          name="poly-ws"))
        self._tasks.append(asyncio.create_task(self._worker_clob_init(),        name="clob-init"))
        self._tasks.append(asyncio.create_task(self._worker_positions_loop(),   name="positions-loop"))
        self._tasks.append(asyncio.create_task(self._worker_preflight(),        name="preflight"))
        self._tasks.append(asyncio.create_task(self._worker_strategy(),         name="strategy"))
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
        if self._ob_flusher_task and not self._ob_flusher_task.done():
            self._ob_flusher_task.cancel()
            try:
                await self._ob_flusher_task
            except (asyncio.CancelledError, Exception):
                pass
            self._ob_flusher_task = None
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

        flush=True forces immediate stdout flush so that `python server.py > f.log`
        produces realtime output (default buffering can hold for kilobytes).
        """
        ts = time.time()
        entry = {"ts": ts, "source": source, "level": level, "msg": msg}
        self._log_buffer.append(entry)
        print(
            f"[{datetime.fromtimestamp(ts).strftime('%H:%M:%S')}] "
            f"{source:>9}  {msg}",
            flush=True,
        )
        self.broadcast({"type": "log", "ts": ts, "data": entry})

    def recent_logs(self) -> list[dict]:
        return list(self._log_buffer)

    # ── Pub/sub ───────────────────────────────────────────────────────────────
    def broadcast(self, event: dict) -> None:
        """Fan out an event to every subscriber. Drops oldest on a full queue."""
        for q in self._subscribers:
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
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
        state = asdict(self.state)
        # asdict only walks fields, so it drops Position.pnl / pnl_pct (@property).
        state["positions"] = [self._position_to_dict(p) for p in self.state.positions]
        # spot_history is a deque internally for O(1) trim; coerce to list so
        # JSON serialization works.
        state["spot_history"] = list(self.state.spot_history)
        # Strategy v4: strip all paper state from `state` and re-emit it in a
        # dedicated `strategy` sub-dict next to it. The standalone `strategy`
        # WS event broadcast by _broadcast_strategy_state can race with WS
        # connect (worker fires it at startup, FE may not have subscribed yet),
        # so the snapshot is the only reliable "initial paper state" channel
        # for new clients.
        for k in (
            "last_10_prices",
            "paper_up",
            "paper_down",
            "btc_above_band_since",
            "btc_below_band_since",
            "paper_balance",
            "paper_realized_pnl",
        ):
            state.pop(k, None)
        return {
            "type": "snapshot",
            "ts":   time.time(),
            "data": {
                "state": state,
                "logs":  list(self._log_buffer),
                "strategy": {
                    "enabled":        STRAT_ENABLED,
                    "size_usd":       STRAT_SIZE_USD,
                    "latency_ms":     STRAT_LATENCY_MS,
                    "balance":        self.state.paper_balance,
                    "realized_pnl":   self.state.paper_realized_pnl,
                    "has_paper_up":   self.state.paper_up   is not None,
                    "has_paper_down": self.state.paper_down is not None,
                },
            },
        }
