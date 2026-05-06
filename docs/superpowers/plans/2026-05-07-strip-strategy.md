# Strip strategy — keep monitor + manual rails — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove all strategy decision logic from the backend while preserving the monitor pipeline, manual-trade REST + paper-mode plumbing, and the WS/REST contract the existing frontend depends on.

**Architecture:** Delete the six `strategy*.py` modules. Migrate the manual-trade rails (`_place_buy`/`_place_sell`/`_submit_order`/`_simulate_paper_fill`/helpers + `toggle_auto`/`set_auto_config`/`_auto_stop`/`_broadcast_auto_state`) from `strategy.py` directly onto `BotEngine`. Drop the `StrategyMixin` inheritance, the per-tick orchestrator, the strategy decision helpers, the auto-tick worker, the `_daily_pnl`/`_breaker` risk state, the synthetic-settlement loop in `_on_market_rotation`, the `change_2s` calc in `_on_pyth_tick`, and the strategy-telemetry fields from `AutoState`. Trim the matching test files and delete obsolete strategy specs/plans.

**Tech Stack:** Python 3.13, `pytest-asyncio`, FastAPI, `py_clob_client`, `httpx`, `websockets`. No new dependencies.

---

## Working invariant

After each task's commit, `pytest` must be green and `python -c "import server"` must succeed. Each task leaves the repo in a runnable state.

## File map

**Deleted:**
- Source modules: `strategy.py`, `strategy_pricing.py`, `strategy_signals.py`, `strategy_sizing.py`, `strategy_spike.py`, `strategy_risk.py`
- Tests: `tests/test_strategy_pricing.py`, `tests/test_strategy_risk.py`, `tests/test_strategy_signals.py`, `tests/test_strategy_sizing.py`, `tests/test_strategy_spike.py`, `tests/test_post_sl_cooldown.py`, `tests/test_intra_spread.py`
- Specs/plans: `strategy.md`, `Strategy-current.md`, `docs/superpowers/plans/2026-05-03-fair-value-latency-scalper.md`, `docs/superpowers/specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md`, `docs/superpowers/plans/2026-05-05-dynamic-sizing-and-paper-fixes.md`, `docs/superpowers/specs/2026-05-05-spike-entry-design.md`, `docs/superpowers/plans/2026-05-05-spike-entry.md`, `docs/superpowers/specs/2026-05-06-tier1-fixes-design.md`, `docs/superpowers/plans/2026-05-06-tier1-fixes.md`

**Modified:**
- `engine.py` (large surgery — Task 7)
- `tests/test_engine_helpers.py` (trim to `_cap_sell_shares` tests only)
- `tests/test_market_rotation.py` (trim to `test_market_rotation_clears_state` only)
- `tests/test_engine_state.py` (drop one assertion line)
- `config.py` (drop strategy `STRAT_*` vars)
- `.env.example` (drop strategy `STRAT_*` lines)
- `CLAUDE.md` (rewrite architecture section)

**Untouched:** `server.py`, `api.py`, `models.py`, `tests/conftest.py`, `tests/test_paper_fill.py`, `tests/test_server_rest.py`, everything under `web/`.

---

### Task 1: Verify baseline tests pass

**Files:**
- None modified.

- [ ] **Step 1: Run the full test suite to capture a green baseline**

Run: `pytest -q`
Expected: all tests pass. Note the count for comparison after each later task. If anything is red at HEAD, stop and report — the rest of the plan assumes a green baseline.

- [ ] **Step 2: Verify the server module imports**

Run: `python -c "import server; print('ok')"`
Expected: prints `ok`. No import-time errors.

---

### Task 2: Delete obsolete strategy spec/plan docs

**Files:**
- Delete: `strategy.md`
- Delete: `Strategy-current.md`
- Delete: `docs/superpowers/plans/2026-05-03-fair-value-latency-scalper.md`
- Delete: `docs/superpowers/specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md`
- Delete: `docs/superpowers/plans/2026-05-05-dynamic-sizing-and-paper-fixes.md`
- Delete: `docs/superpowers/specs/2026-05-05-spike-entry-design.md`
- Delete: `docs/superpowers/plans/2026-05-05-spike-entry.md`
- Delete: `docs/superpowers/specs/2026-05-06-tier1-fixes-design.md`
- Delete: `docs/superpowers/plans/2026-05-06-tier1-fixes.md`

- [ ] **Step 1: Delete the nine docs**

Run (PowerShell, repo root):
```powershell
Remove-Item -Force strategy.md, Strategy-current.md, `
  docs/superpowers/plans/2026-05-03-fair-value-latency-scalper.md, `
  docs/superpowers/specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md, `
  docs/superpowers/plans/2026-05-05-dynamic-sizing-and-paper-fixes.md, `
  docs/superpowers/specs/2026-05-05-spike-entry-design.md, `
  docs/superpowers/plans/2026-05-05-spike-entry.md, `
  docs/superpowers/specs/2026-05-06-tier1-fixes-design.md, `
  docs/superpowers/plans/2026-05-06-tier1-fixes.md
