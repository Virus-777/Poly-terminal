from __future__ import annotations

import time
from datetime import datetime
from typing import List, Optional, Tuple

from rich.text import Text
from textual.reactive import reactive
from textual.widgets import Static

from models import BtcMarket, _fmt_usd, _fmt_ts_utc, _depth_bar, _countdown


# ── Widgets ───────────────────────────────────────────────────────────────────
class PriceBar(Static):
    """Top bar: live BTC/USD price from Pyth."""
    btc_price    = reactive(0.0)
    btc_prev     = reactive(0.0)
    target_price = reactive(0.0)
    connected    = reactive(False)
    poly_conn    = reactive(False)
    balance      = reactive(-1.0)   # USDC wallet balance; -1 = unknown
    portfolio_val = reactive(0.0)   # total current value of open positions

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

        t.append("   ")
        t.append("Bal ", style="bold #888888")
        if self.balance >= 0:
            t.append(_fmt_usd(self.balance), style="bold white")
        else:
            t.append("---", style="dim")

        if self.portfolio_val > 0:
            t.append("  Port ", style="bold #888888")
            t.append(_fmt_usd(self.portfolio_val), style="bold cyan")

        t.append("  ")
        t.append("●", style="bold green" if self.connected else "bold red")
        t.append(" Pyth")
        t.append("  ")
        t.append("●", style="bold green" if self.poly_conn else "bold red")
        t.append(" Poly")
        t.append(f"   {datetime.now().strftime('%H:%M:%S')}", style="dim")
        return t


class MarketPanel(Static):
    """Left panel: market window + buy/sell prices like Polymarket."""
    market:    reactive[Optional[BtcMarket]] = reactive(None)
    _tick:     reactive[int]   = reactive(0)
    up_buy:    reactive[float] = reactive(0.0)   # best ask UP  (cost to buy UP)
    up_sell:   reactive[float] = reactive(0.0)   # best bid UP  (receive on sell)
    down_buy:  reactive[float] = reactive(0.0)   # best ask DOWN
    down_sell: reactive[float] = reactive(0.0)   # best bid DOWN

    def render(self) -> Text:
        t = Text(overflow="fold")
        m = self.market
        if not m:
            t.append("  Fetching market…", style="dim")
            return t

        # ── Header ───────────────────────────────────────────────────────
        slug_short = m.slug.replace("btc-updown-5m-", "")
        t.append("  btc-updown-5m-", style="dim")
        t.append(f"{slug_short}\n")
        t.append("  Ends ")
        t.append(f"{_fmt_ts_utc(m.end_ts)} UTC", style="yellow")
        t.append("\n\n")

        # ── Countdown bar ────────────────────────────────────────────────
        remaining = max(0.0, m.end_ts - time.time())
        color = "green" if remaining > 60 else ("yellow" if remaining > 20 else "red")
        bar, cd = _countdown(m.end_ts)
        t.append("  ")
        t.append(bar, style=color)
        t.append("  ")
        t.append(cd, style=color)
        t.append("\n\n")

        # ── UP row ───────────────────────────────────────────────────────
        t.append("  UP  ", style="bold green")
        if self.up_buy:
            t.append("Buy ", style="dim")
            t.append(f"{self.up_buy:.3f}", style="bold green")
        else:
            t.append(f"{m.up_price:.3f}", style="bold green")
        t.append("  ")
        if self.up_sell:
            t.append("Sell ", style="dim")
            t.append(f"{self.up_sell:.3f}", style="green")
        t.append(f"  {m.up_price*100:.1f}%\n", style="dim green")

        # ── DOWN row ─────────────────────────────────────────────────────
        t.append("  DOWN", style="bold red")
        t.append(" ")
        if self.down_buy:
            t.append("Buy ", style="dim")
            t.append(f"{self.down_buy:.3f}", style="bold red")
        else:
            t.append(f"{m.down_price:.3f}", style="bold red")
        t.append("  ")
        if self.down_sell:
            t.append("Sell ", style="dim")
            t.append(f"{self.down_sell:.3f}", style="red")
        t.append(f"  {m.down_price*100:.1f}%", style="dim red")
        return t


