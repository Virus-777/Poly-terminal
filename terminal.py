#!/usr/bin/env python3
"""
BTC 5-Minute Polymarket Trading Terminal
─────────────────────────────────────────
Real-time Pyth price feed · Polymarket CLOB orderbook · Live P&L · Instant execution

Recommended terminal size: 130 × 50+

Setup:
  pip install textual py-clob-client websockets httpx python-dotenv
  cp .env.example .env   # fill in your credentials
  python terminal.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

from dotenv import load_dotenv

load_dotenv()

# ── Optional trading client ──────────────────────────────────────────────────────
try:
    from py_clob_client.client import ClobClient
    from py_clob_client.clob_types import (
        MarketOrderArgs, OpenOrderParams, OrderArgs, OrderType,
    )
    from py_clob_client.order_builder.constants import BUY as _BUY, SELL as _SELL
    CLOB_OK = True
except ImportError:
    CLOB_OK = False

import httpx
import websockets
from rich.text import Text
from textual import on, work
from textual.app import App, ComposeResult
from textual.containers import Horizontal, Vertical
from textual.reactive import reactive
from textual.widgets import Button, DataTable, Input, Label, RichLog, Select, Static

# ── Config ────────────────────────────────────────────────────────────────────────
PRIVATE_KEY  = os.getenv("PRIVATE_KEY", "")
WALLET_ADDR  = os.getenv("WALLET_ADDRESS", "")
FUNDER_ADDR  = os.getenv("FUNDER_ADDRESS", WALLET_ADDR)
SIG_TYPE     = int(os.getenv("SIG_TYPE", "0"))

CLOB_HOST    = "https://clob.polymarket.com"
GAMMA_HOST   = "https://gamma-api.polymarket.com"
DATA_HOST    = "https://data-api.polymarket.com"
POLY_WS_URL  = "wss://ws-subscriptions-clob.polymarket.com/ws/market"
PYTH_WS_URL  = "wss://hermes.pyth.network/ws"
PYTH_BTC_ID  = "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43"
CHAIN_ID     = 137


# ── Data models ───────────────────────────────────────────────────────────────────
@dataclass
class BtcMarket:
    slug:         str
    condition_id: str
    up_token:     str
    down_token:   str
    end_ts:       float
    up_price:     float = 0.5
    down_price:   float = 0.5


@dataclass
class Position:
    label:     str      # "Up" | "Down"
    size:      float
    avg_price: float
    cur_price: float

    @property
    def pnl(self)     -> float: return self.size * (self.cur_price - self.avg_price)
    @property
    def pnl_pct(self) -> float:
        return ((self.cur_price / self.avg_price) - 1) * 100 if self.avg_price else 0.0


@dataclass
class OpenOrder:
    order_id:     str
    label:        str
    side:         str
    price:        float
    original_size: float
    size_matched: float
    status:       str


# ── Helpers ───────────────────────────────────────────────────────────────────────
def _window_ts() -> int:
    return int(time.time() // 300) * 300


def _btc_slug(ts: Optional[int] = None) -> str:
    return f"btc-updown-5m-{ts or _window_ts()}"


def _fmt_usd(v: float) -> str:
    return f"${v:,.2f}"


def _fmt_ts_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%H:%M:%S")


def _depth_bar(size: float, max_size: float, width: int = 14) -> str:
    if max_size <= 0:
        return " " * width
    n = int(min(size / max_size, 1.0) * width)
    return "█" * n + "░" * (width - n)


def _countdown(end_ts: float) -> Tuple[str, str]:
    """Returns (bar_str, time_str)."""
    left = max(0.0, end_ts - time.time())
    m, s = divmod(int(left), 60)
    pct   = left / 300.0
    width = 18
    filled = int(pct * width)
    bar = "█" * filled + "░" * (width - filled)
    return bar, f"{m}:{s:02d}"


# ── Network helpers ───────────────────────────────────────────────────────────────
async def fetch_market(slug: str) -> Optional[BtcMarket]:
    try:
        async with httpx.AsyncClient(timeout=6) as c:
            r = await c.get(f"{GAMMA_HOST}/markets/slug/{slug}")
            if r.status_code != 200:
                return None
            m = r.json()
            # Gamma API returns these fields as JSON-encoded strings
            ids_raw    = m.get("clobTokenIds", "[]")
            prices_raw = m.get("outcomePrices", '["0.5","0.5"]')
            ids    = json.loads(ids_raw)    if isinstance(ids_raw,    str) else ids_raw
            prices = json.loads(prices_raw) if isinstance(prices_raw, str) else prices_raw
            if len(ids) < 2:
                return None
            end_ts = datetime.fromisoformat(
                m["endDate"].replace("Z", "+00:00")
            ).timestamp()
            return BtcMarket(
                slug         = slug,
                condition_id = m["conditionId"],
                up_token     = str(ids[0]),
                down_token   = str(ids[1]),
                end_ts       = end_ts,
                up_price     = float(prices[0]),
                down_price   = float(prices[1]),
            )
    except Exception:
        return None


async def fetch_positions(address: str) -> List[Position]:
    if not address:
        return []
    try:
        async with httpx.AsyncClient(timeout=6) as c:
            r = await c.get(f"{DATA_HOST}/positions", params={"user": address})
            if r.status_code != 200:
                return []
            positions: List[Position] = []
            for p in r.json():
                if "btc-updown-5m" not in p.get("slug", ""):
                    continue
                size = float(p.get("size", 0))
                if size <= 0:
                    continue
                avg = float(p.get("avgPrice", 0))
                cur_val = float(p.get("currentValue", 0))
                cur_price = cur_val / size if size else avg
                positions.append(Position(
                    label     = p.get("outcome", "?"),
                    size      = size,
                    avg_price = avg,
                    cur_price = cur_price,
                ))
            return positions
    except Exception:
        return []


# ── Widgets ───────────────────────────────────────────────────────────────────────
class PriceBar(Static):
    """Top bar: live BTC/USD price from Pyth."""
    btc_price  = reactive(0.0)
    btc_prev   = reactive(0.0)
    target_price = reactive(0.0)
    target_ts    = reactive(0)
    connected  = reactive(False)
    poly_conn  = reactive(False)

    def render(self) -> Text:
        t = Text(overflow="fold")
        t.append("  BTC/USD  ", style="bold #888888")
        if self.btc_price:
            t.append(_fmt_usd(self.btc_price), style="bold cyan")
            change = self.btc_price - self.btc_prev
            if change >= 0:
                t.append(f"  ▲ +{_fmt_usd(change)}", style="bold green")
            else:
                t.append(f"  ▼ {_fmt_usd(change)}", style="bold red")
        else:
            t.append("  ---", style="dim")

        if self.target_price:
            t.append("   ")
            t.append("Target ", style="bold #888888")
            t.append(_fmt_usd(self.target_price), style="bold yellow")

        t.append("  ")
        t.append("●", style="bold green" if self.connected else "bold red")
        t.append(" Pyth")
        t.append("  ")
        t.append("●", style="bold green" if self.poly_conn else "bold red")
        t.append(" Poly")
        t.append(f"   {datetime.now().strftime('%H:%M:%S')}", style="dim")
        return t


class MarketPanel(Static):
    """Left top: current market window details."""
    market: reactive[Optional[BtcMarket]] = reactive(None)
    _tick: reactive[int] = reactive(0)   # bumped every second to force re-render

    def render(self) -> Text:
        t = Text(overflow="fold")
        m = self.market
        if not m:
            t.append("  Fetching market…", style="dim")
            return t
        bar, cd = _countdown(m.end_ts)
        # Slug (shortened)
        slug_short = m.slug.replace("btc-updown-5m-", "")
        t.append("  btc-updown-5m-", style="dim")
        t.append(f"{slug_short}\n")
        t.append("  Ends ")
        t.append(f"{_fmt_ts_utc(m.end_ts)} UTC", style="yellow")
        t.append("\n\n")
        # Countdown
        remaining = max(0.0, m.end_ts - time.time())
        color = "green" if remaining > 60 else ("yellow" if remaining > 20 else "red")
        t.append("  ")
        t.append(bar, style=color)
        t.append("  ")
        t.append(cd, style=color)
        t.append("\n\n")
        # Prices
        up_bar   = _depth_bar(m.up_price, 1.0, 10)
        down_bar = _depth_bar(m.down_price, 1.0, 10)
        t.append("  UP  ", style="bold green")
        t.append(f"{m.up_price:.3f}", style="bold")
        t.append("  ")
        t.append(up_bar, style="green")
        t.append(f"  {m.up_price*100:.1f}%\n", style="green")
        t.append("  DOWN", style="bold red")
        t.append(" ")
        t.append(f"{m.down_price:.3f}", style="bold")
        t.append("  ")
        t.append(down_bar, style="red")
        t.append(f"  {m.down_price*100:.1f}%", style="red")
        return t


class OrderBookPanel(Static):
    """Right panel: live order book with depth bars."""
    bids: reactive[List[Tuple[float, float]]] = reactive(list)
    asks: reactive[List[Tuple[float, float]]] = reactive(list)

    ROWS = 8

    def render(self) -> Text:
        t = Text(overflow="fold")
        asks = sorted(self.asks, key=lambda x: x[0])[:self.ROWS]
        bids = sorted(self.bids, key=lambda x: x[0], reverse=True)[:self.ROWS]
        all_sizes = [s for _, s in asks + bids]
        max_sz = max(all_sizes, default=1.0) or 1.0

        # ASKS  (cheapest at bottom, closest to mid)
        t.append("  ASKS\n", style="bold red")
        for price, size in reversed(asks):
            bar = _depth_bar(size, max_sz, 14)
            t.append(f"  {price:.3f}", style="red")
            t.append(f"  {size:>8,.1f}  ")
            t.append(f"{bar}\n", style="red")

        # Spread line
        if asks and bids:
            ba = min(p for p, _ in asks)
            bb = max(p for p, _ in bids)
            t.append(f"  {'─'*36}  spr {ba-bb:.4f}\n", style="dim")
        else:
            t.append(f"  {'─'*42}\n", style="dim")

        # BIDS
        t.append("  BIDS\n", style="bold green")
        for price, size in bids:
            bar = _depth_bar(size, max_sz, 14)
            t.append(f"  {price:.3f}", style="green")
            t.append(f"  {size:>8,.1f}  ")
            t.append(f"{bar}\n", style="green")

        return t


# ── Main App ──────────────────────────────────────────────────────────────────────
class TerminalApp(App):
    """BTC 5-Minute Polymarket Trading Terminal."""

    TITLE = "BTC 5M TERMINAL"

    CSS = """
    Screen {
        layout: vertical;
        background: #0d0d0d;
    }

    /* ── Top price bar ── */
    PriceBar {
        height: 1;
        background: #0f0f1a;
        dock: top;
    }

    /* ── Main split area ── */
    #main-area {
        height: 1fr;
        layout: horizontal;
    }

    /* ── Left panel: market info + order form ── */
    #left-panel {
        width: 40;
        layout: vertical;
        border-right: solid #1e1e2e;
    }

    #lbl-market {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
    }

    MarketPanel {
        height: 9;
        padding: 0 0;
    }

    #lbl-order {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
        border-top: solid #1e1e2e;
    }

    #order-form {
        layout: vertical;
        height: 1fr;
        padding: 1 1 0 1;
    }

    .frow {
        height: 3;
        layout: horizontal;
        margin-bottom: 0;
    }

    .flabel {
        width: 7;
        height: 3;
        color: #666688;
        content-align: left middle;
        padding: 1 0 0 0;
    }

    .frow Select {
        width: 1fr;
        height: 3;
    }

    .frow Input {
        width: 1fr;
        height: 3;
    }

    #btn-place {
        width: 1fr;
        height: 3;
        margin: 1 0 0 0;
        background: #0a2a0a;
        color: #44ff44;
        border: solid #226622;
        text-style: bold;
    }
    #btn-place:hover { background: #143a14; }
    #btn-place:focus { border: solid #44ff44; }

    #btn-cancel {
        width: 1fr;
        height: 3;
        margin: 0 0 0 0;
        background: #2a0a0a;
        color: #ff4444;
        border: solid #662222;
        text-style: bold;
    }
    #btn-cancel:hover { background: #3a1414; }
    #btn-cancel:focus { border: solid #ff4444; }

    /* ── Right panel: order book ── */
    #right-panel {
        width: 1fr;
        layout: vertical;
    }

    #lbl-ob {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
    }

    OrderBookPanel {
        height: 1fr;
        padding: 0;
    }

    /* ── Bottom tables ── */
    #tables-area {
        height: 10;
        layout: horizontal;
        border-top: solid #1e1e2e;
    }

    #pos-panel {
        width: 55%;
        layout: vertical;
        border-right: solid #1e1e2e;
    }

    #ord-panel {
        width: 45%;
        layout: vertical;
    }

    .tbl-label {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
    }

    DataTable {
        height: 1fr;
        background: #0d0d0d;
    }

    /* ── Log ── */
    #log-panel {
        height: 5;
        border-top: solid #1e1e2e;
        dock: bottom;
    }

    RichLog {
        height: 1fr;
        background: #080808;
        padding: 0 1;
    }
    """

    BINDINGS = [
        ("u",     "select_token('UP')",   "UP"),
        ("d",     "select_token('DOWN')", "DOWN"),
        ("b",     "select_side('BUY')",   "Buy"),
        ("s",     "select_side('SELL')",  "Sell"),
        ("enter", "place_order",          "Place"),
        ("c",     "cancel_all",           "Cancel All"),
        ("r",     "refresh_data",         "Refresh"),
        ("q",     "quit",                 "Quit"),
    ]

    # ── State ─────────────────────────────────────────────────────────────────────
    _market:  Optional[BtcMarket] = None
    _clob:    Optional["ClobClient"] = None
    _bids:    Dict[float, float] = {}   # price → size for UP token
    _asks:    Dict[float, float] = {}

    # ── Layout ────────────────────────────────────────────────────────────────────
    def compose(self) -> ComposeResult:
        yield PriceBar(id="price-bar")

        with Horizontal(id="main-area"):
            with Vertical(id="left-panel"):
                yield Label("─ MARKET ─────────────────────────────", id="lbl-market")
                yield MarketPanel(id="market-panel")
                yield Label("─ ORDER ──────────────────────────────", id="lbl-order")
                with Vertical(id="order-form"):
                    with Horizontal(classes="frow"):
                        yield Label("Token", classes="flabel")
                        yield Select(
                            [("UP", "UP"), ("DOWN", "DOWN")],
                            value="UP", id="sel-token",
                        )
                    with Horizontal(classes="frow"):
                        yield Label("Side", classes="flabel")
                        yield Select(
                            [("BUY", "BUY"), ("SELL", "SELL")],
                            value="BUY", id="sel-side",
                        )
                    with Horizontal(classes="frow"):
                        yield Label("Type", classes="flabel")
                        yield Select(
                            [("Limit GTC", "GTC"), ("Market FOK", "FOK")],
                            value="GTC", id="sel-type",
                        )
                    with Horizontal(classes="frow"):
                        yield Label("Price", classes="flabel")
                        yield Input(placeholder="0.500", id="inp-price")
                    with Horizontal(classes="frow"):
                        yield Label("Size $", classes="flabel")
                        yield Input(placeholder="10", id="inp-size")
                    yield Button("▶  PLACE ORDER", id="btn-place")
                    yield Button("✕  CANCEL ALL",  id="btn-cancel")

            with Vertical(id="right-panel"):
                yield Label("─ ORDER BOOK  (UP token) ────────────────────────────────────", id="lbl-ob")
                yield OrderBookPanel(id="ob-panel")

        with Horizontal(id="tables-area"):
            with Vertical(id="pos-panel"):
                yield Label("  POSITIONS  (BTC 5m)", classes="tbl-label")
                yield DataTable(id="tbl-pos", show_cursor=False, zebra_stripes=True)
            with Vertical(id="ord-panel"):
                yield Label("  OPEN ORDERS", classes="tbl-label")
                yield DataTable(id="tbl-ord", show_cursor=False, zebra_stripes=True)

        with Vertical(id="log-panel"):
            yield RichLog(id="log", markup=True, highlight=False, max_lines=30)

    def on_mount(self) -> None:
        # Set up table columns
        pos = self.query_one("#tbl-pos", DataTable)
        pos.add_columns("Token", "Qty", "Entry", "Now", "P&L $", "P&L %")

        ord_ = self.query_one("#tbl-ord", DataTable)
        ord_.add_columns("Token", "Side", "Price", "Size", "Filled", "Status")

        # Kick off background workers
        self._worker_pyth()
        self._worker_market_loop()
        self._worker_poly_price_to_beat()
        self._worker_poly_ws()
        self._worker_positions_loop()
        self._worker_clob_init()

        # 1-second ticker for countdown refresh
        self.set_interval(1.0, self._tick_second)

    # ── Clock tick ────────────────────────────────────────────────────────────────
    def _tick_second(self) -> None:
        mp = self.query_one("#market-panel", MarketPanel)
        mp._tick = mp._tick + 1   # triggers re-render

    # ── Worker: Pyth SSE price feed (~400ms updates, no auth required) ───────────────
    @work(exclusive=False, thread=False, name="pyth")
    async def _worker_pyth(self) -> None:
        bar = self.query_one("#price-bar", PriceBar)
        url = f"https://hermes.pyth.network/v2/updates/price/stream?ids[]={PYTH_BTC_ID}"
        self._log("[cyan]Pyth[/cyan] Connecting (SSE)…")
        while True:
            try:
                async with httpx.AsyncClient(timeout=None) as c:
                    async with c.stream("GET", url, timeout=httpx.Timeout(connect=8, read=None, write=8, pool=8)) as resp:
                        bar.connected = True
                        self._log("[cyan]Pyth[/cyan] [green]Connected[/green]")
                        async for line in resp.aiter_lines():
                            if not line.startswith("data:"):
                                continue
                            data   = json.loads(line[5:])
                            parsed = data.get("parsed", [])
                            if not parsed:
                                continue
                            p     = parsed[0]["price"]
                            price = float(p["price"]) * (10 ** int(p["expo"]))
                            bar.btc_prev  = bar.btc_price or price
                            bar.btc_price = price
            except Exception as e:
                bar.connected = False
                self._log(f"[cyan]Pyth[/cyan] [red]Disconnected[/red] – {e}")
                await asyncio.sleep(3)

    # ── Worker: Market rotation every 30s ─────────────────────────────────────────
    @work(exclusive=False, thread=False, name="market-loop")
    async def _worker_market_loop(self) -> None:
        last_slug = ""
        bar = self.query_one("#price-bar", PriceBar)
        while True:
            slug   = _btc_slug()
            market = await fetch_market(slug)
            if market:
                if slug != last_slug:
                    self._log(f"[yellow]Market[/yellow] {slug}")
                    last_slug = slug
                    # Clear orderbook on new window
                    self._bids.clear()
                    self._asks.clear()
                    ob = self.query_one("#ob-panel", OrderBookPanel)
                    ob.bids = []
                    ob.asks = []

                    # "Price to beat" is based on Polymarket's Chainlink BTC/USD
                    # price at the start of the 5-minute window.
                    bar.target_ts = int(market.end_ts) - 300
                    bar.target_price = 0.0
                self._market = market
                mp = self.query_one("#market-panel", MarketPanel)
                mp.market = market
                # Update price input hint from mid-price
                self._update_price_hint(market)
            else:
                self._log(f"[yellow]Market[/yellow] [red]Not found:[/red] {slug}")
            await asyncio.sleep(30)

    def _update_price_hint(self, market: BtcMarket) -> None:
        try:
            sel = self.query_one("#sel-token", Select).value
            price = market.up_price if sel == "UP" else market.down_price
            inp   = self.query_one("#inp-price", Input)
            if not inp.value:
                inp.placeholder = f"{price:.3f}"
        except Exception:
            pass

    # ── Worker: Polymarket RTDS (Chainlink BTC/USD) for "price to beat" ───────────
    @work(exclusive=False, thread=False, name="poly-price-to-beat")
    async def _worker_poly_price_to_beat(self) -> None:
        bar = self.query_one("#price-bar", PriceBar)

        sub = {
            "action": "subscribe",
            "subscriptions": [
                {
                    "topic": "crypto_prices_chainlink",
                    "type": "*",
                    "filters": "{\"symbol\":\"btc/usd\"}",
                }
            ],
        }

        self._log("[magenta]PolyRTDS[/magenta] Connecting (Chainlink BTC/USD)…")
        while True:
            try:
                async with websockets.connect(
                    "wss://ws-live-data.polymarket.com",
                    ping_interval=None,  # we send app-level PING
                    open_timeout=10,
                ) as ws:
                    await ws.send(json.dumps(sub))

                    last_ping = 0.0
                    while True:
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

                        # payload.timestamp is in ms
                        ts_ms = payload.get("timestamp")
                        val = payload.get("value")
                        if ts_ms is None or val is None:
                            continue

                        target_ms = int(bar.target_ts) * 1000 if bar.target_ts else 0
                        if target_ms and not bar.target_price and int(ts_ms) >= target_ms:
                            bar.target_price = float(val)
            except Exception as e:
                self._log(f"[magenta]PolyRTDS[/magenta] [red]Error[/red] – {e}")
                await asyncio.sleep(3)

    # ── Worker: Polymarket WS orderbook ───────────────────────────────────────────
    @work(exclusive=False, thread=False, name="poly-ws")
    async def _worker_poly_ws(self) -> None:
        bar      = self.query_one("#price-bar", PriceBar)
        ob_panel = self.query_one("#ob-panel",  OrderBookPanel)

        self._log("[magenta]PolyWS[/magenta] Waiting for market…")
        current_up_token = ""

        while True:
            # Wait for market
            if not self._market:
                await asyncio.sleep(1)
                continue

            market        = self._market
            up_token      = market.up_token
            down_token    = market.down_token
            token_ids     = [up_token, down_token]

            if up_token == current_up_token:
                await asyncio.sleep(1)
                continue

            current_up_token = up_token
            self._bids.clear()
            self._asks.clear()
            self._log(f"[magenta]PolyWS[/magenta] Subscribing…")

            try:
                async with websockets.connect(
                    POLY_WS_URL, ping_interval=None, open_timeout=10,
                ) as ws:
                    await ws.send(json.dumps({
                        "assets_ids":           token_ids,
                        "type":                 "market",
                        "initial_dump":         True,
                        "level":                2,
                        "custom_feature_enabled": True,
                    }))
                    bar.poly_conn = True
                    self._log("[magenta]PolyWS[/magenta] [green]Connected[/green]")

                    while True:
                        # Break out if market window changed
                        if self._market and self._market.up_token != current_up_token:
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
                            asset = ev.get("asset_id", "")
                            if asset != up_token:
                                continue    # only track UP token book
                            etype = ev.get("event_type", "")

                            if etype == "book":
                                self._bids = {
                                    float(b["price"]): float(b["size"])
                                    for b in ev.get("bids", []) if float(b["size"]) > 0
                                }
                                self._asks = {
                                    float(a["price"]): float(a["size"])
                                    for a in ev.get("asks", []) if float(a["size"]) > 0
                                }
                                self._flush_ob(ob_panel)

                            elif etype == "price_change":
                                price = float(ev.get("price", 0))
                                size  = float(ev.get("size", 0))
                                side  = ev.get("side", "")
                                book  = self._bids if side == "BUY" else self._asks
                                if size == 0:
                                    book.pop(price, None)
                                else:
                                    book[price] = size
                                self._flush_ob(ob_panel)

                            elif etype == "last_trade_price":
                                lp = float(ev.get("price", 0))
                                if self._market and lp > 0:
                                    self._market.up_price   = lp
                                    self._market.down_price = round(1.0 - lp, 4)
                                    self.query_one("#market-panel", MarketPanel).market = self._market
                                    self._update_price_hint(self._market)

            except Exception as e:
                bar.poly_conn = False
                self._log(f"[magenta]PolyWS[/magenta] [red]Error[/red] – {e}")
                await asyncio.sleep(3)

    def _flush_ob(self, panel: OrderBookPanel) -> None:
        panel.bids = list(self._bids.items())
        panel.asks = list(self._asks.items())

    # ── Worker: CLOB client auth ───────────────────────────────────────────────────
    @work(exclusive=False, thread=True, name="clob-init")
    def _worker_clob_init(self) -> None:
        if not CLOB_OK:
            self.call_from_thread(self._log,
                "[yellow]CLOB[/yellow] py-clob-client missing → read-only")
            return
        if not PRIVATE_KEY:
            self.call_from_thread(self._log,
                "[yellow]CLOB[/yellow] No PRIVATE_KEY in .env → read-only")
            return
        try:
            kwargs: dict = {"key": PRIVATE_KEY, "chain_id": CHAIN_ID}
            if SIG_TYPE:
                kwargs["signature_type"] = SIG_TYPE
            if FUNDER_ADDR and SIG_TYPE:
                kwargs["funder"] = FUNDER_ADDR
            client = ClobClient(CLOB_HOST, **kwargs)
            client.set_api_creds(client.create_or_derive_api_creds())
            self._clob = client
            self.call_from_thread(self._log,
                "[yellow]CLOB[/yellow] [green]Authenticated ✓[/green]")
        except Exception as e:
            self.call_from_thread(self._log,
                f"[yellow]CLOB[/yellow] [red]Auth failed[/red] – {e}")

    # ── Worker: Positions + open orders refresh loop ───────────────────────────────
    @work(exclusive=False, thread=False, name="positions-loop")
    async def _worker_positions_loop(self) -> None:
        while True:
            await asyncio.sleep(10)
            address = WALLET_ADDR
            if not address and self._clob:
                try:
                    address = self._clob.get_address()
                except Exception:
                    pass
            if address:
                positions = await fetch_positions(address)
                self._render_positions(positions)
            if self._clob:
                await asyncio.to_thread(self._refresh_orders)

    def _refresh_orders(self) -> None:
        try:
            raw = self._clob.get_orders(OpenOrderParams()) or []
            orders: List[OpenOrder] = []
            for o in raw:
                if not self._market:
                    continue
                asset = o.get("asset_id", "")
                label = ("UP"   if asset == self._market.up_token else
                         "DOWN" if asset == self._market.down_token else "?")
                orders.append(OpenOrder(
                    order_id      = o.get("id", "")[-10:],
                    label         = label,
                    side          = o.get("side", ""),
                    price         = float(o.get("price", 0)),
                    original_size = float(o.get("original_size", 0)),
                    size_matched  = float(o.get("size_matched", 0)),
                    status        = o.get("status", ""),
                ))
            self.call_from_thread(self._render_orders, orders)
        except Exception as e:
            self.call_from_thread(self._log,
                f"[dim]Orders refresh error: {e}[/dim]")

    def _render_positions(self, positions: List[Position]) -> None:
        tbl = self.query_one("#tbl-pos", DataTable)
        tbl.clear()
        for p in positions:
            color = "green" if p.pnl >= 0 else "red"
            tbl.add_row(
                Text(p.label, style="bold green" if "Up" in p.label else "bold red"),
                f"{p.size:.2f}",
                f"{p.avg_price:.4f}",
                f"{p.cur_price:.4f}",
                Text(f"{p.pnl:+.2f}", style=color),
                Text(f"{p.pnl_pct:+.1f}%", style=color),
            )

    def _render_orders(self, orders: List[OpenOrder]) -> None:
        tbl = self.query_one("#tbl-ord", DataTable)
        tbl.clear()
        for o in orders:
            tbl.add_row(
                Text(o.label, style="bold green" if o.label == "UP" else "bold red"),
                Text(o.side,  style="green" if o.side == "BUY" else "red"),
                f"{o.price:.4f}",
                f"{o.original_size:.2f}",
                f"{o.size_matched:.2f}",
                o.status,
            )

    # ── Logging helper ────────────────────────────────────────────────────────────
    def _log(self, msg: str) -> None:
        ts  = datetime.now().strftime("%H:%M:%S")
        log = self.query_one("#log", RichLog)
        log.write(Text.from_markup(f"[dim]{ts}[/dim]  {msg}"))

    # ── Keybinding actions ────────────────────────────────────────────────────────
    def action_select_token(self, token: str) -> None:
        self.query_one("#sel-token", Select).value = token
        if self._market:
            price = self._market.up_price if token == "UP" else self._market.down_price
            self.query_one("#inp-price", Input).value = f"{price:.3f}"

    def action_select_side(self, side: str) -> None:
        self.query_one("#sel-side", Select).value = side

    def action_refresh_data(self) -> None:
        self._log("Refreshing…")
        self._worker_positions_loop()

    def action_place_order(self) -> None:
        self._do_place_order()

    def action_cancel_all(self) -> None:
        self._do_cancel_all()

    @on(Button.Pressed, "#btn-place")
    def _on_btn_place(self) -> None:
        self._do_place_order()

    @on(Button.Pressed, "#btn-cancel")
    def _on_btn_cancel(self) -> None:
        self._do_cancel_all()

    @on(Select.Changed, "#sel-token")
    def _on_token_change(self, event: Select.Changed) -> None:
        if self._market and event.value:
            price = self._market.up_price if event.value == "UP" else self._market.down_price
            inp   = self.query_one("#inp-price", Input)
            inp.value = f"{price:.3f}"

    @on(Select.Changed, "#sel-type")
    def _on_type_change(self, event: Select.Changed) -> None:
        inp = self.query_one("#inp-price", Input)
        if event.value == "FOK":
            inp.placeholder = "market (best ask)"
        else:
            inp.placeholder = "0.500"

    # ── Trading logic ─────────────────────────────────────────────────────────────
    def _do_place_order(self) -> None:
        if not CLOB_OK or not self._clob:
            self._log("[red]Not authenticated – add PRIVATE_KEY to .env[/red]")
            return
        if not self._market:
            self._log("[red]No market loaded yet[/red]")
            return

        token_val = self.query_one("#sel-token", Select).value
        side_val  = self.query_one("#sel-side",  Select).value
        type_val  = self.query_one("#sel-type",  Select).value
        price_str = self.query_one("#inp-price", Input).value.strip()
        size_str  = self.query_one("#inp-size",  Input).value.strip()

        token_id  = (self._market.up_token if token_val == "UP"
                     else self._market.down_token)
        clob_side = _BUY if side_val == "BUY" else _SELL

        try:
            price = float(price_str) if price_str else None
            size  = float(size_str)  if size_str  else None
        except ValueError:
            self._log("[red]Invalid price or size value[/red]")
            return

        if not size:
            self._log("[red]Size is required[/red]")
            return
        if type_val == "GTC" and price is None:
            self._log("[red]Price required for limit orders[/red]")
            return

        desc = f"{side_val} {token_val} {'@ ' + price_str if price else 'MARKET'} × {size}"
        self._log(f"[yellow]Submitting[/yellow] {desc}…")
        self._submit_order(token_id, clob_side, type_val, price, size, desc)

    @work(exclusive=False, thread=True, name="submit-order")
    def _submit_order(
        self,
        token_id: str, side: str, order_type: str,
        price: Optional[float], size: float, desc: str,
    ) -> None:
        try:
            if order_type == "FOK":
                order = self._clob.create_market_order(MarketOrderArgs(
                    token_id = token_id,
                    amount   = size,
                    side     = side,
                ))
                resp = self._clob.post_order(order, OrderType.FOK)
            else:
                order = self._clob.create_order(OrderArgs(
                    token_id = token_id,
                    price    = price,
                    size     = size,
                    side     = side,
                ))
                resp = self._clob.post_order(order, OrderType.GTC)

            oid    = (resp.get("orderID", "") or "")[:14] if isinstance(resp, dict) else ""
            status = resp.get("status", str(resp))         if isinstance(resp, dict) else str(resp)
            self.call_from_thread(self._log,
                f"[green]Placed[/green] {desc} → {oid} [{status}]")
        except Exception as e:
            self.call_from_thread(self._log,
                f"[red]Order failed[/red] ({desc}): {e}")

    @work(exclusive=False, thread=True, name="cancel-all")
    def _do_cancel_all(self) -> None:
        if not self._clob:
            self.call_from_thread(self._log, "[red]Not authenticated[/red]")
            return
        try:
            resp = self._clob.cancel_all()
            self.call_from_thread(self._log,
                f"[yellow]Cancel all[/yellow] → {resp}")
        except Exception as e:
            self.call_from_thread(self._log,
                f"[red]Cancel all failed[/red]: {e}")


# ── Entry point ───────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    if not CLOB_OK:
        print("Note: py-clob-client not installed. Running in read-only mode.")
    app = TerminalApp()
    app.run()
