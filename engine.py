"""BotEngine — headless trading core."""
from __future__ import annotations

import asyncio
import json
import re
import socket
import time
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
    POLYGON_RPCS,
    PRIVATE_KEY,
    PYTH_BTC_ID,
    SIG_TYPE,
    WALLET_ADDR,
)
from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd
from strategy import StrategyMixin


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
    # ── Strategy v2 telemetry ────────────────────────────────────────────
    realized_pnl_today: float = 0.0
    daily_killed:       bool  = False
    sigma_per_sec:      float = 0.0
    last_fair_up:       float = 0.0
    last_fair_dn:       float = 0.0
    # Maps "UP"/"DOWN" → time.time() of the most recent SL exit on that
    # side. Used by _post_sl_cooldown_ok; written by _place_sell on SL.
    last_sl_ts:     dict[str, float] = field(default_factory=dict)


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


# ── Log helpers ───────────────────────────────────────────────────────────────
_MARKUP_RE = re.compile(r"\[/?[\w\s]+\]")
_KNOWN_SOURCES = {
    "pyth", "poly", "auto", "clob", "market", "chainlink",
    "preflight", "approve", "engine",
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
class BotEngine(StrategyMixin):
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

        # ── Strategy v2 risk state ──────────────────────────────────────
        from config import (
            STRAT_DAILY_KILL_USD,
            STRAT_CONSEC_LOSS_LIMIT,
            STRAT_BREAKER_PAUSE_SEC,
        )
        from strategy_risk import DailyPnL, CircuitBreaker
        self._daily_pnl = DailyPnL(kill_threshold=STRAT_DAILY_KILL_USD)
        self._breaker   = CircuitBreaker(
            loss_limit=STRAT_CONSEC_LOSS_LIMIT,
            pause_secs=STRAT_BREAKER_PAUSE_SEC,
        )

    # ── Strategy v2 helper methods ──────────────────────────────────────
    def _preflight_ok(self) -> bool:
        from config import STRAT_AUTO_SIZE_BASE, STRAT_PAPER_MODE
        if self._clob is None:                  return False
        if self.state.market is None:           return False
        if self.state.target_price <= 0:        return False
        # Paper mode: skip the real-balance gate so the strategy can run
        # end-to-end against synthetic fills without funded USDC.
        if not STRAT_PAPER_MODE and self.state.balance < STRAT_AUTO_SIZE_BASE:
            return False
        return True

    def _top_ask_with_depth(self, side: str) -> tuple[float, float]:
        book = self.state.up_asks if side == "UP" else self.state.down_asks
        if not book:
            return (0.0, 0.0)
        price = min(book.keys())
        size  = book[price]
        return (price, price * size)

    def _top_bid(self, side: str) -> float:
        book = self.state.up_bids if side == "UP" else self.state.down_bids
        return max(book.keys()) if book else 0.0

    def _intra_side_spread_ok(self, side: str, max_spread: float) -> bool:
        """True iff (top_ask − top_bid) on `side` is ≤ `max_spread`.

        Returns False when either side of the book is empty (defensive — we
        can't compute the spread, so treat as untradeable). 1e-9 tolerance
        absorbs IEEE-754 float drift on cent-precision prices.
        """
        ask, _ = self._top_ask_with_depth(side)
        bid    = self._top_bid(side)
        if ask <= 0.0 or bid <= 0.0:
            return False
        return (ask - bid) <= max_spread + 1e-9

    def _post_sl_cooldown_ok(self, side: str, cooldown_sec: float) -> bool:
        """True iff the most recent SL on `side` is older than `cooldown_sec`.

        Returns True when no SL on this side has ever fired. cooldown_sec=0
        disables the gate entirely.
        """
        if cooldown_sec <= 0.0:
            return True
        last = self.state.auto.last_sl_ts.get(side, 0.0)
        return (time.time() - last) >= cooldown_sec

    def _iter_holdings_with_bids(self):
        if self.state.auto.holding_up is not None:
            yield (self.state.auto.holding_up, self._top_bid("UP"))
        if self.state.auto.holding_down is not None:
            yield (self.state.auto.holding_down, self._top_bid("DOWN"))

    def _book_sane(self) -> bool:
        from config import STRAT_BOOK_PAR_MIN, STRAT_BOOK_PAR_MAX
        up_ask, _ = self._top_ask_with_depth("UP")
        dn_ask, _ = self._top_ask_with_depth("DOWN")
        if up_ask <= 0.0 or dn_ask <= 0.0:
            return False
        par = up_ask + dn_ask
        if par < STRAT_BOOK_PAR_MIN or par > STRAT_BOOK_PAR_MAX:
            return False
        # Need >= 30s of spot history for vol estimator.
        if len(self.state.spot_history) < 2:
            return False
        first_ts = self.state.spot_history[0][0]
        last_ts  = self.state.spot_history[-1][0]
        if (last_ts - first_ts) < 30.0:
            return False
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
        self.state.spot_history.append((now, price))
        cutoff = now - 310
        self.state.spot_history = [(t, p) for t, p in self.state.spot_history if t >= cutoff]

        # btc_tick — high frequency
        self.broadcast({
            "type": "btc_tick",
            "ts":   now,
            "data": {"price": price, "prev": prev},
        })

        # 2-second momentum (legacy; passed through but unused by Strategy v2).
        _p2s = next(
            (p for t, p in reversed(self.state.spot_history)
             if now - t >= 2.0),
            None,
        )
        change_2s = (price - _p2s) if _p2s is not None else 0.0

        self._on_price_tick(price, change_2s)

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
            # When a position is held to resolution (deep-ITM hold), the
            # window rotates and Polymarket settles the binary at $1 (win)
            # or $0 (loss). We approximate the resolution using the last
            # Pyth tick vs the window's openPrice (target_price). If
            # target_price was never populated for this window we cannot
            # settle reliably and skip the credit (defensive guard).
            btc_price    = self.state.btc_price
            target_price = self.state.target_price
            holdings = []
            if self.state.auto.holding_up is not None:
                holdings.append(self.state.auto.holding_up)
            if self.state.auto.holding_down is not None:
                holdings.append(self.state.auto.holding_down)
            for holding in holdings:
                if target_price <= 0.0:
                    self.log(
                        "auto",
                        f"⏰ {holding.direction} resolved but target_price=0 "
                        f"— skipping P&L credit (entry={holding.entry_price:.3f}, "
                        f"shares={holding.shares:.2f})",
                        level="warn",
                    )
                    continue
                # Polymarket resolves UP=YES on BTC_END >= BTC_START (ties go to UP).
                if holding.direction == "UP":
                    settle_value_per_share = 1.0 if btc_price >= target_price else 0.0
                else:  # DOWN
                    settle_value_per_share = 1.0 if btc_price < target_price else 0.0
                pnl_usd = (settle_value_per_share - holding.entry_price) * holding.shares
                self._daily_pnl.add(pnl_usd)
                self._breaker.on_close(pnl_usd)
                self.state.auto.realized_pnl_today = self._daily_pnl.realized
                self.state.auto.daily_killed       = self._daily_pnl.killed()
                outcome = "WIN" if settle_value_per_share > 0.0 else "LOSS"
                self.log(
                    "auto",
                    f"⏰ {holding.direction} resolved {outcome} "
                    f"entry={holding.entry_price:.3f} pnl={pnl_usd:+.2f}",
                )
                self.log_trade(
                    f"⏰ {holding.direction} resolved {outcome}  "
                    f"entry={holding.entry_price:.3f}  "
                    f"settle={settle_value_per_share:.0f}  "
                    f"pnl={pnl_usd:+.2f}"
                )
                self._emit_trade(
                    action="sell",
                    direction=holding.direction,
                    reason="Resolution",
                    price=settle_value_per_share,
                    size=holding.shares,
                    status="confirmed",
                )

            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # Reset auto-trade position state on rotation
            self.state.auto.holding_up   = None
            self.state.auto.holding_down = None
            self.state.auto.buy_count    = 0
            # spot_history is intentionally NOT cleared so the chart line
            # carries continuously across the 5-minute market boundary.
            # The 310-second retention in _worker_pyth keeps it bounded.
        self.broadcast({
            "type": "auto_state",
            "ts":   time.time(),
            "data": _auto_state_dict(self.state.auto),
        })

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
        while not self._stopped:
            await asyncio.sleep(10)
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
                await asyncio.to_thread(self._refresh_balance)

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
            raw = self._clob.get_orders(OpenOrderParams()) or []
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
            self.log("clob", f"Orders refresh error: {e}", level="warn")

    def _refresh_balance(self) -> None:
        _USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174"
        try:
            addr = WALLET_ADDR
            if not addr and self._clob:
                addr = self._clob.get_address()
            if not addr:
                return
            addr_padded = addr.lower().replace("0x", "").zfill(64)
            payload = {
                "jsonrpc": "2.0", "method": "eth_call", "id": 1,
                "params": [{"to": _USDC, "data": f"0x70a08231{addr_padded}"}, "latest"],
            }
            result = None
            with httpx.Client(timeout=8) as c:
                for rpc in POLYGON_RPCS:
                    try:
                        r = c.post(rpc, json=payload)
                        result = r.json().get("result")
                        if result:
                            break
                    except Exception:
                        continue
            if not result:
                return
            bal = int(result, 16) / 1_000_000
            self.state.balance = bal
            self.broadcast({
                "type": "balance",
                "ts":   time.time(),
                "data": {
                    "balance":       bal,
                    "portfolio_val": self.state.portfolio_val,
                },
            })
        except Exception as e:
            self.log("clob", f"Balance fetch error: {e}", level="warn")

    # ── Worker: bullpen preflight + approve --check ──────────────────────────
    async def _worker_preflight(self) -> None:
        for _ in range(30):
            if self._clob:
                break
            await asyncio.sleep(1)
        self.log("preflight", "Running bullpen checks…")
        try:
            proc = await asyncio.create_subprocess_exec(
                "bullpen", "polymarket", "preflight",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=20)
            text = out.decode(errors="replace").strip()
            for line in text.splitlines():
                self.log("preflight", line)
            if proc.returncode != 0:
                self.log("preflight", "⚠ Checks failed — review above before trading", level="error")
            else:
                self.log("preflight", "All checks passed ✓")
        except FileNotFoundError:
            self.log("preflight", "bullpen CLI not installed — skipping", level="warn")
            return
        except asyncio.TimeoutError:
            self.log("preflight", "Timed out", level="error")
            return
        except Exception as e:
            self.log("preflight", f"error: {e}", level="error")
            return

        try:
            proc = await asyncio.create_subprocess_exec(
                "bullpen", "polymarket", "approve", "--check",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT,
            )
            out, _ = await asyncio.wait_for(proc.communicate(), timeout=10)
            text = out.decode(errors="replace").strip()
            tl = text.lower()
            approved = "approved" in tl and "not approved" not in tl and "not set" not in tl
            if approved:
                self.log("approve", "ERC-1155 sell approval verified ✓")
            else:
                self.log("approve",
                         "⚠ ERC-1155 sell approval missing — run: bullpen polymarket approve --yes",
                         level="warn")
                for line in text.splitlines():
                    self.log("approve", f"  {line}", level="warn")
        except asyncio.TimeoutError:
            self.log("approve", "Check timed out", level="error")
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
        try:
            await asyncio.to_thread(self._clob_init_sync)
        except Exception as e:
            self.log("clob", f"Auth failed – {e}", level="error")

    def _clob_init_sync(self) -> None:
        kwargs: dict = {"key": PRIVATE_KEY, "chain_id": CHAIN_ID}
        if SIG_TYPE:
            kwargs["signature_type"] = SIG_TYPE
        if FUNDER_ADDR and SIG_TYPE:
            kwargs["funder"] = FUNDER_ADDR
        client = ClobClient(CLOB_HOST, **kwargs)
        client.set_api_creds(client.create_or_derive_api_creds())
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

    # ── Worker: auto-trade balance guard (1s tick) ───────────────────────────
    async def _worker_auto_tick(self) -> None:
        from config import STRAT_PAPER_MODE
        while not self._stopped:
            await asyncio.sleep(1)
            if not self.state.auto.enabled:
                continue
            if not CLOB_OK:
                self._auto_stop("py-clob-client not installed")
                continue
            if not self._clob:
                self.log("auto", "CLOB not ready – check .env", level="warn")
                continue
            # Paper mode: no real USDC required.
            if STRAT_PAPER_MODE:
                continue
            if self.state.balance >= 0 and self.state.balance < 1.0:
                self._auto_stop(f"Insufficient balance: ${self.state.balance:.2f}")

    # ── Lifecycle ─────────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Launch all worker tasks. Returns immediately; workers run in background."""
        self._started_at = time.time()
        self._tasks.append(asyncio.create_task(self._worker_pyth(),              name="pyth"))
        self._tasks.append(asyncio.create_task(self._worker_market_loop(),       name="market-loop"))
        self._tasks.append(asyncio.create_task(self._worker_poly_price_to_beat(), name="price-to-beat"))
        self._tasks.append(asyncio.create_task(self._worker_chainlink_live(),    name="chainlink"))
        self._tasks.append(asyncio.create_task(self._worker_poly_ws(),          name="poly-ws"))
        self._tasks.append(asyncio.create_task(self._worker_clob_init(),        name="clob-init"))
        self._tasks.append(asyncio.create_task(self._worker_positions_loop(),   name="positions-loop"))
        self._tasks.append(asyncio.create_task(self._worker_preflight(),        name="preflight"))
        self._tasks.append(asyncio.create_task(self._worker_auto_tick(),        name="auto-tick"))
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
        # Strategy v2 paper-mode constants. The frontend computes
        # paper_balance = paper_balance_init + auto.realized_pnl_today on the fly.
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


def _auto_state_dict(a: AutoState) -> dict:
    from dataclasses import asdict
    return asdict(a)
