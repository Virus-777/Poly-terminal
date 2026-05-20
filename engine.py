"""BotEngine — headless monitor core."""
from __future__ import annotations

import asyncio
import json
import logging
import re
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
from pathlib import Path
from typing import Optional

import httpx
import websockets

from api import fetch_market, fetch_positions
from config import (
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
    WALLET_ADDR,
)
from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd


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


# ── Log helpers ───────────────────────────────────────────────────────────────
_MARKUP_RE = re.compile(r"\[/?[\w\s]+\]")
_KNOWN_SOURCES = {
    "pyth", "poly", "clob", "market", "chainlink",
    "preflight", "approve", "engine",
}


def _strip_markup(s: str) -> str:
    """Remove Rich markup tags like [cyan]…[/cyan]."""
    return _MARKUP_RE.sub("", s)


def _infer_level_and_source(raw_msg: str) -> tuple[Optional[str], str]:
    """Look at the original Rich-markup string and infer (source, level)."""
    src: Optional[str] = None
    for m in re.finditer(r"\[([^\[\]/]+)\]([^\[\]]+)\[/[^\[\]]+\]", raw_msg):
        candidate = m.group(2).strip().lower()
        if candidate in _KNOWN_SOURCES:
            src = candidate
            break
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
        self._clob = None  # Optional[ClobClient]

    # ── Worker: Pyth Hermes SSE ──────────────────────────────────────────────
    async def _worker_pyth(self) -> None:
        url = f"https://hermes.pyth.network/v2/updates/price/stream?ids[]={PYTH_BTC_ID}"
        self.log("pyth", "Connecting (SSE)…")
        while not self._stopped:
            try:
                async with httpx.AsyncClient(timeout=None) as c:
                    async with c.stream(
                        "GET", url,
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
                            raise RuntimeError("no message for 30s")
                        msg = json.loads(raw)
                        if msg.get("type") != "streamUpdated":
                            continue
                        feeds = (msg.get("parsed") or {}).get("priceFeeds") or []
                        if not feeds:
                            continue
                        f = feeds[0]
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
        while sh and sh[0][0] < cutoff:
            sh.popleft()

        self.broadcast({
            "type": "btc_tick",
            "ts":   now,
            "data": {"price": price, "prev": prev},
        })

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
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # spot_history is intentionally NOT cleared so the chart line
            # carries continuously across the 5-minute market boundary.
        # Pre-warm the SDK's per-token caches so the open-orders refresh
        # for the new window doesn't pay the lazy `__ensure_market_info_cached`
        # HTTP GET. Fire-and-forget.
        if self._clob is not None:
            asyncio.create_task(
                asyncio.to_thread(self._clob.get_clob_market_info, market.condition_id),
                name="prewarm-market-info",
            )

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

    # ── Worker: SDK-driven preflight (server health + allowances) ────────────
    async def _worker_preflight(self) -> None:
        """Verify CLOB reachability and on-chain allowances using py-clob-client.

        For monitor-only operation the allowance checks are informational —
        nothing in this build places orders. They remain so an operator can
        confirm the wallet is set up correctly before later adding trading
        back in.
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

        try:
            await asyncio.to_thread(self._clob.get_ok)
            srv_time = await asyncio.to_thread(self._clob.get_server_time)
            self.log("preflight", f"CLOB reachable ✓ (server_time={srv_time})")
        except Exception as e:
            self.log("preflight", f"CLOB unreachable: {e}", level="error")
            return

        try:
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
                self.log("preflight",
                         f"USDC balance ${bal_usdc:.2f}  "
                         f"(allowance n/a for {sig_label} — relayer settlement)")
            else:
                self.log("preflight", f"USDC balance ${bal_usdc:.2f}  allowance ${allw_usdc:.2f}")
                if allw_raw <= 0:
                    self.log(
                        "preflight",
                        "⚠ USDC allowance is 0 even after cache refresh",
                        level="warn",
                    )
        except Exception as e:
            self.log("preflight", f"USDC allowance check error: {e}", level="warn")

        for _ in range(60):
            if self.state.market is not None:
                break
            await asyncio.sleep(1)
        m = self.state.market
        if m is None:
            self.log("approve", "No market arrived in 60s — skipping ERC-1155 check", level="warn")
            return
        try:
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
                self.log("approve",
                         f"ERC-1155 allowance n/a for {sig_label} (relayer settlement); "
                         f"raw allowance={allw_raw}")
            elif allw_raw > 0:
                self.log("approve", "ERC-1155 sell approval verified ✓")
            else:
                self.log(
                    "approve",
                    "⚠ ERC-1155 sell approval missing",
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
                "pyth": self.state.pyth_connected,
                "poly": self.state.poly_connected,
                "clob": self.state.clob_authenticated,
            },
        })

    # ── Lifecycle ─────────────────────────────────────────────────────────────
    async def start(self) -> None:
        """Launch all worker tasks. Returns immediately; workers run in background."""
        self._started_at = time.time()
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
        """Append a structured log entry, broadcast it, and print to stdout."""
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
        """Backwards-compat for call sites that still pass Rich markup."""
        src, lvl = _infer_level_and_source(raw_msg)
        self.log(src or "engine", raw_msg, lvl)

    def recent_logs(self) -> list[dict]:
        return list(self._log_buffer)

    # ── Daily trade log ──────────────────────────────────────────────────────
    def log_trade(self, msg: str) -> None:
        """Append a plain-text line to logs/YYYY-MM-DD.log."""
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
        return {
            "type": "snapshot",
            "ts":   time.time(),
            "data": {
                "state": state,
                "logs":  list(self._log_buffer),
            },
        }
