from __future__ import annotations

import asyncio
import math
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

from rich.text import Text
from textual.widgets import Button, DataTable, Input, Label

from config import (
    AssetType,
    AUTO_SIZE_DEFAULT,
    BalanceAllowanceParams,
    CLOB_OK,
    MarketOrderArgs,
    OrderArgs,
    OrderType,
    OUTCOME_TOKEN_DECIMALS,
    STRAT_DELTA_THRESHOLD,
    STRAT_IDLE_BELOW_SECS,
    STRAT_LAST_WINDOW_PRICE,
    STRAT_LAST_WINDOW_SECS,
    STRAT_MOMENTUM_THRESHOLD,
    STRAT_MOMENTUM_WINDOW,
    STRAT_PRICE_CAP,
    STRAT_PROFIT_TARGET,
    _BUY,
    _SELL,
)
from widgets import MarketPanel, PriceBar


class StrategyMixin:
    """
    Auto-trade state and logic as a mixin for TerminalApp.
    Methods use self to access TerminalApp state and methods at runtime.
    """

    # ── Auto-trade state ──────────────────────────────────────────────────────
    _auto_enabled:        bool  = False
    _auto_size:           float = 5.0
    _auto_order_type:     str   = "FOK"  # "FOK" = market, "GTC" = limit
    _auto_order_busy:     bool  = False  # True while an order is in-flight
    _signal_pending:      bool  = False  # True while _check_main_signal is queued/running
    # 1-second momentum signal
    _prev_btc_price:      float = 0.0   # latest BTC price (for chart/reset use)
    # Open position tracking — per direction (can hold UP and DOWN simultaneously)
    _auto_pos_up:         bool  = False
    _auto_pos_up_price:   float = 0.0   # token buy price (entry)
    _auto_pos_up_token:   str   = ""    # token_id
    _auto_pos_up_shares:  float = 0.0   # shares held (= usdc_spent / entry_price)
    _auto_pos_up_ts:      str   = ""    # buy timestamp string for display
    _auto_pos_down:       bool  = False
    _auto_pos_down_price: float = 0.0
    _auto_pos_down_token: str   = ""
    _auto_pos_down_shares: float = 0.0
    _auto_pos_down_ts:    str   = ""
    _auto_buy_count:      int   = 0     # total buys since last full reset (max 3)

    # ── Auto-trade: toggle action & button ───────────────────────────────────
    def _toggle_auto(self) -> None:
        self._auto_enabled = not self._auto_enabled
        btn = self.query_one("#btn-auto", Button)
        if self._auto_enabled:
            btn.label = "◉  AUTO: ON"
            btn.add_class("-on")
            self._log("[green]Auto-trade ENABLED[/green] – watching acceleration…")
        else:
            btn.label = "◉  AUTO: OFF"
            btn.remove_class("-on")
            self._log("[yellow]Auto-trade DISABLED[/yellow]")

    # ── Auto-trade: stop helper ──────────────────────────────────────────────
    def _auto_stop(self, reason: str) -> None:
        self._auto_enabled = False
        self._auto_order_busy = False
        try:
            btn = self.query_one("#btn-auto", Button)
            btn.label = "◉  AUTO TRADE: OFF"
            btn.remove_class("-on")
            self.query_one("#auto-status", Label).update("[red]Stopped[/red]")
        except Exception:
            pass
        self._log(f"[bold red]⛔ AUTO STOPPED[/bold red] {reason}")

    # ── Main strategy signal check (called every Pyth tick ~400ms) ──────────
    async def _check_main_signal(self, btc_price: float, change_2s: float) -> None:
        """
        Main-strategy.md:
          T > 30s, share ≤ $0.85:
            BTC above target AND 2s-change > $1.5  → buy UP
            BTC below target AND 2s-change < -$1.5 → buy DOWN
          Exit UP:   2s-change < -$1.5 AND sell > entry   OR   sell > entry + $0.05
          Exit DOWN: 2s-change >  $1.5 AND sell > entry   OR   sell > entry + $0.05
          Last 10s: any share > $0.93 → buy that side only if BTC is on the correct
            side of target (above → UP only; below → DOWN only).
          Retry immediately on any failure.
        """
        self._signal_pending = False   # allow next tick to queue a new check
        THRESHOLD    = STRAT_MOMENTUM_THRESHOLD
        PRICE_CAP    = STRAT_PRICE_CAP
        PROFIT_TICKS = STRAT_PROFIT_TARGET

        m = self._market
        if not m:
            return
        if not CLOB_OK or not self._clob:
            return

        T = m.end_ts - time.time()
        if T <= 0 or T > 300:
            return

        bar = self.query_one("#price-bar", PriceBar)
        mp  = self.query_one("#market-panel", MarketPanel)

        # Balance guard
        if bar.balance >= 0 and bar.balance < 1.0:
            self._auto_stop(f"Insufficient balance: ${bar.balance:.2f}")
            return

        # Read configured size
        try:
            size_str = self.query_one("#auto-size", Input).value.strip()
            size = float(size_str) if size_str else AUTO_SIZE_DEFAULT
            if size <= 0:
                size = AUTO_SIZE_DEFAULT
        except Exception:
            size = AUTO_SIZE_DEFAULT
        self._auto_size = size

        if bar.balance >= 0 and bar.balance < size:
            self._auto_stop(f"Insufficient balance ${bar.balance:.2f} < ${size:.2f}")
            return

        order_type = self._auto_order_type
        target = bar.target_price

        # ── Exit checks (T > 30s only, always before entry/delta) ────────────
        if T > STRAT_IDLE_BELOW_SECS:
            if self._auto_pos_up:
                up_sell = mp.up_sell
                if up_sell:
                    momentum_exit = (change_2s < -THRESHOLD and up_sell > self._auto_pos_up_price)
                    profit_exit   = (up_sell - self._auto_pos_up_price) >= PROFIT_TICKS
                    if momentum_exit or profit_exit:
                        reason = "ProfitTarget" if profit_exit else "MomRev"
                        await self._place_sell("UP", m.up_token, up_sell,
                                               self._auto_pos_up_shares, order_type, reason)

            if self._auto_pos_down:
                down_sell = mp.down_sell
                if down_sell:
                    momentum_exit = (change_2s > THRESHOLD and down_sell > self._auto_pos_down_price)
                    profit_exit   = (down_sell - self._auto_pos_down_price) >= PROFIT_TICKS
                    if momentum_exit or profit_exit:
                        reason = "ProfitTarget" if profit_exit else "MomRev"
                        await self._place_sell("DOWN", m.down_token, down_sell,
                                               self._auto_pos_down_shares, order_type, reason)

        # No new buys without a live BTC price (avoids treating 0 as “below target”).
        if btc_price <= 0:
            return

        # ── High-priority: BTC > target+delta or < target-delta ─────────────
        # Fires regardless of time remaining or price cap
        if target and self._auto_buy_count < 3:
            delta = btc_price - target
            if delta > STRAT_DELTA_THRESHOLD and not self._auto_pos_up:
                up_buy = mp.up_buy
                if up_buy:
                    await self._place_buy("UP", m.up_token, up_buy, size, order_type, f"Delta+{STRAT_DELTA_THRESHOLD:.0f}")
                    return
            elif delta < -STRAT_DELTA_THRESHOLD and not self._auto_pos_down:
                down_buy = mp.down_buy
                if down_buy:
                    await self._place_buy("DOWN", m.down_token, down_buy, size, order_type, f"Delta-{STRAT_DELTA_THRESHOLD:.0f}")
                    return

        # ── Last 10s: buy side > $0.93 only if BTC is on the correct side of target
        # (same rule as Main-strategy.md: above target → UP only; below target → DOWN only)
        if T <= STRAT_LAST_WINDOW_SECS:
            if not target or btc_price <= 0:
                return
            up_buy   = mp.up_buy
            down_buy = mp.down_buy
            if btc_price > target:
                if not self._auto_pos_up and up_buy and up_buy > STRAT_LAST_WINDOW_PRICE:
                    await self._place_buy("UP", m.up_token, up_buy, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s")
            elif btc_price < target:
                if not self._auto_pos_down and down_buy and down_buy > STRAT_LAST_WINDOW_PRICE:
                    await self._place_buy("DOWN", m.down_token, down_buy, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s")
            return

        # ── Idle zone: 10s < T < 30s — no new entries ────────────────────────
        if T < STRAT_IDLE_BELOW_SECS:
            return

        # ── Entry (momentum, T > 30s) ─────────────────────────────────────────
        if self._auto_buy_count >= 3:
            return   # reached max buys before sell

        if not target:
            return

        if btc_price > target and change_2s > THRESHOLD and not self._auto_pos_up:
            up_buy = mp.up_buy
            if up_buy and up_buy <= PRICE_CAP:
                await self._place_buy("UP", m.up_token, up_buy, size, order_type, "Accel")

        elif btc_price < target and change_2s < -THRESHOLD and not self._auto_pos_down:
            down_buy = mp.down_buy
            if down_buy and down_buy <= PRICE_CAP:
                await self._place_buy("DOWN", m.down_token, down_buy, size, order_type, "Accel")

    # ── Auto-trade: place buy order ──────────────────────────────────────────
    async def _place_buy(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, label: str,
    ) -> None:
        self._auto_order_busy = True
        c = "green" if direction == "UP" else "red"
        m = self._market
        T = int(m.end_ts - time.time()) if m else 0

        # UP only when BTC > target; DOWN only when BTC < target (strict, matches Main-strategy.md)
        try:
            bar_pb = self.query_one("#price-bar", PriceBar)
            tgt = bar_pb.target_price
            bp = bar_pb.btc_price
            if tgt and bp:
                if direction == "UP" and bp <= tgt:
                    self._log(
                        f"[dim]▷ BUY UP skipped — BTC ${bp:,.2f} not above target ${tgt:,.2f}  [{label}][/dim]"
                    )
                    self._auto_order_busy = False
                    return
                if direction == "DOWN" and bp >= tgt:
                    self._log(
                        f"[dim]▷ BUY DOWN skipped — BTC ${bp:,.2f} not below target ${tgt:,.2f}  [{label}][/dim]"
                    )
                    self._auto_order_busy = False
                    return
        except Exception:
            pass

        # ── Liquidity check ──────────────────────────────────────────────────
        # Total USDC available on the ask side = sum(price × shares) across all levels
        ask_book = self._asks if direction == "UP" else self._down_asks
        available_usdc = sum(p * s for p, s in ask_book.items()) if ask_book else 0.0
        actual_size = min(size, available_usdc)

        if actual_size < 1.0:
            self._log(
                f"[dim]▷ BUY {direction} skipped — ask liquidity ${available_usdc:.2f} < $1[/dim]"
            )
            self._auto_order_busy = False
            return

        if actual_size < size:
            self._log(
                f"[bold {c}]▶ BUY {direction}[/bold {c}]  [{label}]"
                f"  @ {token_price:.3f}  size=${actual_size:.2f} (capped from ${size:.2f}, liq=${available_usdc:.2f})"
                f"  T={T}s"
            )
        else:
            self._log(
                f"[bold {c}]▶ BUY {direction}[/bold {c}]  [{label}]"
                f"  @ {token_price:.3f}  size=${actual_size:.2f}"
                f"  T={T}s"
            )

        price_arg: Optional[float] = None
        if order_type == "GTC":
            price_arg = min(ask_book.keys()) if ask_book else token_price
        self._log_trade(f"→ BUY {direction}  @ {token_price:.3f}  size=${actual_size:.2f}  liq=${available_usdc:.2f}  T={T}s  [{label}]")
        try:
            ok = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY
            )
            if ok:
                shares = round(actual_size / token_price, 6) if token_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                if direction == "UP":
                    self._auto_pos_up         = True
                    self._auto_pos_up_price   = token_price
                    self._auto_pos_up_token   = token_id
                    self._auto_pos_up_shares  = shares
                    self._auto_pos_up_ts      = ts_now
                else:
                    self._auto_pos_down         = True
                    self._auto_pos_down_price   = token_price
                    self._auto_pos_down_token   = token_id
                    self._auto_pos_down_shares  = shares
                    self._auto_pos_down_ts      = ts_now
                self._auto_buy_count += 1
                self._show_bot_position()
        finally:
            self._auto_order_busy = False

    # ── Auto-trade: place sell order ─────────────────────────────────────────
    async def _place_sell(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, reason: str = "",
    ) -> None:
        self._auto_order_busy = True
        # Share count from BUY is estimated (USDC / price); CLOB balance is often lower
        # (fees / rounding). Final cap happens again in _submit_order via balance API.
        size = self._cap_sell_shares(token_id, size)
        c = "green" if direction == "UP" else "red"
        m = self._market
        T = int(m.end_ts - time.time()) if m else 0
        entry = self._auto_pos_up_price if direction == "UP" else self._auto_pos_down_price
        pnl = (token_price - entry) * size
        self._log(
            f"[bold {c}]◀ SELL {direction}[/bold {c}]"
            + (f"  [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f}"
            f"  PnL≈${pnl:+.2f}  T={T}s"
        )
        price_arg: Optional[float] = None
        if order_type == "GTC":
            book = self._bids if direction == "UP" else self._down_bids
            price_arg = max(book.keys()) if book else token_price
        self._log_trade(f"→ SELL {direction}  entry={entry:.3f}  sell={token_price:.3f}  PnL≈${pnl:+.2f}  T={T}s")
        try:
            ok = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL
            )
            if ok:
                if direction == "UP":
                    self._auto_pos_up         = False
                    self._auto_pos_up_price   = 0.0
                    self._auto_pos_up_token   = ""
                    self._auto_pos_up_shares  = 0.0
                    self._auto_pos_up_ts      = ""
                else:
                    self._auto_pos_down         = False
                    self._auto_pos_down_price   = 0.0
                    self._auto_pos_down_token   = ""
                    self._auto_pos_down_shares  = 0.0
                    self._auto_pos_down_ts      = ""
                # Reset buy count only when both positions are cleared
                if not self._auto_pos_up and not self._auto_pos_down:
                    self._auto_buy_count = 0
                self._show_bot_position()
        finally:
            self._auto_order_busy = False

    # ── Immediate position display (no API wait) ──────────────────────────────
    def _show_bot_position(self) -> None:
        """
        Inject the bot's tracked positions directly into both the positions table
        and the open orders table, so they appear instantly after a fill without
        waiting for the 10-second API poll.
        """
        try:
            mp = self.query_one("#market-panel", MarketPanel)
            holdings = (
                ("UP",   self._auto_pos_up,   self._auto_pos_up_price,
                 self._auto_pos_up_shares, self._auto_pos_up_ts),
                ("DOWN", self._auto_pos_down, self._auto_pos_down_price,
                 self._auto_pos_down_shares, self._auto_pos_down_ts),
            )

            # ── Positions table (#tbl-pos) ────────────────────────────────────
            tbl_pos = self.query_one("#tbl-pos", DataTable)
            tbl_pos.clear()
            for direction, held, entry, shares, _ in holdings:
                if not held:
                    continue
                cur_price = (mp.up_sell if direction == "UP" else mp.down_sell) or entry
                pnl       = shares * (cur_price - entry)
                pnl_pct   = ((cur_price / entry) - 1) * 100 if entry else 0.0
                color     = "green" if pnl >= 0 else "red"
                tbl_pos.add_row(
                    Text(datetime.now().strftime("%m-%d %H:%M"), style="dim"),
                    Text(direction, style=f"bold {'green' if direction == 'UP' else 'red'}"),
                    f"{shares:.4f}",
                    f"{entry:.4f}",
                    f"{cur_price:.4f}",
                    Text(f"{pnl:+.2f}", style=color),
                    Text(f"{pnl_pct:+.1f}%", style=color),
                )

            # ── Open orders table (#tbl-ord) — show bot holdings ─────────────
            tbl_ord = self.query_one("#tbl-ord", DataTable)
            tbl_ord.clear()
            for direction, held, entry, shares, ts in holdings:
                if not held:
                    continue
                c = "green" if direction == "UP" else "red"
                tbl_ord.add_row(
                    Text(ts or "—", style="dim"),
                    Text(direction, style=f"bold {c}"),
                    Text("BUY", style="green"),
                    f"{entry:.4f}",
                    f"{shares:.4f}",
                    f"{shares:.4f}",   # FOK fills fully
                    Text("HOLDING", style="bold yellow"),
                )
        except Exception:
            pass

    # ── Daily trade log file ─────────────────────────────────────────────────
    def _log_trade(self, msg: str) -> None:
        """Append a plain-text line to logs/YYYY-MM-DD.log (strips Rich markup)."""
        try:
            log_dir = Path("logs")
            log_dir.mkdir(exist_ok=True)
            date_str = datetime.now().strftime("%Y-%m-%d")
            log_path = log_dir / f"{date_str}.log"
            clean = re.sub(r"\[/?[^\[\]]*\]", "", msg)   # strip Rich tags
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            with open(log_path, "a", encoding="utf-8") as f:
                f.write(f"{ts}  {clean}\n")
        except Exception:
            pass

    def _conditional_balance_shares(self, token_id: str) -> Optional[float]:
        """CLOB-reported conditional token balance in human shares (not raw units)."""
        if not self._clob or not CLOB_OK or AssetType is None or BalanceAllowanceParams is None:
            return None
        try:
            r = self._clob.get_balance_allowance(
                BalanceAllowanceParams(
                    asset_type=AssetType.CONDITIONAL,
                    token_id=token_id,
                )
            )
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
        """Cap sell size so it does not exceed on-chain conditional balance."""
        tracked_shares = max(0.0, float(tracked_shares))
        on_chain = self._conditional_balance_shares(token_id)
        if on_chain is not None and on_chain > 0:
            cap = min(tracked_shares, on_chain * 0.998)
        else:
            cap = tracked_shares * 0.99
        cap = math.floor(max(0.0, cap) * 1_000_000) / 1_000_000
        return cap

    @staticmethod
    def _parse_raw_balance_from_clob_error(err: str) -> Optional[int]:
        m = re.search(r"balance:\s*(\d+)", err, re.I)
        return int(m.group(1)) if m else None

    # ── Order submission (sync, runs in thread) — retries once, returns True on success
    def _submit_order(
        self,
        token_id: str,
        direction: str,
        order_type: str,
        price: Optional[float],
        size: float,
        side: str,
    ) -> bool:
        side_label = "BUY" if side == _BUY else "SELL"
        work_size = size
        for attempt in range(2):  # second attempt after SELL size fix / transient errors
            try:
                amt = self._cap_sell_shares(token_id, work_size) if side == _SELL else work_size
                if side == _SELL and amt <= 0:
                    self.call_from_thread(
                        self._log,
                        f"[bold red]✗ SELL {direction} FAILED[/bold red]: no spendable shares (balance 0 or below min)",
                    )
                    return False

                if order_type == "FOK":
                    order = self._clob.create_market_order(MarketOrderArgs(
                        token_id=token_id, amount=amt, side=side,
                    ))
                    resp = self._clob.post_order(order, OrderType.FOK)
                else:
                    order = self._clob.create_order(OrderArgs(
                        token_id=token_id, price=price, size=amt, side=side,
                    ))
                    resp = self._clob.post_order(order, OrderType.GTC)

                oid    = (resp.get("orderID", "") or "")[:16] if isinstance(resp, dict) else ""
                status = resp.get("status", "")               if isinstance(resp, dict) else str(resp)
                filled = resp.get("size_matched", "")         if isinstance(resp, dict) else ""
                msg = (
                    f"[bold green]✓ {side_label} {direction} CONFIRMED[/bold green]"
                    f"  id={oid}  status={status}"
                    + (f"  filled={filled}" if filled else "")
                )
                self.call_from_thread(self._log, msg)
                sz_log = f"${amt:.2f}" if side == _BUY else f"{amt:.6f} sh"
                self._log_trade(
                    f"✓ {side_label} {direction}  size={sz_log}  price={price}  id={oid}  status={status}"
                )
                return True

            except Exception as e:
                # Extract real body from PolyApiException (args[0] is often an httpx Response)
                raw = e.args[0] if e.args else e
                if hasattr(raw, "text"):
                    err = raw.text or str(raw)
                elif hasattr(raw, "content"):
                    err = raw.content.decode(errors="replace")
                else:
                    err = (getattr(e, "error", None)
                           or getattr(e, "message", None)
                           or str(e)
                           or repr(e))
                err = str(err).strip()

                self._log_trade(
                    f"✗ {side_label} {direction}  attempt={attempt+1}  size={work_size:.6f}  error={err}"
                )

                # Only stop auto-trade on BUY side USDC balance errors.
                if side == _BUY and any(
                    k in err.lower() for k in ("insufficient", "not enough", "balance", "allowance")
                ):
                    self.call_from_thread(
                        self._auto_stop,
                        f"Insufficient USDC – BUY {direction} ${work_size:.2f}: {err}",
                    )
                    return False

                # SELL: exchange reports exact raw balance in error — retry once with that cap.
                if side == _SELL and attempt == 0:
                    raw_bal = self._parse_raw_balance_from_clob_error(err)
                    if raw_bal is not None and raw_bal > 0:
                        work_size = (raw_bal / (10**OUTCOME_TOKEN_DECIMALS)) * 0.998
                        work_size = math.floor(work_size * 1_000_000) / 1_000_000
                        self.call_from_thread(
                            self._log,
                            "[yellow]↻ Retrying SELL[/yellow] [dim](size capped to CLOB-reported balance)[/dim]",
                        )
                        continue

                if attempt == 0:
                    self.call_from_thread(
                        self._log,
                        f"[yellow]↻ Retrying {side_label} {direction}…[/yellow] [dim]{err[:160]}[/dim]",
                    )
                    continue

                self.call_from_thread(
                    self._log,
                    f"[bold red]✗ {side_label} {direction} FAILED[/bold red]: {err}",
                )
                return False

        return False