```

`Strategy-current.md` is currently untracked; the others are tracked.

- [ ] **Step 2: Verify pytest still passes**

Run: `pytest -q`
Expected: same green count as Task 1 (no code paths touched).

- [ ] **Step 3: Commit**

```bash
git add -u strategy.md Strategy-current.md docs/superpowers
git commit -m "Delete obsolete strategy specs/plans"
```

(Use `git add -u` to record the deletions of tracked files; `Strategy-current.md` was untracked, nothing to record for it.)

---

### Task 3: Delete strategy-only test files

**Files:**
- Delete: `tests/test_strategy_pricing.py`
- Delete: `tests/test_strategy_risk.py`
- Delete: `tests/test_strategy_signals.py`
- Delete: `tests/test_strategy_sizing.py`
- Delete: `tests/test_strategy_spike.py`
- Delete: `tests/test_post_sl_cooldown.py`
- Delete: `tests/test_intra_spread.py`

- [ ] **Step 1: Delete the seven files**

Run (PowerShell):
```powershell
Remove-Item -Force tests/test_strategy_pricing.py, `
  tests/test_strategy_risk.py, `
  tests/test_strategy_signals.py, `
  tests/test_strategy_sizing.py, `
  tests/test_strategy_spike.py, `
  tests/test_post_sl_cooldown.py, `
  tests/test_intra_spread.py
```

- [ ] **Step 2: Verify pytest still passes (with reduced count)**

Run: `pytest -q`
Expected: green; total test count drops by however many were in the seven deleted files (`test_paper_fill.py`, `test_engine_state.py`, `test_engine_helpers.py`, `test_market_rotation.py`, `test_server_rest.py` remain).

- [ ] **Step 3: Commit**

```bash
git add -u tests/
git commit -m "Delete strategy-only test files"
```

---

### Task 4: Trim test_engine_helpers.py to keep only _cap_sell_shares tests

**Files:**
- Modify: `tests/test_engine_helpers.py`

The current file has 15 tests against strategy-decision helpers (`_preflight_ok`, `_top_ask_with_depth`, `_iter_holdings_with_bids`, `_book_sane`) plus 2 tests for `_cap_sell_shares` (which is part of the manual sell path and survives). Replace the entire file with a trimmed version that keeps only the two `_cap_sell_shares` tests.

- [ ] **Step 1: Replace `tests/test_engine_helpers.py` contents**

Write the full file content below to `tests/test_engine_helpers.py` (overwrite):

```python
import pytest

import config
from engine import BotEngine
from models import BtcMarket


def _make_engine_with_market(end_offset=200.0):
    import time as _time
    eng = BotEngine()
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-1234",
        condition_id="0xc",
        up_token="0xup",
        down_token="0xdown",
        end_ts=_time.time() + end_offset,
    )
    eng.state.target_price = 60_000.0
    eng.state.balance = 50.0
    eng._clob = object()       # truthy stand-in (no auth in test)
    return eng


def test_cap_sell_shares_paper_mode_no_haircut(monkeypatch):
    """Paper mode must NOT apply the 0.99/0.998 sell-shares haircut.

    The haircut is a live-mode safety margin against on-chain floating-point
    drift. Paper holdings have no on-chain reality, so applying it leaks 1%
    of P&L per round-trip.
    """
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", True)
    eng = _make_engine_with_market()
    capped = eng._cap_sell_shares("0xup", 10.20408)
    assert capped == pytest.approx(10.20408, abs=1e-6)


def test_cap_sell_shares_live_mode_keeps_haircut(monkeypatch):
    """Live mode without on-chain balance still applies the 0.99 haircut.

    Defends against floating-point drift when no CLOB-reported balance is
    available; flooring to 6 decimal places.
    """
    monkeypatch.setattr(config, "STRAT_PAPER_MODE", False)
    eng = _make_engine_with_market()
    capped = eng._cap_sell_shares("0xup", 10.0)
    assert capped == pytest.approx(9.9, abs=1e-6)
```

- [ ] **Step 2: Verify pytest still passes**

Run: `pytest tests/test_engine_helpers.py -v`
Expected: 2 tests pass (one paper, one live).

Run: `pytest -q`
Expected: full suite green; total count is 13 fewer than after Task 3.

- [ ] **Step 3: Commit**

```bash
git add tests/test_engine_helpers.py
git commit -m "Trim test_engine_helpers.py to _cap_sell_shares only"
```

---

### Task 5: Trim test_market_rotation.py to keep only clears_state test

**Files:**
- Modify: `tests/test_market_rotation.py`

Drop all 10 settlement tests. Keep only `test_market_rotation_clears_state`.

- [ ] **Step 1: Replace `tests/test_market_rotation.py` contents**

Write the full file content below to `tests/test_market_rotation.py` (overwrite):

```python
import pytest

