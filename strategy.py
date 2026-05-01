"""Auto-trade strategy. Composed into BotEngine — no Textual dependencies."""
from __future__ import annotations

import asyncio
import math
import re
import time
from datetime import datetime
from typing import Optional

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


class StrategyMixin:
    """Auto-trade logic. Mixed into BotEngine.

    Reads state via `self.state` (an EngineState).
    Emits user-facing log lines via `self.log(source, msg, level)`.
    Emits trade activity via `self._emit_trade(...)`.
    Submits orders via `self._submit_order(...)` (synchronous; runs in `asyncio.to_thread`).
    """

    # ── Emit a trade event (used by buy/sell paths) ──────────────────────────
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

    # ── Auto-trade toggle / config / stop ────────────────────────────────────
    def toggle_auto(self) -> dict:
        self.state.auto.enabled = not self.state.auto.enabled
        if self.state.auto.enabled:
            self.log("auto", "Auto-trade ENABLED – watching acceleration…")
        else:
            self.log("auto", "Auto-trade DISABLED")
        return self._broadcast_auto_state()

    def set_auto_config(self, *, size: Optional[float], order_type: Optional[str]) -> dict:
        if size is not None and size > 0:
            self.state.auto.size = float(size)
        if order_type in ("FOK", "GTC"):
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

    # ── Hook called from Pyth tick ───────────────────────────────────────────
    def _on_price_tick(self, price: float, change_2s: float) -> None:
        if not self.state.auto.enabled or self.state.auto.busy or self.state.auto.signal_pending:
            return
        self.state.auto.signal_pending = True
        asyncio.ensure_future(self._check_main_signal(price, change_2s))

    # ── Main signal check (every Pyth tick ~400ms) ───────────────────────────
    async def _check_main_signal(self, btc_price: float, change_2s: float) -> None:
        self.state.auto.signal_pending = False
        THRESHOLD    = STRAT_MOMENTUM_THRESHOLD
        PRICE_CAP    = STRAT_PRICE_CAP
        PROFIT_TICKS = STRAT_PROFIT_TARGET

        m = self.state.market
        if not m or not CLOB_OK or not self._clob:
            return
        T = m.end_ts - time.time()
        if T <= 0 or T > 300:
            return

        if self.state.balance >= 0 and self.state.balance < 1.0:
            self._auto_stop(f"Insufficient balance: ${self.state.balance:.2f}")
            return

        size = self.state.auto.size if self.state.auto.size > 0 else AUTO_SIZE_DEFAULT

        if self.state.balance >= 0 and self.state.balance < size:
            self._auto_stop(f"Insufficient balance ${self.state.balance:.2f} < ${size:.2f}")
            return

        order_type = self.state.auto.order_type
        target = self.state.target_price

        up_ask  = min(self.state.up_asks.keys())  if self.state.up_asks  else 0.0
        up_bid  = max(self.state.up_bids.keys())  if self.state.up_bids  else 0.0
        dn_ask  = min(self.state.down_asks.keys()) if self.state.down_asks else 0.0
        dn_bid  = max(self.state.down_bids.keys()) if self.state.down_bids else 0.0

        # ── Exit checks (T > 30s only, always before entry/delta) ────────────
        if T > STRAT_IDLE_BELOW_SECS:
            holding_up = self.state.auto.holding_up
            if holding_up and up_bid:
                momentum_exit = (change_2s < -THRESHOLD and up_bid > holding_up.entry_price)
                profit_exit   = (up_bid - holding_up.entry_price) >= PROFIT_TICKS
                if momentum_exit or profit_exit:
                    reason = "ProfitTarget" if profit_exit else "MomRev"
                    await self._place_sell(
                        "UP", m.up_token, up_bid, holding_up.shares, order_type, reason,
                    )
            holding_down = self.state.auto.holding_down
            if holding_down and dn_bid:
                momentum_exit = (change_2s > THRESHOLD and dn_bid > holding_down.entry_price)
                profit_exit   = (dn_bid - holding_down.entry_price) >= PROFIT_TICKS
                if momentum_exit or profit_exit:
                    reason = "ProfitTarget" if profit_exit else "MomRev"
                    await self._place_sell(
                        "DOWN", m.down_token, dn_bid, holding_down.shares, order_type, reason,
                    )

        if btc_price <= 0:
            return

        # ── High-priority Δ ≥ STRAT_DELTA_THRESHOLD ─────────────────────────
        if target and self.state.auto.buy_count < 3:
            delta = btc_price - target
            if delta > STRAT_DELTA_THRESHOLD and not self.state.auto.holding_up and up_ask:
                await self._place_buy(
                    "UP", m.up_token, up_ask, size, order_type, f"Delta+{STRAT_DELTA_THRESHOLD:.0f}",
                )
                return
            if delta < -STRAT_DELTA_THRESHOLD and not self.state.auto.holding_down and dn_ask:
                await self._place_buy(
                    "DOWN", m.down_token, dn_ask, size, order_type, f"Delta-{STRAT_DELTA_THRESHOLD:.0f}",
                )
                return

        # ── Last-10s rule ────────────────────────────────────────────────────
        if T <= STRAT_LAST_WINDOW_SECS:
            if not target or btc_price <= 0:
                return
            if btc_price > target:
                if (not self.state.auto.holding_up
                        and up_ask and up_ask > STRAT_LAST_WINDOW_PRICE):
                    await self._place_buy(
                        "UP", m.up_token, up_ask, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s",
                    )
            elif btc_price < target:
                if (not self.state.auto.holding_down
                        and dn_ask and dn_ask > STRAT_LAST_WINDOW_PRICE):
                    await self._place_buy(
                        "DOWN", m.down_token, dn_ask, size, order_type, f"Last{STRAT_LAST_WINDOW_SECS:.0f}s",
                    )
            return

        # ── Idle zone: 10s < T < 30s ─────────────────────────────────────────
        if T < STRAT_IDLE_BELOW_SECS:
            return

        # ── Momentum entries ─────────────────────────────────────────────────
        if self.state.auto.buy_count >= 3 or not target:
            return

        if (btc_price > target and change_2s > THRESHOLD
                and not self.state.auto.holding_up
                and up_ask and up_ask <= PRICE_CAP):
            await self._place_buy("UP", m.up_token, up_ask, size, order_type, "Accel")
        elif (btc_price < target and change_2s < -THRESHOLD
                and not self.state.auto.holding_down
                and dn_ask and dn_ask <= PRICE_CAP):
            await self._place_buy("DOWN", m.down_token, dn_ask, size, order_type, "Accel")

    # ── Place buy ────────────────────────────────────────────────────────────
    async def _place_buy(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, label: str,
    ) -> None:
        self.state.auto.busy = True
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        bp  = self.state.btc_price
        tgt = self.state.target_price
        if tgt and bp:
            if direction == "UP" and bp <= tgt:
                self.log("auto", f"▷ BUY UP skipped — BTC ${bp:,.2f} not above target ${tgt:,.2f} [{label}]")
                self.state.auto.busy = False
                return
            if direction == "DOWN" and bp >= tgt:
                self.log("auto", f"▷ BUY DOWN skipped — BTC ${bp:,.2f} not below target ${tgt:,.2f} [{label}]")
                self.state.auto.busy = False
                return

        ask_book = self.state.up_asks if direction == "UP" else self.state.down_asks
        available_usdc = sum(p * s for p, s in ask_book.items()) if ask_book else 0.0
        actual_size = min(size, available_usdc)

        if actual_size < 1.0:
            self.log("auto", f"▷ BUY {direction} skipped — ask liquidity ${available_usdc:.2f} < $1")
            self.state.auto.busy = False
            return

        self.log(
            "auto",
            f"▶ BUY {direction} [{label}] @ {token_price:.3f} size=${actual_size:.2f} T={T}s"
            + (f" (capped from ${size:.2f}, liq=${available_usdc:.2f})" if actual_size < size else "")
        )
        self._emit_trade(
            action="buy", direction=direction, reason=label,
            price=token_price, size=actual_size, status="submitted",
        )
        price_arg: Optional[float] = None
        if order_type == "GTC":
            price_arg = min(ask_book.keys()) if ask_book else token_price
        self.log_trade(
            f"→ BUY {direction}  @ {token_price:.3f}  size=${actual_size:.2f}  "
            f"liq=${available_usdc:.2f}  T={T}s  [{label}]"
        )
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
            )
            if ok:
                shares = round(actual_size / token_price, 6) if token_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                from engine import Holding
                holding = Holding(
                    direction=direction, token=token_id,
                    entry_price=token_price, shares=shares, ts=ts_now,
                )
                if direction == "UP":
                    self.state.auto.holding_up = holding
                else:
                    self.state.auto.holding_down = holding
                self.state.auto.buy_count += 1
                self._broadcast_auto_state()
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=token_price, size=actual_size, status="failed", error=err,
                )
        finally:
            self.state.auto.busy = False

    # ── Place sell ───────────────────────────────────────────────────────────
    async def _place_sell(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, reason: str = "",
    ) -> None:
        self.state.auto.busy = True
        size = self._cap_sell_shares(token_id, size)
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        holding = (self.state.auto.holding_up if direction == "UP"
                   else self.state.auto.holding_down)
        entry = holding.entry_price if holding else 0.0
        pnl = (token_price - entry) * size
        self.log(
            "auto",
            f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f}"
            f"  PnL≈${pnl:+.2f}  T={T}s"
        )
        self._emit_trade(
            action="sell", direction=direction, reason=reason,
            price=token_price, size=size, status="submitted",
        )
        price_arg: Optional[float] = None
        if order_type == "GTC":
            book = self.state.up_bids if direction == "UP" else self.state.down_bids
            price_arg = max(book.keys()) if book else token_price
        self.log_trade(
            f"→ SELL {direction}  entry={entry:.3f}  sell={token_price:.3f}  "
            f"PnL≈${pnl:+.2f}  T={T}s"
        )
        try:
            ok, err = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
            )
            if ok:
                if direction == "UP":
                    self.state.auto.holding_up = None
                else:
                    self.state.auto.holding_down = None
                if not self.state.auto.holding_up and not self.state.auto.holding_down:
                    self.state.auto.buy_count = 0
                self._broadcast_auto_state()
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="confirmed",
                )
            else:
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=token_price, size=size, status="failed", error=err,
                )
        finally:
            self.state.auto.busy = False

    # ── Conditional balance helpers ──────────────────────────────────────────
    def _conditional_balance_shares(self, token_id: str) -> Optional[float]:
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

    # ── Order submission (sync, runs in thread) — returns (ok, err_msg) ──────
    def _submit_order(
        self, token_id: str, direction: str, order_type: str,
        price: Optional[float], size: float, side: str,
    ) -> tuple[bool, Optional[str]]:
        side_label = "BUY" if side == _BUY else "SELL"
        work_size  = size
        for attempt in range(2):
            try:
                amt = self._cap_sell_shares(token_id, work_size) if side == _SELL else work_size
                if side == _SELL and amt <= 0:
                    self.log("auto", f"✗ SELL {direction} FAILED: no spendable shares", level="error")
                    return False, "no spendable shares"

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
                    f"✓ {side_label} {direction} CONFIRMED  id={oid}  status={status}"
                    + (f"  filled={filled}" if filled else "")
                )
                self.log("auto", msg)
                sz_log = f"${amt:.2f}" if side == _BUY else f"{amt:.6f} sh"
                self.log_trade(
                    f"✓ {side_label} {direction}  size={sz_log}  price={price}  "
                    f"id={oid}  status={status}"
                )
                return True, None

            except Exception as e:
                raw = e.args[0] if e.args else e
                if hasattr(raw, "text"):
                    err = raw.text or str(raw)
                elif hasattr(raw, "content"):
                    err = raw.content.decode(errors="replace")
                else:
                    err = (getattr(e, "error", None) or getattr(e, "message", None)
                           or str(e) or repr(e))
                err = str(err).strip()
                self.log_trade(
                    f"✗ {side_label} {direction}  attempt={attempt+1}  size={work_size:.6f}  error={err}"
                )

                if side == _BUY and any(k in err.lower() for k in
                                        ("insufficient", "not enough", "balance", "allowance")):
                    self._auto_stop(f"Insufficient USDC – BUY {direction} ${work_size:.2f}: {err}")
                    return False, err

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
                return False, err

        return False, "exhausted attempts"