class BtcPriceChart(Static):
    """Right panel: real-time BTC price chart using braille Unicode."""

    prices: reactive[List[Tuple[float, float]]] = reactive(list)
    target: reactive[float] = reactive(0.0)

    def watch_prices(self, _: list) -> None:
        self.refresh()

    def watch_target(self, _: float) -> None:
        self.refresh()

    # Braille dot bits: _DOTS[row 0-3][col 0-1]
    _DOTS = [
        [0x01, 0x08],
        [0x02, 0x10],
        [0x04, 0x20],
        [0x40, 0x80],
    ]

    def render(self) -> Text:
        w = self.size.width
        h = self.size.height
        t = Text(overflow="fold")

        if w < 6 or h < 3:
            return t

        margin   = 2
        label_w  = 13          # space for "$99,999.00"
        char_w   = max(w - margin - label_w, 4)
        char_h   = h
        px_cols  = char_w * 2
        px_rows  = char_h * 4

        data   = self.prices
        target = self.target

        if not data:
            for _ in range(max(h // 2 - 1, 0)):
                t.append("\n")
            t.append(" " * margin + "No BTC data yet…", style="dim")
            return t

        prices_only = [p for _, p in data]
        p_min = min(prices_only)
        p_max = max(prices_only)
        if target:
            p_min = min(p_min, target)
            p_max = max(p_max, target)

        pad   = max(1.0, (p_max - p_min) * 0.08) if p_min == p_max else (p_max - p_min) * 0.05
        p_min -= pad
        p_max += pad
        rng   = p_max - p_min

        def to_row(price: float) -> int:
            return int((p_max - price) / rng * (px_rows - 1))

        # Build pixel grid
        grid = [[False] * px_cols for _ in range(px_rows)]
        n = len(data)
        for i, (_, price) in enumerate(data):
            col = int(i / max(n - 1, 1) * (px_cols - 1))
            col = max(0, min(px_cols - 1, col))
            row = to_row(price)
            row = max(0, min(px_rows - 1, row))
            grid[row][col] = True
            # Interpolate vertically to previous point
            if i > 0:
                p_row = to_row(data[i - 1][1])
                p_col = int((i - 1) / max(n - 1, 1) * (px_cols - 1))
                steps = max(abs(row - p_row), 1)
                for s in range(steps + 1):
                    ir = max(0, min(px_rows - 1, p_row + (row - p_row) * s // steps))
                    ic = max(0, min(px_cols - 1, p_col + (col - p_col) * s // steps))
                    grid[ir][ic] = True

        target_char_row = to_row(target) // 4 if target else -1
        last_price      = prices_only[-1]
        line_style      = "green" if (not target or last_price >= target) else "red"

        for cr in range(char_h):
            t.append(" " * margin)
            for cc in range(char_w):
                code = 0x2800
                for dr in range(4):
                    for dc in range(2):
                        pr = cr * 4 + dr
                        pc = cc * 2 + dc
                        if pr < px_rows and pc < px_cols and grid[pr][pc]:
                            code |= self._DOTS[dr][dc]

                if code == 0x2800:
                    if cr == target_char_row and target:
                        t.append("╌", style="bold yellow")
                    else:
                        t.append(chr(0x2800))  # invisible filler
                else:
                    t.append(chr(code), style=line_style)

            # Right-side price labels
            if cr == 0:
                t.append(f"  {_fmt_usd(p_max)}", style="dim")
            elif cr == char_h - 1:
                t.append(f"  {_fmt_usd(p_min)}", style="dim")
            elif cr == target_char_row and target:
                t.append(f"  {_fmt_usd(target)}", style="yellow")

            t.append("\n")

        return t


class OrderBookPanel(Static):
    """Right panel: live order book with depth bars."""
    bids: reactive[List[Tuple[float, float]]] = reactive(list)
    asks: reactive[List[Tuple[float, float]]] = reactive(list)

    ROWS = 5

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