from engine import BotEngine, Holding
from models import BtcMarket


def _make_market() -> BtcMarket:
    return BtcMarket(
        slug="btc-updown-5m-1234567890",
        condition_id="0xc",
        up_token="0xup", down_token="0xdown",
        end_ts=1234567890.0 + 300,
    )


@pytest.mark.asyncio
async def test_market_rotation_clears_state():
    eng = BotEngine()
    eng.state.up_bids[0.5]   = 100.0
    eng.state.up_asks[0.5]   = 100.0
    eng.state.down_bids[0.5] = 100.0
    eng.state.down_asks[0.5] = 100.0
    eng.state.target_price = 78000.0
    eng.state.btc_price    = 78000.0
    eng.state.spot_history.append((1.0, 78000.0))
    eng.state.auto.holding_up = Holding("UP", "0x1", 0.78, 12.0, "01-15 14:00")
    eng.state.auto.buy_count  = 2

    await eng._on_market_rotation(_make_market())

    assert eng.state.up_bids   == {}
    assert eng.state.up_asks   == {}
    assert eng.state.down_bids == {}
    assert eng.state.down_asks == {}
    assert eng.state.target_price == 0.0
    # spot_history is preserved so the chart stays continuous across rotations.
    assert eng.state.spot_history == [(1.0, 78000.0)]
    assert eng.state.auto.holding_up is None
    assert eng.state.auto.buy_count  == 0
```

- [ ] **Step 2: Verify pytest passes**

Run: `pytest tests/test_market_rotation.py -v`
Expected: 1 test passes.

Run: `pytest -q`
Expected: full suite green.

- [ ] **Step 3: Commit**

```bash
git add tests/test_market_rotation.py
git commit -m "Trim test_market_rotation.py to clears_state only"
```

---

### Task 6: Trim test_engine_state.py — drop signal_pending assertion

**Files:**
- Modify: `tests/test_engine_state.py`

The `signal_pending` field is being removed from `AutoState` in Task 7. Drop the test assertion now so we can delete the field cleanly later.

- [ ] **Step 1: Edit `tests/test_engine_state.py`**

Use Edit to remove this exact line from `tests/test_engine_state.py`:

```python
    assert a.signal_pending is False
```

(Leave a blank line if the surrounding spacing demands; the test should still pass with `a.signal_pending` either present-and-False or removed-from-class.)

- [ ] **Step 2: Verify pytest passes**

Run: `pytest tests/test_engine_state.py -v`
Expected: 3 tests pass.

- [ ] **Step 3: Commit**

```bash
git add tests/test_engine_state.py
git commit -m "Drop signal_pending assertion from test_engine_state"
```

---

### Task 7: Rewrite engine.py — migrate trade rails, remove strategy decision code

**Files:**
- Modify: `engine.py`

This task does the bulk of the surgery. It is one commit because the changes are interdependent (drop the `StrategyMixin` inheritance + delete its caller `_on_price_tick` + bring trade methods inline + drop `_daily_pnl`/`_breaker` + simplify `_on_market_rotation`). Each substep is a discrete edit; the final commit comes only after the whole task is green.

**Reference for substeps below:** the current `engine.py` is 1059 lines; the current `strategy.py` is 642 lines. Line numbers cited refer to the pre-edit state.

- [ ] **Step 1: Drop the `StrategyMixin` inheritance**

In `engine.py`, change the import block and the class declaration.

Edit — replace:
```python
from strategy import StrategyMixin
```
with: (delete the line entirely)

Edit — replace:
```python
class BotEngine(StrategyMixin):
    """Headless trading core. No HTTP/WebSocket awareness."""
```
with:
```python
class BotEngine:
    """Headless trading core. No HTTP/WebSocket awareness."""
```

- [ ] **Step 2: Drop `_daily_pnl`/`_breaker` instance attrs and their imports from `__init__`**

Edit — in `BotEngine.__init__`, replace this block:
```python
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
```
with: (delete the entire block — `__init__` ends after `self._clob = None  # Optional[ClobClient]`)

- [ ] **Step 3: Delete the strategy decision helpers from engine.py**

Edit — remove the entire "Strategy v2 helper methods" block (the methods `_preflight_ok`, `_top_ask_with_depth`, `_top_bid`, `_intra_side_spread_ok`, `_post_sl_cooldown_ok`, `_iter_holdings_with_bids`, `_book_sane`).

