"""Auto-trade strategy. Composed into BotEngine — no Textual dependencies."""
from __future__ import annotations

import asyncio
import math
import random
import re
import time
from datetime import datetime
from typing import Optional

from config import (
    AssetType,
    BalanceAllowanceParams,
    CLOB_OK,
    MarketOrderArgs,
    OrderArgs,
    OrderType,
    OUTCOME_TOKEN_DECIMALS,
    STRAT_AUTO_SIZE_BASE,
    STRAT_SIZE_T2_EDGE, STRAT_SIZE_T2_USD,
    STRAT_SIZE_T3_EDGE, STRAT_SIZE_T3_USD,
    STRAT_SIZE_T4_EDGE, STRAT_SIZE_T4_USD,
    STRAT_SIZE_FAIR_MAX,
    STRAT_POST_SL_COOLDOWN_SEC,
    STRAT_SPIKE_THRESHOLD,
    STRAT_DEEP_ITM_THRESHOLD,
    STRAT_MIN_EDGE,
    STRAT_MAX_ENTRY_PRICE,
    STRAT_MAX_INTRA_SPREAD,
    STRAT_MIN_BOOK_DEPTH,
    STRAT_SIGMA_CEIL,
    STRAT_SIGMA_FALLBACK,
    STRAT_SIGMA_FLOOR,
    STRAT_SIGMA_LOOKBACK_SEC,
    STRAT_SL_PER_SHARE,
    STRAT_TP_PER_SHARE,
    STRAT_T_ENTRY_MAX,
    STRAT_T_ENTRY_MIN,
    STRAT_T_TIMEOUT_EXIT,
    _BUY,
    _SELL,
)

from strategy_pricing import compute_fair, compute_sigma
from strategy_signals import (
    EntryGates, ExitGates,
    should_enter, should_exit,
)
from strategy_sizing import SizeTiers, compute_size
from strategy_spike import should_spike_enter

SIZE_TIERS = SizeTiers(
    base=STRAT_AUTO_SIZE_BASE,
    t2_edge=STRAT_SIZE_T2_EDGE, t2_usd=STRAT_SIZE_T2_USD,
    t3_edge=STRAT_SIZE_T3_EDGE, t3_usd=STRAT_SIZE_T3_USD,
    t4_edge=STRAT_SIZE_T4_EDGE, t4_usd=STRAT_SIZE_T4_USD,
    fair_max=STRAT_SIZE_FAIR_MAX,
)


