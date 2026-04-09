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
import socket
import sys
import time
from datetime import datetime, timezone
from typing import Dict, List, Optional, Tuple

import httpx
import websockets
from rich.text import Text
from textual import on, work
from textual.app import App, ComposeResult
from textual.containers import Horizontal, Vertical
from textual.reactive import reactive
from textual.widgets import Button, DataTable, Input, Label, RichLog, Select, Static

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
    STRAT_MOMENTUM_WINDOW,
    WALLET_ADDR,
)
from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_ts_utc, _fmt_usd
from api import fetch_market, fetch_positions
from widgets import BtcPriceChart, MarketPanel, OrderBookPanel, PriceBar
from strategy import StrategyMixin


# ── Main App ──────────────────────────────────────────────────────────────────
class TerminalApp(App, StrategyMixin):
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

    /* ── Left panel: market info + auto trade ── */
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
        height: 10;
        padding: 0 0;
    }

    #lbl-auto {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
        border-top: solid #1e1e2e;
    }

    #auto-form {
        layout: vertical;
        height: 1fr;
        padding: 1 1 0 1;
    }

    .arow {
        height: 3;
        layout: horizontal;
    }

    .arow Label {
        width: 7;
        height: 3;
        color: #666688;
        content-align: left middle;
        padding: 1 0 0 0;
    }

    .arow Input {
        width: 1fr;
        height: 3;
    }

    .arow Select {
        width: 1fr;
        height: 3;
    }

    /* ── Right panel: chart + order book ── */
    #right-panel {
        width: 1fr;
        layout: vertical;
    }

    #lbl-chart {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
    }

    BtcPriceChart {
        height: 1fr;
        min-height: 6;
        background: #080808;
        padding: 0;
    }

    #lbl-ob {
        height: 1;
        background: #1a1a2a;
        padding: 0 1;
        color: #555577;
        text-style: bold;
    }

    OrderBookPanel {
        height: 13;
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

    #btn-auto {
        width: 1fr;
        height: 3;
        margin: 0 0 0 0;
        background: #0a0a1e;
        color: #5555aa;
        border: solid #222244;
        text-style: bold;
    }
    #btn-auto:hover { background: #141428; }
    #btn-auto.-on {
        background: #002a00;
        color: #44ff44;
        border: solid #226622;
    }
    #btn-auto.-on:hover { background: #003a00; }

    #auto-status {
        height: 1;
        color: #666688;
        padding: 0 0;
        content-align: center middle;
    }

    /* ── Log ── */
    #log-panel {
        height: 10;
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
        ("r", "refresh_data", "Refresh"),
        ("a", "toggle_auto",  "Auto"),
        ("q", "quit",         "Quit"),
    ]

    # ── State ─────────────────────────────────────────────────────────────────
    _market:             Optional[BtcMarket] = None
    _clob:               Optional[ClobClient] = None
    _bids:               Dict[float, float] = {}   # UP token
    _asks:               Dict[float, float] = {}   # UP token
    _down_bids:          Dict[float, float] = {}   # DOWN token
    _down_asks:          Dict[float, float] = {}   # DOWN token
    _target_ts:          float = 0.0   # window-open unix timestamp
    _chainlink_price:    float = 0.0   # P_current: live Chainlink oracle
    _chainlink_ts:       float = 0.0   # wall-clock time of last Chainlink tick
    _spot_history:       list  = []    # [(time, price)] full 5m window — reset in on_mount

    # ── Layout ────────────────────────────────────────────────────────────────
    def compose(self) -> ComposeResult:
        yield PriceBar(id="price-bar")

        with Horizontal(id="main-area"):
            with Vertical(id="left-panel"):
                yield Label("─ MARKET ─────────────────────────────", id="lbl-market")
                yield MarketPanel(id="market-panel")
                yield Label("─ AUTO TRADE ─────────────────────────", id="lbl-auto")
                with Vertical(id="auto-form"):
                    with Horizontal(classes="arow"):
                        yield Label("Size $")
                        yield Input(placeholder=str(AUTO_SIZE_DEFAULT), value=str(AUTO_SIZE_DEFAULT), id="auto-size")
                    with Horizontal(classes="arow"):
                        yield Label("Type")
                        yield Select(
                            [("Market FOK", "FOK"), ("Limit GTC", "GTC")],
                            value="FOK", id="auto-type",
                        )
                    yield Button("◉  AUTO TRADE: OFF", id="btn-auto")
                    yield Label("", id="auto-status")

            with Vertical(id="right-panel"):
                yield Label("─ BTC PRICE  (5m window) ────────────────────────────────────", id="lbl-chart")
                yield BtcPriceChart(id="chart")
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
        self._spot_history = []   # ensure a real instance-level list

        # Set up table columns
        pos = self.query_one("#tbl-pos", DataTable)
        pos.add_columns("Time", "Token", "Qty", "Entry", "Now", "P&L $", "P&L %")

        ord_ = self.query_one("#tbl-ord", DataTable)
        ord_.add_columns("Time", "Token", "Side", "Price", "Size", "Filled", "Status")

        # Kick off background workers
        self._worker_pyth()
        self._worker_market_loop()
        self._worker_poly_price_to_beat()
        self._worker_chainlink_live()
        self._worker_poly_ws()
        self._worker_positions_loop()
        self._worker_clob_init()
        self._worker_auto_trade()

        # 1-second ticker for countdown refresh
        self.set_interval(1.0, self._tick_second)

    # ── Clock tick (countdown refresh only) ──────────────────────────────────
    def _tick_second(self) -> None:
        mp = self.query_one("#market-panel", MarketPanel)
        mp._tick = mp._tick + 1   # triggers countdown re-render

    # ── Worker: Pyth SSE price feed (~400ms updates, no auth required) ───────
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

                            # Sample into history on every Pyth tick (~400ms)
                            now = time.time()
                            self._spot_history.append((now, price))
                            cutoff = now - 310
                            self._spot_history = [(t, p) for t, p in self._spot_history if t >= cutoff]

                            # Push to chart immediately
                            try:
                                chart = self.query_one("#chart", BtcPriceChart)
                                ws = self._target_ts
                                chart.prices = [(t, p) for t, p in self._spot_history if t >= ws] if ws > 0 else list(self._spot_history)
                                if bar.target_price and bar.target_price != chart.target:
                                    chart.target = bar.target_price
                            except Exception:
                                pass

                            self._prev_btc_price = price

                            # Compute momentum over configured window
                            _now = time.time()
                            _p2s = next(
                                (p for t, p in reversed(self._spot_history) if _now - t >= STRAT_MOMENTUM_WINDOW),
                                None,
                            )
                            change_2s = (price - _p2s) if _p2s is not None else 0.0

                            # Fire signal check on every tick (non-blocking)
                            if self._auto_enabled and not self._auto_order_busy and not self._signal_pending:
                                self._signal_pending = True
                                asyncio.ensure_future(
                                    self._check_main_signal(price, change_2s)
                                )
            except Exception as e:
                bar.connected = False
                self._log(f"[cyan]Pyth[/cyan] [red]Disconnected[/red] – {e}")
                await asyncio.sleep(3)

    # ── Worker: Market rotation every 30s ────────────────────────────────────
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
                    self._down_bids.clear()
                    self._down_asks.clear()
                    ob = self.query_one("#ob-panel", OrderBookPanel)
                    ob.bids = []
                    ob.asks = []

                    bar.target_price  = 0.0
                    self._target_ts   = market.end_ts - 300

                    # Reset price chart for new window
                    try:
                        chart = self.query_one("#chart", BtcPriceChart)
                        chart.prices = []
                        chart.target = 0.0
                    except Exception:
                        pass

                    # Reset position state — previous window resolved
                    self._auto_pos_up           = False
                    self._auto_pos_up_price     = 0.0
                    self._auto_pos_up_token     = ""
                    self._auto_pos_up_shares    = 0.0
                    self._auto_pos_up_ts        = ""
                    self._auto_pos_down         = False
                    self._auto_pos_down_price   = 0.0
                    self._auto_pos_down_token   = ""
                    self._auto_pos_down_shares  = 0.0
                    self._auto_pos_down_ts      = ""
                    self._auto_buy_count      = 0
                    self._prev_btc_price      = 0.0
                self._market = market
                mp = self.query_one("#market-panel", MarketPanel)
                mp.market = market
            else:
                self._log(f"[yellow]Market[/yellow] [red]Not found:[/red] {slug}")
            await asyncio.sleep(30)

    # ── Worker: Polymarket price-to-beat (openPrice) ─────────────────────────
    @work(exclusive=False, thread=False, name="poly-price-to-beat")
    async def _worker_poly_price_to_beat(self) -> None:
        """
        Poll https://polymarket.com/api/crypto/crypto-price for openPrice.
        This is the exact value Polymarket uses as the 'price to beat'.
        """
        bar = self.query_one("#price-bar", PriceBar)
        last_slug = ""

        while True:
            await asyncio.sleep(3)

            m = self._market
            if not m or bar.target_price:
                continue

            # Build only when we have a new window
            if m.slug != last_slug:
                last_slug = m.slug

            start_ts = m.end_ts - 300
            end_iso   = datetime.fromtimestamp(m.end_ts,  tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            start_iso = datetime.fromtimestamp(start_ts,  tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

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
                        bar.target_price = float(open_price)
                        self._log(
                            f"[yellow]Price-to-beat[/yellow] "
                            f"[bold]{_fmt_usd(float(open_price))}[/bold]"
                        )
            except Exception as e:
                self._log(f"[dim]Price-to-beat fetch error: {e}[/dim]")

    # ── Worker: Live Chainlink oracle (P_current) ─────────────────────────────
    @work(exclusive=False, thread=False, name="chainlink-live")
    async def _worker_chainlink_live(self) -> None:
        """Stream live Chainlink BTC/USD from Polymarket RTDS → P_current."""
        sub = {"action": "subscribe", "subscriptions": [{
            "topic": "crypto_prices_chainlink", "type": "*",
            "filters": "{\"symbol\":\"btc/usd\"}",
        }]}
        _retry_delay = 3
        while True:
            try:
                async with websockets.connect(
                    "wss://ws-live-data.polymarket.com",
                    ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,
                ) as ws:
                    _retry_delay = 3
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
                        val = payload.get("value")
                        if val:
                            self._chainlink_price = float(val)
                            self._chainlink_ts    = time.time()
            except Exception as e:
                self._log(f"[dim]Chainlink live error: {e}  (retry in {_retry_delay}s)[/dim]")
                await asyncio.sleep(_retry_delay)
                _retry_delay = min(_retry_delay * 2, 60)

    # ── Worker: Polymarket WS orderbook ───────────────────────────────────────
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
            self._down_bids.clear()
            self._down_asks.clear()
            self._log(f"[magenta]PolyWS[/magenta] Subscribing…")

            _retry_delay = 3
            try:
                async with websockets.connect(
                    POLY_WS_URL, ping_interval=None, open_timeout=10,
                    family=socket.AF_INET,   # force IPv4 — avoids Windows DNS race
                ) as ws:
                    await ws.send(json.dumps({
                        "assets_ids":           token_ids,
                        "type":                 "market",
                        "initial_dump":         True,
                        "level":                2,
                        "custom_feature_enabled": True,
                    }))
                    bar.poly_conn = True
                    _retry_delay = 3   # reset backoff on successful connect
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
                            is_up   = (asset == up_token)
                            is_down = (asset == down_token)
                            if not is_up and not is_down:
                                continue
                            etype = ev.get("event_type", "")

                            if etype == "book":
                                bids = {float(b["price"]): float(b["size"]) for b in ev.get("bids", []) if float(b["size"]) > 0}
                                asks = {float(a["price"]): float(a["size"]) for a in ev.get("asks", []) if float(a["size"]) > 0}
                                if is_up:
                                    self._bids = bids
                                    self._asks = asks
                                    self._flush_ob(ob_panel)
                                else:
                                    self._down_bids = bids
                                    self._down_asks = asks
                                self._flush_market_prices()

                            elif etype == "price_change":
                                price = float(ev.get("price", 0))
                                size  = float(ev.get("size", 0))
                                side  = ev.get("side", "")
                                if is_up:
                                    book = self._bids if side == "BUY" else self._asks
                                else:
                                    book = self._down_bids if side == "BUY" else self._down_asks
                                if size == 0:
                                    book.pop(price, None)
                                else:
                                    book[price] = size
                                if is_up:
                                    self._flush_ob(ob_panel)
                                self._flush_market_prices()

                            elif etype == "last_trade_price":
                                lp = float(ev.get("price", 0))
                                if self._market and lp > 0:
                                    if is_up:
                                        self._market.up_price   = lp
                                        self._market.down_price = round(1.0 - lp, 4)
                                    else:
                                        self._market.down_price = lp
                                        self._market.up_price   = round(1.0 - lp, 4)
                                    self.query_one("#market-panel", MarketPanel).market = self._market

            except Exception as e:
                bar.poly_conn = False
                self._log(f"[magenta]PolyWS[/magenta] [red]Error[/red] – {e}  (retry in {_retry_delay}s)")
                await asyncio.sleep(_retry_delay)
                _retry_delay = min(_retry_delay * 2, 60)   # backoff up to 60s
                current_up_token = ""   # force re-subscribe on reconnect

    def _flush_ob(self, panel: OrderBookPanel) -> None:
        panel.bids = list(self._bids.items())
        panel.asks = list(self._asks.items())

    def _flush_market_prices(self) -> None:
        """Push best bid/ask for both tokens into MarketPanel."""
        try:
            mp = self.query_one("#market-panel", MarketPanel)
            mp.up_buy    = min(self._asks.keys())      if self._asks      else 0.0
            mp.up_sell   = max(self._bids.keys())      if self._bids      else 0.0
            mp.down_buy  = min(self._down_asks.keys()) if self._down_asks else 0.0
            mp.down_sell = max(self._down_bids.keys()) if self._down_bids else 0.0
        except Exception:
            pass

    # ── Worker: CLOB client auth ───────────────────────────────────────────────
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

    # ── Worker: Positions + open orders refresh loop ───────────────────────────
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
                # Portfolio = sum of current value of all open positions
                port = sum(p.size * p.cur_price for p in positions)
                self.query_one("#price-bar", PriceBar).portfolio_val = port
            if self._clob:
                await asyncio.to_thread(self._refresh_orders)
                await asyncio.to_thread(self._refresh_balance)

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
            self.call_from_thread(self._render_orders, orders)
        except Exception as e:
            self.call_from_thread(self._log,
                f"[dim]Orders refresh error: {e}[/dim]")

    def _refresh_balance(self) -> None:
        """Fetch USDC balance via Polygon RPC (tries multiple endpoints)."""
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
            self.call_from_thread(
                lambda b=bal: setattr(self.query_one("#price-bar", PriceBar), "balance", b)
            )
        except Exception as e:
            self.call_from_thread(self._log, f"[dim]Balance fetch error: {e}[/dim]")

    def _render_positions(self, positions: List[Position]) -> None:
        tbl = self.query_one("#tbl-pos", DataTable)
        tbl.clear()
        for p in positions:
            color = "green" if p.pnl >= 0 else "red"
            tbl.add_row(
                Text(p.created_at or "—", style="dim"),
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
        # Exchange open orders (usually empty for FOK)
        for o in orders:
            tbl.add_row(
                Text(o.created_at or "—", style="dim"),
                Text(o.label, style="bold green" if o.label == "UP" else "bold red"),
                Text(o.side,  style="green" if o.side == "BUY" else "red"),
                f"{o.price:.4f}",
                f"{o.original_size:.2f}",
                f"{o.size_matched:.2f}",
                o.status,
            )
        # Bot-held positions (FOK fills never appear in API — inject them directly)
        for direction, held, entry, shares, ts in (
            ("UP",   self._auto_pos_up,   self._auto_pos_up_price,
             self._auto_pos_up_shares, self._auto_pos_up_ts),
            ("DOWN", self._auto_pos_down, self._auto_pos_down_price,
             self._auto_pos_down_shares, self._auto_pos_down_ts),
        ):
            if not held:
                continue
            c = "green" if direction == "UP" else "red"
            tbl.add_row(
                Text(ts or "—", style="dim"),
                Text(direction, style=f"bold {c}"),
                Text("BUY", style="green"),
                f"{entry:.4f}",
                f"{shares:.4f}",
                f"{shares:.4f}",
                Text("HOLDING", style="bold yellow"),
            )

    # ── Logging helper ────────────────────────────────────────────────────────
    def _log(self, msg: str) -> None:
        ts  = datetime.now().strftime("%H:%M:%S")
        log = self.query_one("#log", RichLog)
        log.write(Text.from_markup(f"[dim]{ts}[/dim]  {msg}"))

    # ── Keybinding actions ────────────────────────────────────────────────────
    def action_refresh_data(self) -> None:
        self._log("Refreshing…")
        self._worker_positions_loop()

    # ── Auto-trade: toggle action & button ───────────────────────────────────
    def action_toggle_auto(self) -> None:
        self._toggle_auto()

    @on(Button.Pressed, "#btn-auto")
    def _on_btn_auto(self) -> None:
        self._toggle_auto()

    # ── Auto-trade status worker (1s tick — balance check + status display) ──
    @work(exclusive=False, thread=False, name="auto-trade")
    async def _worker_auto_trade(self) -> None:
        while True:
            await asyncio.sleep(1)

            # Sync order type from UI
            try:
                order_type = self.query_one("#auto-type", Select).value or "FOK"
                self._auto_order_type = order_type
            except Exception:
                pass

            if not self._auto_enabled:
                continue

            if not CLOB_OK:
                self._auto_stop("py-clob-client not installed")
                continue
            if not self._clob:
                self._log("[yellow]Auto[/yellow] CLOB not ready – check .env")
                continue

            bar = self.query_one("#price-bar", PriceBar)
            m   = self._market

            # Status display
            try:
                status_lbl = self.query_one("#auto-status", Label)
                if not m:
                    status_lbl.update("[dim]No market[/dim]")
                else:
                    T = max(0, int(m.end_ts - time.time()))
                    holding_parts = []
                    if self._auto_pos_up:
                        holding_parts.append(f"[bold green]UP[/bold green]@{self._auto_pos_up_price:.3f}")
                    if self._auto_pos_down:
                        holding_parts.append(f"[bold red]DOWN[/bold red]@{self._auto_pos_down_price:.3f}")
                    if holding_parts:
                        status_lbl.update(f"[dim]Holding {' + '.join(holding_parts)}  T={T}s[/dim]")
                    else:
                        _now = time.time()
                        _p2s = next(
                            (p for t, p in reversed(self._spot_history) if _now - t >= STRAT_MOMENTUM_WINDOW),
                            None,
                        )
                        chg = (bar.btc_price - _p2s) if _p2s and bar.btc_price else 0.0
                        buys = self._auto_buy_count
                        status_lbl.update(
                            f"[dim]Flat  T={T}s  {STRAT_MOMENTUM_WINDOW:.0f}s={chg:+.2f}"
                            + (f"  buys={buys}/3" if buys > 0 else "") + "[/dim]"
                        )
            except Exception:
                pass

            # Keep positions table live while holding
            if self._auto_pos_up or self._auto_pos_down:
                self._show_bot_position()

            # Balance guard
            if bar.balance >= 0 and bar.balance < 1.0:
                self._auto_stop(f"Insufficient balance: ${bar.balance:.2f}")


# ── Entry point ───────────────────────────────────────────────────────────────
if __name__ == "__main__":
    if not CLOB_OK:
        print("Note: py-clob-client not installed. Running in read-only mode.")
    app = TerminalApp()
    app.run()