In current `engine.py` this is the contiguous block from `# ── Strategy v2 helper methods ──` through the end of `_book_sane` (currently lines 173–243). Delete the entire range, including the section comment.

- [ ] **Step 4: Simplify `_on_pyth_tick` — drop change_2s + price-tick hook**

Edit — in `_on_pyth_tick`, replace this trailing block:
```python
        # 2-second momentum (legacy; passed through but unused by Strategy v2).
        _p2s = next(
            (p for t, p in reversed(self.state.spot_history)
             if now - t >= 2.0),
            None,
        )
        change_2s = (price - _p2s) if _p2s is not None else 0.0

        self._on_price_tick(price, change_2s)
```
with: (delete the entire block — `_on_pyth_tick` ends after the `btc_tick` broadcast)

- [ ] **Step 5: Simplify `_on_market_rotation` — drop the synthetic settlement loop**

Edit — replace the entire current `_on_market_rotation` body with the simplified version below:

```python
    async def _on_market_rotation(self, market) -> None:
        async with self._lock:
            self.state.up_bids.clear()
            self.state.up_asks.clear()
            self.state.down_bids.clear()
            self.state.down_asks.clear()
            self.state.target_price = 0.0
            self.state.target_ts    = market.end_ts - 300
            # Reset manual-trade position state on rotation.
            self.state.auto.holding_up   = None
            self.state.auto.holding_down = None
            self.state.auto.buy_count    = 0
            # spot_history is intentionally NOT cleared so the chart line
            # carries continuously across the 5-minute market boundary.
            # The 310-second retention in _on_pyth_tick keeps it bounded.
        self.broadcast({
            "type": "auto_state",
            "ts":   time.time(),
            "data": _auto_state_dict(self.state.auto),
        })
```

This deletes the synthetic-settlement `for holding in holdings: …` loop (currently ~50 lines), the `_daily_pnl`/`_breaker` writes, the resolution log lines, and the `_emit_trade(action="sell", reason="Resolution", …)` call.

- [ ] **Step 6: Delete `_worker_auto_tick` method and its `start()` reference**

Edit — delete the entire `_worker_auto_tick` method (currently lines 898–915, the block starting at `# ── Worker: auto-trade balance guard (1s tick) ───`).

Edit — in `start()`, delete the line:
```python
        self._tasks.append(asyncio.create_task(self._worker_auto_tick(),        name="auto-tick"))
```

- [ ] **Step 7: Trim `AutoState` fields**

Edit — replace the current `AutoState` dataclass with the trimmed version:

```python
@dataclass
class AutoState:
    enabled:        bool  = False
    size:           float = AUTO_SIZE_DEFAULT
    order_type:     str   = "FOK"
    busy:           bool  = False
    buy_count:      int   = 0
    holding_up:     Optional[Holding] = None
    holding_down:   Optional[Holding] = None
```

This drops `signal_pending`, `realized_pnl_today`, `daily_killed`, `sigma_per_sec`, `last_fair_up`, `last_fair_dn`, `last_sl_ts`, and the `field` import for `default_factory=dict` (still needed elsewhere — check `EngineState`). Leave the `field` / `dict` imports at the top of the file as-is; `EngineState` still uses `field(default_factory=dict)` for the order books.

- [ ] **Step 8: Migrate `_emit_trade` and `_simulate_paper_fill` from strategy.py to engine.py**

Insert these methods on `BotEngine`. A natural spot is right before `# ── Worker: Pyth SSE price feed ──` (immediately after the deleted "Strategy v2 helper methods" block, where strategy code used to live).

```python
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
    ) -> tuple[bool, Optional[str], float]:
        """Walk the visible book to estimate a realistic FOK fill.

        Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure.

        BUY: walks ask book ascending; consume until consumed_usd >= requested_usd.
        SELL: walks bid book descending; consume until consumed_shares >= requested_shares.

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
```

Add these imports at the top of `engine.py` if not already present:
- `import random` (new — for `_paper_rng`)

Also ensure `import math` and `import re` are at the top of `engine.py`. `re` is already imported (line 6 of original); `math` is needed for the migrated `_cap_sell_shares` — add `import math` if not already imported.

- [ ] **Step 9: Migrate `toggle_auto`/`set_auto_config`/`_auto_stop`/`_broadcast_auto_state`**

Insert these methods on `BotEngine`, immediately after the `_simulate_paper_fill` block:

```python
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
```

- [ ] **Step 10: Migrate `_place_buy`**

Insert this method on `BotEngine`, after `_broadcast_auto_state`. Note: the `from engine import Holding` line in the original moves to a same-module reference (`Holding(...)` directly, no import needed since `Holding` is defined in the same file).

```python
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
        from config import _BUY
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
```

- [ ] **Step 11: Migrate `_place_sell` (with `_daily_pnl`/`_breaker` writes removed)**