class StrategyMixin:
    """Auto-trade logic. Mixed into BotEngine.

    Reads state via `self.state` (an EngineState).
    Emits user-facing log lines via `self.log(source, msg, level)`.
    Emits trade activity via `self._emit_trade(...)`.
    Submits orders via `self._submit_order(...)` (synchronous; runs in `asyncio.to_thread`).
    """

    # Injection point for tests: monkeypatch to a deterministic value.
    _paper_rng = staticmethod(random.random)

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

    # ── Paper-mode book-walking fill simulator ───────────────────────────────
    def _simulate_paper_fill(
        self, *, side: str, direction: str,
        requested_usd: Optional[float], requested_shares: Optional[float],
    ) -> tuple[bool, Optional[str], float]:
        """Walk the visible book to estimate a realistic FOK fill.

        Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure.

        BUY: walks ask book ascending; consume until consumed_usd >= requested_usd.
        SELL: walks bid book descending; consume until consumed_shares >= requested_shares.

        Failure modes (all return ok=False):
          - "no_liq"           — book is empty
          - "insufficient_liq" — cumulative liquidity at any price < requested
        """
        if side == _BUY:
            book = self.state.up_asks if direction == "UP" else self.state.down_asks
            levels = sorted(book.items(), key=lambda kv: kv[0])             # asks ascending
            if not levels:
                return False, "no_liq", 0.0
            if requested_usd is None:
                raise ValueError("BUY requires requested_usd")
            target_usd = float(requested_usd)
            consumed_usd, consumed_shares = 0.0, 0.0
            for price, shares_at_level in levels:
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
                return False, "insufficient_liq", 0.0
            avg_price = consumed_usd / consumed_shares if consumed_shares > 0 else 0.0
            return True, None, avg_price

        # SELL
        book = self.state.up_bids if direction == "UP" else self.state.down_bids
        levels = sorted(book.items(), key=lambda kv: kv[0], reverse=True)   # bids descending
        if not levels:
            return False, "no_liq", 0.0
        if requested_shares is None:
            raise ValueError("SELL requires requested_shares")
        target_shares = float(requested_shares)
        consumed_usd, consumed_shares = 0.0, 0.0
        for price, shares_at_level in levels:
            remaining_shares = target_shares - consumed_shares
            if remaining_shares <= shares_at_level:
                consumed_shares += remaining_shares
                consumed_usd += remaining_shares * price
                break
            consumed_shares += shares_at_level
            consumed_usd += shares_at_level * price
        else:
            return False, "insufficient_liq", 0.0
        avg_price = consumed_usd / consumed_shares if consumed_shares > 0 else 0.0
        return True, None, avg_price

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
        """Strategy v2: fair-value latency scalper + spike fast-path. Per-tick orchestrator."""
        self.state.auto.signal_pending = False
        # INVARIANT: Do not introduce awaits between this line and the
        # _place_buy/_place_sell calls below. The busy/signal_pending
        # interlock relies on the orchestrator being synchronous up to
        # the point where _place_* sets auto.busy = True.

        if not self.state.auto.enabled:
            return
        if not CLOB_OK:
            return
        if not self._preflight_ok():
            return

        m = self.state.market
        T = m.end_ts - time.time()
        if T <= 0:
            return

        # ── 1. Compute σ and fair values ────────────────────────────────
        now = time.time()
        sigma = compute_sigma(
            self.state.spot_history,
            lookback_secs=STRAT_SIGMA_LOOKBACK_SEC,
            now=now,
            fallback=STRAT_SIGMA_FALLBACK,
            floor=STRAT_SIGMA_FLOOR,
            ceil=STRAT_SIGMA_CEIL,
        )
        fair_up = compute_fair(btc_price, self.state.target_price, T, sigma)
        fair_dn = 1.0 - fair_up
        self.state.auto.sigma_per_sec = sigma
        self.state.auto.last_fair_up  = fair_up
        self.state.auto.last_fair_dn  = fair_dn

        # ── 2. Check exits FIRST (one action per tick) ───────────────────
        exit_gates = ExitGates(
            tp_per_share=STRAT_TP_PER_SHARE,
            sl_per_share=STRAT_SL_PER_SHARE,
            deep_itm_threshold=STRAT_DEEP_ITM_THRESHOLD,
            t_timeout_exit=STRAT_T_TIMEOUT_EXIT,
        )
        for holding, top_bid in self._iter_holdings_with_bids():
            decision = should_exit(
                entry_price=holding.entry_price,
                top_bid=top_bid,
                T=T,
                gates=exit_gates,
            )
            if decision is not None:
                await self._place_sell(
                    holding.direction, holding.token,
                    decision.sell_price, holding.shares,
                    "FOK", decision.reason,
                )
                return

        # ── 3. Risk gates ────────────────────────────────────────────────
        if self._daily_pnl.killed():
            self._auto_stop(f"Daily kill -${self._daily_pnl.kill_threshold:.0f} hit")
            return
        if self._breaker.paused():
            return

        # ── 4. Spread / liquidity sanity ─────────────────────────────────
        if not self._book_sane():
            return

        # ── 4b. Spike-entry fast-path ────────────────────────────────────
        # When BTC moves rapidly (|change_2s| >= STRAT_SPIKE_THRESHOLD),
        # buy the in-the-money-after-spike side at top tier, skipping the
        # fair-value edge gate. Every other risk/sanity gate still applies.
        spike_side = should_spike_enter(
            change_2s=change_2s,
            btc_price=btc_price,
            target_price=self.state.target_price,
            threshold=STRAT_SPIKE_THRESHOLD,
        )
        if spike_side is not None:
            # Hedge-off + pyramid-off: skip if we'd double up or hedge.
            has_this = (self.state.auto.holding_up   if spike_side == "UP"
                        else self.state.auto.holding_down) is not None
            has_other = (self.state.auto.holding_down if spike_side == "UP"
                         else self.state.auto.holding_up) is not None
            if has_this or has_other:
                return
            # Same post-SL cooldown gate as fair-value path.
            if not self._post_sl_cooldown_ok(spike_side, STRAT_POST_SL_COOLDOWN_SEC):
                return
            # Same T window, max-entry-price, and book-depth gates as fair-value path.
            if T < STRAT_T_ENTRY_MIN or T > STRAT_T_ENTRY_MAX:
                return
            ask, depth = self._top_ask_with_depth(spike_side)
            if ask <= 0.0 or ask > STRAT_MAX_ENTRY_PRICE:
                return
            if depth < STRAT_MIN_BOOK_DEPTH:
                return
            if not self._intra_side_spread_ok(spike_side, STRAT_MAX_INTRA_SPREAD):
                return
            token_id = m.up_token if spike_side == "UP" else m.down_token
            label = f"SPIKE{change_2s:+.1f} x ${STRAT_SIZE_T4_USD:.2f}"
            await self._place_buy(
                spike_side, token_id, ask, STRAT_SIZE_T4_USD, "FOK", label,
            )
            return

        # ── 5. Compute edges; pick best side ─────────────────────────────
        up_ask, up_depth = self._top_ask_with_depth("UP")
        dn_ask, dn_depth = self._top_ask_with_depth("DOWN")
        entry_gates = EntryGates(
            min_edge=STRAT_MIN_EDGE,
            max_entry_price=STRAT_MAX_ENTRY_PRICE,
            min_book_depth=STRAT_MIN_BOOK_DEPTH,
            t_entry_min=STRAT_T_ENTRY_MIN,
            t_entry_max=STRAT_T_ENTRY_MAX,
        )

        # Directional gate: only consider the side currently in-the-money.
        # Mirrors the safety-skip in _place_buy so we don't pick a side
        # that would just be rejected downstream (the previous behavior
        # spammed "BUY UP skipped" on every tick when BTC < target without
        # ever trying DOWN). When target_price is 0 we have no reference
        # point yet — skip both sides this tick.
        bp  = btc_price
        tgt = self.state.target_price
        up_dir_ok = (tgt > 0 and bp > tgt)
        dn_dir_ok = (tgt > 0 and bp < tgt)

        candidates: list[tuple[str, float, float, str]] = []
        if up_dir_ok and self._post_sl_cooldown_ok("UP", STRAT_POST_SL_COOLDOWN_SEC) \
                     and self._intra_side_spread_ok("UP", STRAT_MAX_INTRA_SPREAD) \
                     and should_enter(
            fair=fair_up, ask=up_ask, depth_usd=up_depth, T=T,
            has_this_side=self.state.auto.holding_up is not None,
            has_other_side=self.state.auto.holding_down is not None,
            gates=entry_gates,
        ):
            candidates.append(("UP", fair_up - up_ask, up_ask, m.up_token))

        if dn_dir_ok and self._post_sl_cooldown_ok("DOWN", STRAT_POST_SL_COOLDOWN_SEC) \
                     and self._intra_side_spread_ok("DOWN", STRAT_MAX_INTRA_SPREAD) \
                     and should_enter(
            fair=fair_dn, ask=dn_ask, depth_usd=dn_depth, T=T,
            has_this_side=self.state.auto.holding_down is not None,
            has_other_side=self.state.auto.holding_up is not None,
            gates=entry_gates,
        ):
            candidates.append(("DOWN", fair_dn - dn_ask, dn_ask, m.down_token))

        if not candidates:
            return

        # ── 6. Pick highest-edge side, size by confidence, and enter ─────
        side, edge, ask, token_id = max(candidates, key=lambda c: c[1])
        fair = fair_up if side == "UP" else fair_dn
        size = compute_size(edge=edge, fair=fair, tiers=SIZE_TIERS)
        label = f"FV+{edge*100:.1f}c x ${size:.2f}"
        await self._place_buy(
            side, token_id, ask, size, "FOK", label,
        )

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
        if tgt and bp:                          # TODO: Check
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
            ok, err, fill_price = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, actual_size, _BUY,
            )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                shares = round(actual_size / effective_price, 6) if effective_price else 0.0
                ts_now = datetime.now().strftime("%m-%d %H:%M")
                from engine import Holding
                holding = Holding(
                    direction=direction, token=token_id,
                    entry_price=effective_price, shares=shares, ts=ts_now,
                )
                if direction == "UP":
                    self.state.auto.holding_up = holding
                else:
                    self.state.auto.holding_down = holding
                self.state.auto.buy_count += 1
                self._broadcast_auto_state()
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=effective_price, size=actual_size, status="confirmed",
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
            ok, err, fill_price = await asyncio.to_thread(
                self._submit_order, token_id, direction, order_type, price_arg, size, _SELL,
            )
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                # P&L accounting uses the actual realized fill, not the snapshot top-bid.
                pnl_usd = (effective_price - entry) * size
                self._daily_pnl.add(pnl_usd)
                self._breaker.on_close(pnl_usd)
                self.state.auto.realized_pnl_today = self._daily_pnl.realized
                self.state.auto.daily_killed       = self._daily_pnl.killed()

                # Record SL timestamp so the cooldown gate can block
                # next-tick re-entry on the same side.
                if reason == "SL":
                    self.state.auto.last_sl_ts[direction] = time.time()

                if direction == "UP":
                    self.state.auto.holding_up = None
                else:
                    self.state.auto.holding_down = None
                if not self.state.auto.holding_up and not self.state.auto.holding_down:
                    self.state.auto.buy_count = 0
                self._broadcast_auto_state()
                self._emit_trade(
                    action="sell", direction=direction, reason=reason,
                    price=effective_price, size=size, status="confirmed",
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
        from config import STRAT_PAPER_MODE
        tracked_shares = max(0.0, float(tracked_shares))
        if STRAT_PAPER_MODE:
            # Paper holdings have no on-chain reality, so the live-mode
            # safety margin (a 0.99/0.998 haircut against floating-point
            # drift) would just leak 1 % of P&L per round-trip. Return the
            # full tracked share count (floored to 6 decimal precision to
            # match Polymarket's outcome-token granularity).
            return math.floor(tracked_shares * 1_000_000) / 1_000_000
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

    # ── Order submission (sync, runs in thread) — returns (ok, err_msg, fill_price) ──────
    def _submit_order(
        self, token_id: str, direction: str, order_type: str,
        price: Optional[float], size: float, side: str,
    ) -> tuple[bool, Optional[str], float]:
        side_label = "BUY" if side == _BUY else "SELL"
        # ── Paper mode: book-walk simulation with optional latency reject ──
        from config import STRAT_PAPER_MODE, STRAT_PAPER_REJECT_PROB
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
            )
            if not ok:
                self.log("auto", f"📝 PAPER {side_label} {direction} FAILED — {err}")
                self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  FAILED ({err})")
                return False, err, 0.0

            self.log("auto", f"📝 PAPER {side_label} {direction} size={sz_log} avg_fill={avg_price:.4f}")
            self.log_trade(f"📝 PAPER {side_label} {direction}  size={sz_log}  avg_fill={avg_price:.4f}")
            return True, None, avg_price

        work_size  = size
        for attempt in range(2):
            try:
                amt = self._cap_sell_shares(token_id, work_size) if side == _SELL else work_size
                if side == _SELL and amt <= 0:
                    self.log("auto", f"✗ SELL {direction} FAILED: no spendable shares", level="error")
                    return False, "no spendable shares", 0.0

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
                return True, None, 0.0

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