Insert this method on `BotEngine`, after `_place_buy`. Note: `_daily_pnl.add(...)`, `_breaker.on_close(...)`, `auto.realized_pnl_today`, `auto.daily_killed`, and `auto.last_sl_ts[direction] = …` are all removed because the underlying state no longer exists.

```python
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
        from config import _SELL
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
```

- [ ] **Step 12: Migrate `_cap_sell_shares` and friends**

Insert these methods on `BotEngine`, after `_place_sell`:

```python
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
```

- [ ] **Step 13: Migrate `_submit_order`**

Insert this method on `BotEngine`, after `_parse_raw_balance_from_clob_error`:

```python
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
```

- [ ] **Step 14: Verify imports at the top of engine.py**

Confirm that `engine.py`'s import block contains exactly what's needed. The file should still import: `asyncio`, `json`, `math` (added), `random` (added), `re`, `socket`, `time`, `from collections import deque`, `from dataclasses import dataclass, field`, `from datetime import datetime, timezone`, `from pathlib import Path`, `from typing import Optional`, plus `httpx`, `websockets`, `from api import fetch_market, fetch_positions`, the `from config import (...)` block, `from models import BtcMarket, OpenOrder, Position, _btc_slug, _fmt_usd`.

The `from config import (...)` block currently imports `AUTO_SIZE_DEFAULT, CHAIN_ID, CLOB_HOST, CLOB_OK, ClobClient, FUNDER_ADDR, OpenOrderParams, POLY_WS_URL, POLYGON_RPCS, PRIVATE_KEY, PYTH_BTC_ID, SIG_TYPE, WALLET_ADDR`. Leave it unchanged — the migrated methods use `from config import …` locally inside their bodies, which is the same pattern strategy.py used.

Use Edit to add `import math` and `import random` to the top imports if they aren't already there. `import re` is already present.

- [ ] **Step 15: Run pytest — verify the migration is green**

Run: `pytest -q`

Expected: all surviving tests pass. The suite should include:
- `tests/test_engine_state.py` (3 tests)
- `tests/test_engine_helpers.py` (2 tests)
- `tests/test_market_rotation.py` (1 test)
- `tests/test_paper_fill.py` (existing count)
- `tests/test_server_rest.py` (3 tests)

If anything fails, **do not commit**. Read the failure, fix in `engine.py`, and rerun. Common failure modes:
- `NameError: name 'math' is not defined` → add `import math` at top of engine.py.
- `NameError: name 'Holding' is not defined` → in `_place_buy`, refer to `Holding(...)` directly (it's in the same module — no import needed).
- `AttributeError: 'BotEngine' has no attribute '_paper_rng'` → ensure `_paper_rng = staticmethod(random.random)` is on the class body, not inside a method.

- [ ] **Step 16: Verify the server module still imports and start() doesn't crash**

Run: `python -c "import server; print('ok')"`
Expected: prints `ok`.

Run: `python -c "import asyncio; from engine import BotEngine; e = BotEngine(); print('init ok')"`
Expected: prints `init ok`. (Just constructor; no `start()` so no network I/O.)

- [ ] **Step 17: Commit**

```bash
git add engine.py
git commit -m "Migrate manual-trade rails into engine.py; remove StrategyMixin"
```

---

### Task 8: Delete the strategy modules

**Files:**
- Delete: `strategy.py`
- Delete: `strategy_pricing.py`
- Delete: `strategy_signals.py`
- Delete: `strategy_sizing.py`
- Delete: `strategy_spike.py`
- Delete: `strategy_risk.py`

After Task 7, nothing imports any of these modules. Confirm and delete.

- [ ] **Step 1: Confirm no remaining imports**

Run: `grep -rn "from strategy" --include="*.py" .` (or use the Grep tool with pattern `from strategy`)
Expected: zero matches under repo root (excluding `.worktrees/` if present — those are separate worktrees and we don't touch them).

If any match remains, fix in Task 7 before proceeding.

- [ ] **Step 2: Delete the six modules**

Run (PowerShell):
```powershell
Remove-Item -Force strategy.py, strategy_pricing.py, strategy_signals.py, `
  strategy_sizing.py, strategy_spike.py, strategy_risk.py
```

- [ ] **Step 3: Verify pytest still passes**

Run: `pytest -q`
Expected: same green count as after Task 7.

- [ ] **Step 4: Verify server still imports**

Run: `python -c "import server; print('ok')"`
Expected: prints `ok`.

- [ ] **Step 5: Commit**

```bash
git add -u strategy.py strategy_pricing.py strategy_signals.py strategy_sizing.py strategy_spike.py strategy_risk.py
git commit -m "Delete strategy modules (logic now inlined into engine.py)"
```

---

### Task 9: Drop strategy STRAT_* vars from config.py

**Files:**
- Modify: `config.py`

Drop every `STRAT_*` env-var binding except `STRAT_PAPER_MODE`, `STRAT_PAPER_REJECT_PROB`, `STRAT_PAPER_BALANCE_INIT`. Keep `AUTO_SIZE_DEFAULT`.

- [ ] **Step 1: Read `config.py` and identify the STRAT_* lines**

Use the Read tool on `config.py`. The file contains a block of `STRAT_X = float(os.getenv(...))` and `STRAT_X = int(os.getenv(...))` lines. Identify every line that starts with `STRAT_` and is **not** one of the three paper-mode vars.

Concretely, delete every `STRAT_*` assignment line except:
- `STRAT_PAPER_MODE = ...`
- `STRAT_PAPER_REJECT_PROB = ...`
- `STRAT_PAPER_BALANCE_INIT = ...`

The full delete list (per Task spec):
- `STRAT_AUTO_SIZE_BASE`
- `STRAT_SIZE_T2_EDGE`, `STRAT_SIZE_T2_USD`
- `STRAT_SIZE_T3_EDGE`, `STRAT_SIZE_T3_USD`
- `STRAT_SIZE_T4_EDGE`, `STRAT_SIZE_T4_USD`
- `STRAT_SIZE_FAIR_MAX`
- `STRAT_DEEP_ITM_THRESHOLD`
- `STRAT_MIN_EDGE`
- `STRAT_MAX_ENTRY_PRICE`
- `STRAT_MIN_BOOK_DEPTH`
- `STRAT_SIGMA_CEIL`, `STRAT_SIGMA_FALLBACK`, `STRAT_SIGMA_FLOOR`, `STRAT_SIGMA_LOOKBACK_SEC`
- `STRAT_SL_PER_SHARE`, `STRAT_TP_PER_SHARE`
- `STRAT_T_ENTRY_MIN`, `STRAT_T_ENTRY_MAX`, `STRAT_T_TIMEOUT_EXIT`
- `STRAT_DAILY_KILL_USD`, `STRAT_CONSEC_LOSS_LIMIT`, `STRAT_BREAKER_PAUSE_SEC`
- `STRAT_BOOK_PAR_MIN`, `STRAT_BOOK_PAR_MAX`
- `STRAT_SPIKE_THRESHOLD`
- `STRAT_MAX_INTRA_SPREAD`
- `STRAT_POST_SL_COOLDOWN_SEC`

- [ ] **Step 2: Delete the lines via Edit**

Use the Edit tool to remove each `STRAT_X = ...` assignment from `config.py`. If they are grouped under a section comment like `# ── Strategy v2 thresholds ──`, delete the comment too. Leave `STRAT_PAPER_*` and `AUTO_SIZE_DEFAULT` intact.

If the section is contiguous, you can do this in fewer Edit calls by replacing the whole strategy-thresholds block with an empty string. Otherwise, edit each line.

- [ ] **Step 3: Confirm no remaining references**

Run the Grep tool: pattern `\bSTRAT_` over `*.py` files (output_mode `content`).

Visually filter the matches: only lines containing `STRAT_PAPER_MODE`, `STRAT_PAPER_REJECT_PROB`, or `STRAT_PAPER_BALANCE_INIT` are allowed. Any other `STRAT_*` match is a leftover that needs cleanup.

If any non-paper `STRAT_*` match shows up (e.g., a stale reference inside an Edit-missed comment), fix it before continuing.

- [ ] **Step 4: Verify pytest passes**

Run: `pytest -q`
Expected: green.

- [ ] **Step 5: Verify server imports**

Run: `python -c "import server; print('ok')"`
Expected: prints `ok`.

- [ ] **Step 6: Commit**

```bash
git add config.py
git commit -m "Drop strategy STRAT_* env vars from config.py"
```

---

### Task 10: Drop strategy STRAT_* lines from .env.example

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Read `.env.example`**

Use the Read tool to see the file. Locate every line beginning with `STRAT_` that is **not** one of the three paper-mode vars.

- [ ] **Step 2: Delete those lines via Edit**

Use Edit to remove each strategy `STRAT_*` line. Keep `STRAT_PAPER_MODE=...`, `STRAT_PAPER_REJECT_PROB=...`, `STRAT_PAPER_BALANCE_INIT=...`. Also remove section header comments that exclusively describe the deleted vars (e.g., `# ── Strategy v2 thresholds ──`).

- [ ] **Step 3: Verify pytest passes**

Run: `pytest -q`
Expected: green (`.env.example` is documentation-only; it doesn't affect tests).

- [ ] **Step 4: Commit**

```bash
git add .env.example
git commit -m "Drop strategy STRAT_* lines from .env.example"
```

---

### Task 11: Rewrite the Big-picture architecture section in CLAUDE.md

**Files:**
- Modify: `CLAUDE.md`

Replace the three-layer architecture description (engine / strategy / server) with a two-layer description, and update the read-only-mode convention paragraph.

- [ ] **Step 1: Replace the "Big-picture architecture" section**

Use Edit to find the heading `## Big-picture architecture` in `CLAUDE.md` and replace the entire section (everything up to but not including the next `##` heading) with:

```markdown
## Big-picture architecture

The system is a single-process Python service that streams Polymarket BTC up/down 5-minute binary markets and exposes a manual-trade UI. There is currently **no auto-trade strategy attached** — `/api/auto/*` endpoints exist as flag-flippers (the frontend's auto-on toggle round-trips state but no strategy reads `auto.enabled`). A new strategy will be wired in a future change.

The service is split into two layers, each independently usable:

1. **`engine.py` — `BotEngine` (headless core).** Owns all live state in a single `EngineState` dataclass (price feeds, order books, market window, positions, balance, manual-trade state). Runs eight long-lived asyncio workers spawned in `BotEngine.start()`:
   - `_worker_pyth` — Pyth Hermes SSE stream → `_on_pyth_tick` → broadcasts `btc_tick` and trims `spot_history` to 310 seconds.
   - `_worker_market_loop` — every 30 s, derives the current market slug from `_btc_slug()` (5-minute-boundary timestamp), fetches it via `api.fetch_market`. On rotation, `_on_market_rotation` clears order books, target price, and per-window manual holdings — but **deliberately does NOT clear `spot_history`** (chart line continuity across windows).
   - `_worker_poly_price_to_beat` — polls `polymarket.com/api/crypto/crypto-price` until the window's `openPrice` is set as `target_price`.
   - `_worker_chainlink_live` — separate Polymarket live-data WS for the Chainlink BTC/USD oracle price (used as a sanity-check display).
   - `_worker_poly_ws` — Polymarket CLOB market WS for `up_token`/`down_token`. Handles `book`, `price_change`, and `last_trade_price` events; level-2 book lives in `up_bids/up_asks/down_bids/down_asks` dicts. Reconnects on token rotation or error.
   - `_worker_clob_init` — instantiates `py_clob_client.ClobClient` from `PRIVATE_KEY` + `SIG_TYPE` (+ `FUNDER_ADDR` for proxy types). If `CLOB_OK` is false (lib missing) or no key is set, the engine runs **read-only** — manual trades raise / no-op.
   - `_worker_positions_loop` — refreshes positions (gamma `data-api` with bullpen CLI fallback), open orders, USDC balance (direct Polygon RPC `eth_call` against USDC contract), and broadcasts each.
   - `_worker_preflight` — shells out to the `bullpen polymarket preflight` and `bullpen polymarket approve --check` CLIs once at startup.

   Manual trade rails (`_place_buy`, `_place_sell`, `_submit_order`, `_simulate_paper_fill`, helpers, and `toggle_auto`/`set_auto_config`/`_broadcast_auto_state` flag flippers) are methods on `BotEngine` itself.

   Pub/sub: `BotEngine.subscribe()` returns an `asyncio.Queue` (drops oldest on overflow). `broadcast()` fans an event dict (`{type, ts, data}`) to every queue. `snapshot()` builds a one-shot frame `{state, logs}` for new clients. Order-book updates are **coalesced** through `_mark_ob_dirty` → `_ob_flusher` (single 100 ms `orderbook` event per burst). Logs go through `BotEngine.log(source, msg, level)` which prints, appends to a 500-entry deque, and broadcasts a `log` event; trade actions also call `log_trade` to append to `logs/YYYY-MM-DD.log`.

2. **`server.py` — FastAPI lifespan wrapper.** Constructs one module-level `engine = BotEngine()`, starts it in the lifespan context, mounts:
   - `GET /api/health`, `GET /api/state` (full snapshot, same shape as the WS `snapshot` event).
   - `POST /api/auto/toggle`, `POST /api/auto/config` — flag-flippers (set `auto.enabled` / `auto.size` / `auto.order_type` and broadcast `auto_state`). No strategy reads these flags.
   - `POST /api/manual/buy`, `POST /api/manual/sell` — validate direction, that a market exists, and that there's bid/ask liquidity, and call into `engine._place_buy`/`_place_sell`. They return 503 if the CLOB never authenticated, 409 if `auto.busy`.
   - `WS /ws` — sends the snapshot first, then forwards events from the per-connection queue. A `shutdown` event tells clients to disconnect when the engine stops.
   - Static `web/dist/` mounted at `/` only if the directory exists.

Helper modules: `api.py` is HTTP-only (markets and positions, with a `bullpen polymarket positions --output json` subprocess fallback). `models.py` holds `BtcMarket`, `Position`, `OpenOrder`, the slug helper `_btc_slug` (5-minute floor), and formatting utilities. `config.py` reads `.env` and exposes endpoint URLs plus optional `py_clob_client` re-exports (`CLOB_OK` is the shim for missing dependency; do **not** try-import `py_clob_client` again elsewhere — go through `config`).
```

- [ ] **Step 2: Update the "Read-only mode" convention paragraph**

Search for the bullet beginning `- **Read-only mode**:` in CLAUDE.md and replace with:

```markdown
- **Read-only mode**: any change that touches `_clob` must tolerate `self._clob is None` (no key, lib missing, or auth failed). Manual REST handlers gate this with `_require_clob()`. The `/api/auto/*` endpoints are inert flag-flippers — they update `auto.enabled` / `auto.size` / `auto.order_type` and broadcast `auto_state`, but no strategy is currently attached, so toggling auto-on has no trading effect.
```

- [ ] **Step 3: Verify pytest still passes**

Run: `pytest -q`
Expected: green.

- [ ] **Step 4: Commit**

```bash
git add CLAUDE.md
git commit -m "Update CLAUDE.md architecture for monitor-only state"
```

---

### Task 12: Final verification

**Files:**
- None modified.

- [ ] **Step 1: Run the full test suite one more time**

Run: `pytest -q`
Expected: green. Total count should match Task 7 (Task 8–11 didn't add or remove tests).

- [ ] **Step 2: Verify the server module imports without error**

Run: `python -c "import server; print('ok')"`
Expected: prints `ok`.

- [ ] **Step 3: Verify the engine starts and stops cleanly (no network)**

Run:
```bash
python -c "
import asyncio
from engine import BotEngine

async def main():
    e = BotEngine()
    # We don't call start() here — that would launch all workers. Just
    # verify the construction and snapshot serialize correctly.
    snap = e.snapshot()
    assert snap['type'] == 'snapshot'
    assert 'state' in snap['data']
    assert 'auto' in snap['data']['state']
    assert 'enabled' in snap['data']['state']['auto']
    assert 'size' in snap['data']['state']['auto']
    assert 'order_type' in snap['data']['state']['auto']
    assert 'busy' in snap['data']['state']['auto']
    assert 'buy_count' in snap['data']['state']['auto']
    assert 'holding_up' in snap['data']['state']['auto']
    assert 'holding_down' in snap['data']['state']['auto']
    print('snapshot shape ok')

asyncio.run(main())
"
```
Expected: prints `snapshot shape ok`.

- [ ] **Step 4: Confirm no orphaned references to deleted symbols**

Run Grep with these patterns over `*.py` files:

- `StrategyMixin` → expected: zero matches
- `_daily_pnl` → expected: zero matches
- `_breaker` → expected: zero matches
- `from strategy` → expected: zero matches
- `import strategy` → expected: zero matches
- `_on_price_tick` → expected: zero matches
- `_check_main_signal` → expected: zero matches
- `_book_sane` → expected: zero matches
- `_preflight_ok` → expected: zero matches
- `_top_ask_with_depth` → expected: zero matches
- `_intra_side_spread_ok` → expected: zero matches
- `_post_sl_cooldown_ok` → expected: zero matches
- `_iter_holdings_with_bids` → expected: zero matches
- `_worker_auto_tick` → expected: zero matches
- `STRAT_AUTO_SIZE_BASE` → expected: zero matches
- `STRAT_MIN_EDGE` → expected: zero matches
- `STRAT_SIGMA_` → expected: zero matches
- `STRAT_SPIKE_THRESHOLD` → expected: zero matches

If any match shows up, that's a leftover reference that needs cleanup.

- [ ] **Step 5: No commit needed**

This task is verification-only. If everything is green, the strip is complete. If any leftover references were found in Step 4, fix them in a follow-up commit (`git commit -m "Clean up orphaned strategy reference"`).

---

## Done — what's left

When all 12 tasks land:
- Backend has no strategy decision code, no `_daily_pnl`/`_breaker`, no `_worker_auto_tick`, no `STRAT_*` thresholds (only `STRAT_PAPER_*`).
- Manual buy/sell, paper-mode book-walk simulation, CLOB authentication, and all monitoring workers are intact.
- WS snapshot still includes `state.auto` (now with only `enabled`, `size`, `order_type`, `busy`, `buy_count`, `holding_up`, `holding_down`). The frontend's strategy-telemetry widgets read `undefined` for the removed fields — accepted.
- `pytest` is green, `python -c "import server"` succeeds, and the engine boots cleanly.
- A new strategy can be added by reattaching a hook in `_on_pyth_tick` (or running as a separate worker) and calling the now-inlined `_place_buy`/`_place_sell` methods on `BotEngine`.
