# Maker Quote Realism Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the three bugs that made the strategy v3 paper-mode run produce 14 trades/sec with a misleading +$77 PnL display (actual PnL was −$15, hitting the daily-loss kill). After these fixes, the maker actually rests on the book in paper mode and the logs reflect reality.

**Architecture:** Three independent TDD fixes, all in existing files: (1) `strategy_maker.py::desired_quotes` caps BIDs below the best ask and ASKs above the best bid so we never cross the spread; (2) `engine.py::_place_sell` defers the PnL log line until after `_submit_order` returns so it can use the actual fill price; (3) `engine.py::_simulate_paper_fill` accepts a `limit_price` + `order_type` and returns `(True, None, 0.0)` for non-crossing GTC orders, modeling "posted and resting, not yet filled".

**Tech Stack:** Python 3.13 stdlib, pytest + pytest-asyncio. No new dependencies.

**Diagnosis source:** `logs/strategy-v3-paper-run.log` (paper run 22:45 → 08:25 next day). Detailed in chat transcript dated 2026-05-20.

---

## Task 1: Maker quote sanity cap (no crossing the spread)

**Files:**
- Modify: `strategy_maker.py` (extend `MakerParams`, modify `desired_quotes`)
- Modify: `tests/test_strategy_maker.py` (append tests)
- Modify: `config.py` (one new var)
- Modify: `engine.py` (import + propagate the new var into `MakerParams`)
- Modify: `.env.example` (document the new var)

### The bug

`strategy_maker.py:114`:
```python
desired[(up_token, "BUY")] = (_clip_price(reservation - half_spread), params.maker_size)
```

When `p_fair > best_ask / (1 + buffer × σ_T)` — i.e., the BS fair value disagrees enough with the orderbook — the computed `reservation − half_spread` exceeds the best ask. The "limit BID" then crosses the spread and matches as a TAKER. From the paper log: BID limits of 0.596-0.620 against best_ask of 0.54-0.60 → instant taker fills.

### The fix

After computing the desired BID, cap it at `best_ask − STRAT_MAKER_TICK` (default 1¢). After computing the desired ASK, floor it at `best_bid + STRAT_MAKER_TICK`. If the resulting price violates the `_clip_price` bounds or would be unprofitable (e.g., ASK < entry + `maker_tp`), skip that side entirely.

The asymmetric outcome is intentional:
- When the model says "buy aggressively", we still post a maker bid one tick inside the spread (capturing the best-bid position) rather than crossing.
- When the model says "buy passively" (reservation - half_spread < best_ask - tick), we post at the lower model price (deeper resting).

### Steps

- [ ] **Step 1: Add `STRAT_MAKER_TICK` to config.py**

In `config.py`, add to the Strategy v3 Maker quote params block:

```python
STRAT_MAKER_TICK         = float(os.getenv("STRAT_MAKER_TICK",           "0.01"))
```

In `.env.example`, add in the Maker block:

```
STRAT_MAKER_TICK=0.01            # min spread we will quote inside (caps BID at best_ask − tick)
```

- [ ] **Step 2: Add `maker_tick` field to `MakerParams`**

In `strategy_maker.py`, find the `MakerParams` dataclass. Append `maker_tick: float` to the field list:

```python
@dataclass
class MakerParams:
    buffer:            float
    gamma:             float
    maker_size:        float
    maker_tp:          float
    reprice_threshold: float
    max_quote_age_s:   float
    adverse_k:         float
    min_book_depth:    float
    extreme_guard:     float
    maker_tick:        float
```

- [ ] **Step 3: Write the failing tests**

Append to `tests/test_strategy_maker.py`:

```python
def _calm_params_with_tick(tick: float = 0.01) -> MakerParams:
    return MakerParams(
        buffer=2.0, gamma=0.1, maker_size=5.0, maker_tp=0.02,
        reprice_threshold=0.005, max_quote_age_s=30.0, adverse_k=1.5,
        min_book_depth=20.0, extreme_guard=0.45, maker_tick=tick,
    )


def test_bid_capped_below_best_ask_when_model_wants_to_cross():
    """When reservation - half_spread > best_ask, cap the BID at best_ask - tick.

    This is the root-cause fix for the 22:45-08:25 paper run where the maker
    was posting BIDs at 0.60+ against best_ask of 0.54, instantly becoming a
    taker on every order.
    """
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.48: 100.0}, up_asks={0.54: 100.0},
        down_bids={0.48: 100.0}, down_asks={0.54: 100.0},
    )
    # With p_fair=0.65 and a small sigma, raw desired bid is ~0.65 > best_ask 0.54
    actions = desired_quotes(
        p_fair=0.65, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_bid = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY")
    # Capped at best_ask - tick = 0.54 - 0.01 = 0.53
    assert abs(up_bid.price - 0.53) < 1e-9, f"expected 0.53, got {up_bid.price}"


def test_bid_uses_model_price_when_below_cap():
    """When reservation - half_spread < best_ask - tick, use the model price."""
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.48: 100.0}, up_asks={0.54: 100.0},
        down_bids={0.48: 100.0}, down_asks={0.54: 100.0},
    )
    # With p_fair=0.50, raw desired bid ≈ 0.50 - small ≈ 0.48-0.49 < 0.53 cap
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_bid = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "BUY")
    # Model price < cap → use model price
    assert up_bid.price < 0.53


def test_ask_floored_above_best_bid_when_holding_inventory():
    """When holding UP and the desired ASK would be at/below best_bid, floor at best_bid + tick."""
    inv = InventoryState(shares_up=10.0, entry_up_price=0.45, entry_up_ts=1000.0)
    book = BookSnapshot(
        up_bids={0.55: 100.0}, up_asks={0.60: 100.0},
        down_bids={0.40: 100.0}, down_asks={0.45: 100.0},
    )
    # entry + maker_tp = 0.45 + 0.02 = 0.47 (below best_bid 0.55)
    # reservation + half_spread depends on inventory skew; with q=10, gamma=0.1, sigma=0.001:
    # gamma * q * sigma^2 = 0.1 * 10 * 1e-6 = 1e-6 (negligible)
    # reservation ≈ p_fair = 0.50; half_spread ≈ 0.001
    # max(0.47, 0.501) = 0.501 — still below best_bid 0.55
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    up_ask = next(a for a in actions if a.kind == "POST" and a.token == "0xUP" and a.side == "SELL")
    # Floored at best_bid + tick = 0.55 + 0.01 = 0.56
    assert abs(up_ask.price - 0.56) < 1e-9, f"expected 0.56, got {up_ask.price}"


def test_bid_skipped_when_cap_would_be_below_clip_minimum():
    """If best_ask - tick <= 0.01 (the price floor), skip posting on that side."""
    inv = InventoryState()
    book = BookSnapshot(
        up_bids={0.005: 100.0}, up_asks={0.01: 100.0},  # essentially priced-out side
        down_bids={0.95: 100.0}, down_asks={0.99: 100.0},
    )
    actions = desired_quotes(
        p_fair=0.50, book=book, inventory=inv,
        sigma=0.001, T_remaining=150.0, current_orders={},
        up_token="0xUP", down_token="0xDN", params=_calm_params_with_tick(),
    )
    # UP side should not have a POST action — the cap (0.01 - 0.01 = 0.00) is below the floor.
    up_posts = [a for a in actions if a.kind == "POST" and a.token == "0xUP"]
    assert up_posts == []
```

Also update the existing helper `_calm_params` at the top of the file to include `maker_tick=0.01`:

```python
def _calm_params() -> MakerParams:
    return MakerParams(
        buffer=2.0, gamma=0.1, maker_size=5.0, maker_tp=0.02,
        reprice_threshold=0.005, max_quote_age_s=30.0, adverse_k=1.5,
        min_book_depth=20.0, extreme_guard=0.45, maker_tick=0.01,
    )
```

- [ ] **Step 4: Run tests, verify the 4 new tests fail**

```
pytest tests/test_strategy_maker.py -v
```
Expected: 9 prior PASS, 4 new FAIL (the 4 new tests assert behavior the implementation doesn't have yet).

If `_calm_params` change broke any existing tests, fix the test or the helper to keep prior tests green.

- [ ] **Step 5: Implement the cap in `desired_quotes`**

In `strategy_maker.py`, modify the UP side BID/ASK and DOWN side BID/ASK computation. Replace this section:

```python
    # UP side
    if inventory.shares_up <= 0:
        if book.top_bid_size("UP") >= params.min_book_depth and book.top_ask_size("UP") >= params.min_book_depth:
            desired[(up_token, "BUY")] = (_clip_price(reservation - half_spread), params.maker_size)
    else:
        desired[(up_token, "SELL")] = (
            _clip_price(max(inventory.entry_up_price + params.maker_tp,
                            reservation + half_spread)),
            inventory.shares_up,
        )

    # DOWN side — mirror around (1 − reservation)
    reservation_down = 1.0 - reservation
    if inventory.shares_down <= 0:
        if book.top_bid_size("DOWN") >= params.min_book_depth and book.top_ask_size("DOWN") >= params.min_book_depth:
            desired[(down_token, "BUY")] = (_clip_price(reservation_down - half_spread), params.maker_size)
    else:
        desired[(down_token, "SELL")] = (
            _clip_price(max(inventory.entry_down_price + params.maker_tp,
                            reservation_down + half_spread)),
            inventory.shares_down,
        )
```

With this version:

```python
    # UP side
    if inventory.shares_up <= 0:
        if book.top_bid_size("UP") >= params.min_book_depth and book.top_ask_size("UP") >= params.min_book_depth:
            raw_bid = reservation - half_spread
            best_ask_up = book.best_ask("UP")
            # Cap: don't cross the spread. If raw model price would cross,
            # post one tick inside the best ask (top-of-book maker). Otherwise
            # use the model price.
            if best_ask_up > 0:
                cap = best_ask_up - params.maker_tick
                bid_price = min(raw_bid, cap)
            else:
                bid_price = raw_bid
            clipped = _clip_price(bid_price)
            # Skip if the cap forced us below the price floor (0.01).
            if clipped > 0.01 and clipped < 0.99:
                desired[(up_token, "BUY")] = (clipped, params.maker_size)
    else:
        raw_ask = max(inventory.entry_up_price + params.maker_tp, reservation + half_spread)
        best_bid_up = book.best_bid("UP")
        # Floor: don't cross the spread. If raw model price would cross,
        # post one tick inside the best bid. Otherwise use the model price.
        if best_bid_up > 0:
            floor = best_bid_up + params.maker_tick
            ask_price = max(raw_ask, floor)
        else:
            ask_price = raw_ask
        clipped = _clip_price(ask_price)
        if clipped > 0.01 and clipped < 0.99:
            desired[(up_token, "SELL")] = (clipped, inventory.shares_up)

    # DOWN side — mirror
    reservation_down = 1.0 - reservation
    if inventory.shares_down <= 0:
        if book.top_bid_size("DOWN") >= params.min_book_depth and book.top_ask_size("DOWN") >= params.min_book_depth:
            raw_bid = reservation_down - half_spread
            best_ask_down = book.best_ask("DOWN")
            if best_ask_down > 0:
                cap = best_ask_down - params.maker_tick
                bid_price = min(raw_bid, cap)
            else:
                bid_price = raw_bid
            clipped = _clip_price(bid_price)
            if clipped > 0.01 and clipped < 0.99:
                desired[(down_token, "BUY")] = (clipped, params.maker_size)
    else:
        raw_ask = max(inventory.entry_down_price + params.maker_tp, reservation_down + half_spread)
        best_bid_down = book.best_bid("DOWN")
        if best_bid_down > 0:
            floor = best_bid_down + params.maker_tick
            ask_price = max(raw_ask, floor)
        else:
            ask_price = raw_ask
        clipped = _clip_price(ask_price)
        if clipped > 0.01 and clipped < 0.99:
            desired[(down_token, "SELL")] = (clipped, inventory.shares_down)
```

- [ ] **Step 6: Run tests, expect all 13 PASS**

```
pytest tests/test_strategy_maker.py -v
```
Expected: 13 PASS.

- [ ] **Step 7: Wire `STRAT_MAKER_TICK` through engine.py to MakerParams**

In `engine.py`, find the `from config import (...)` block and add `STRAT_MAKER_TICK` (alphabetical). Find `_check_strategy` where `MakerParams(...)` is constructed and add the `maker_tick=STRAT_MAKER_TICK` kwarg:

```python
        maker_params = MakerParams(
            buffer=STRAT_BUFFER, gamma=STRAT_GAMMA,
            maker_size=STRAT_MAKER_SIZE, maker_tp=STRAT_MAKER_TP,
            reprice_threshold=STRAT_REPRICE_THRESHOLD,
            max_quote_age_s=STRAT_MAX_QUOTE_AGE_S,
            adverse_k=STRAT_ADVERSE_K,
            min_book_depth=STRAT_MIN_BOOK_DEPTH,
            extreme_guard=STRAT_EXTREME_GUARD,
            maker_tick=STRAT_MAKER_TICK,
        )
```

- [ ] **Step 8: Run full suite for regression check**

```
pytest -q
```
Expected: all tests PASS. Total ~116 tests.

- [ ] **Step 9: Commit**

```powershell
git add strategy_maker.py engine.py config.py .env.example tests/test_strategy_maker.py
git commit -m "fix(strategy-v3): cap maker BID below best ask + ASK above best bid (no crossing)"
```

---

## Task 2: Compute logged PnL using actual fill, not limit price

**Files:**
- Modify: `engine.py` (`_place_sell`)
- Test: `tests/test_place_sell_pnl_log.py` (new)

### The bug

[engine.py:495](engine.py#L495):
```python
pnl = (token_price - entry) * size
self.log("auto", f"... → sell={token_price:.3f}  PnL≈${pnl:+.2f}")
```

This computes and logs PnL BEFORE the order even submits, using `token_price` (the limit price). In paper mode the log read "+$0.40" while the actual realized PnL on the fill was −$0.07. Operators reading the log got false confidence.

### The fix

Compute and log PnL AFTER `_submit_order` returns, using `effective_price = fill_price if fill_price > 0 else token_price`. The pre-submit log can show the intent ("sell ATTEMPTED at limit X") without claiming PnL.

### Steps

- [ ] **Step 1: Write the failing test**

Create `tests/test_place_sell_pnl_log.py`:

```python
"""Test that the auto-log shows realized PnL using actual fill prices."""

from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


def _seed(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.up_bids = {0.54: 100.0}
    eng.state.down_bids = {0.50: 100.0}


@pytest.mark.asyncio
async def test_logged_pnl_uses_actual_fill_not_limit(monkeypatch):
    """Sell at limit 0.62 with actual fill 0.54 against entry 0.60: PnL must show -0.06/sh."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed(eng)
    eng._clob = object()
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.60, entry_up_ts=1000.0,
    )
    # Capture log calls.
    log_calls: list[tuple[str, str, str]] = []
    real_log = eng.log
    def capture(src, msg, level="info"):
        log_calls.append((src, msg, level))
        real_log(src, msg, level)
    eng.log = capture

    with patch.object(eng, "_submit_order", return_value=(True, "oid-1", 0.54)):
        await eng._place_sell(
            "UP", "0xUP", 0.62, 10.0, "FAK", "TP",
        )

    # The post-fill log line must show PnL computed at fill 0.54 (not limit 0.62).
    pnl_lines = [m for (_, m, _) in log_calls if "PnL" in m and "SELL" in m]
    assert pnl_lines, f"No PnL log line found in: {log_calls}"
    # Expected actual PnL = (0.54 - 0.60) * 10 = -0.60
    last_pnl_line = pnl_lines[-1]
    assert "-0.60" in last_pnl_line or "-$0.60" in last_pnl_line, \
        f"Expected -0.60 in log, got: {last_pnl_line}"


@pytest.mark.asyncio
async def test_pre_submit_log_does_not_claim_pnl(monkeypatch):
    """The pre-submit log line (intent) must NOT include 'PnL≈'."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed(eng)
    eng._clob = object()
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.60, entry_up_ts=1000.0,
    )
    log_calls: list[str] = []
    real_log = eng.log
    def capture(src, msg, level="info"):
        log_calls.append(msg)
        real_log(src, msg, level)
    eng.log = capture

    # Mock _submit_order to NEVER return (raise before fill) — we want to inspect
    # only the pre-submit log lines.
    with patch.object(eng, "_submit_order", side_effect=RuntimeError("blocked")):
        try:
            await eng._place_sell("UP", "0xUP", 0.62, 10.0, "FAK", "TP")
        except RuntimeError:
            pass

    pre_submit_pnl_lines = [m for m in log_calls if "PnL" in m]
    assert pre_submit_pnl_lines == [], \
        f"Pre-submit logs should not claim PnL, got: {pre_submit_pnl_lines}"
```

- [ ] **Step 2: Run tests, verify FAIL**

```
pytest tests/test_place_sell_pnl_log.py -v
```
Expected: `test_logged_pnl_uses_actual_fill_not_limit` FAILS (the log shows PnL based on token_price=0.62, not fill=0.54). `test_pre_submit_log_does_not_claim_pnl` FAILS (current code logs PnL before submit).

- [ ] **Step 3: Modify `_place_sell` in engine.py**

Find the existing pre-submit log block around lines 491-501:

```python
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        inv = self.state.auto.inventory
        entry = (inv.entry_up_price if direction == "UP" else inv.entry_down_price)
        pnl = (token_price - entry) * size
        self.log(
            "auto",
            f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f}"
            f"  PnL≈${pnl:+.2f}  T={T}s"
        )
```

Replace with an intent-only pre-submit log (no PnL claim):

```python
        m = self.state.market
        T = int(m.end_ts - time.time()) if m else 0
        inv = self.state.auto.inventory
        entry = (inv.entry_up_price if direction == "UP" else inv.entry_down_price)
        self.log(
            "auto",
            f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
            + f"  entry={entry:.3f} → sell={token_price:.3f} ATTEMPT  T={T}s"
        )
```

Then find the post-fill block (where `realized_pnl_today` is updated, around line 525):

```python
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                if entry > 0 and size > 0:
                    self.state.auto.realized_pnl_today += (effective_price - entry) * size
                    self._maybe_trip_daily_kill()
```

Add a fill-time log line right after `effective_price` is computed:

```python
            effective_price = fill_price if fill_price > 0 else token_price
            if ok:
                actual_pnl = (effective_price - entry) * size if entry > 0 else 0.0
                self.log(
                    "auto",
                    f"◀ SELL {direction}" + (f" [{reason}]" if reason else "")
                    + f"  entry={entry:.3f} → fill={effective_price:.3f}"
                    f"  PnL=${actual_pnl:+.2f}  T={T}s"
                )
                if entry > 0 and size > 0:
                    self.state.auto.realized_pnl_today += actual_pnl
                    self._maybe_trip_daily_kill()
                # ... rest of the success path unchanged
```

The `log_trade` line for the audit log (around line 511) should also be updated, but it's lower-priority since that's not what operators see live. Update it similarly to use `actual_pnl` instead of the pre-submit `pnl`, but move it inside the `if ok:` block so it only fires on actual fills:

```python
                self.log_trade(
                    f"→ SELL {direction}  entry={entry:.3f}  fill={effective_price:.3f}  "
                    f"PnL=${actual_pnl:+.2f}  T={T}s"
                )
```

Move the pre-submit `_emit_trade(status="submitted")` call so the order of emit events is intent → fill, and the "confirmed"/"failed" emit at the bottom uses `effective_price`.

- [ ] **Step 4: Run tests**

```
pytest tests/test_place_sell_pnl_log.py -v
```
Expected: both PASS.

Full suite:
```
pytest -q
```
Expected: all PASS. Total ~118 tests.

- [ ] **Step 5: Commit**

```powershell
git add engine.py tests/test_place_sell_pnl_log.py
git commit -m "fix(strategy-v3): log realized PnL using actual fill price, not limit"
```

---

## Task 3: Paper-fill simulator respects limit price for GTC orders

**Files:**
- Modify: `engine.py` (`_simulate_paper_fill`, `_submit_order`)
- Test: `tests/test_paper_sim_gtc_resting.py` (new)

### The bug

[engine.py:254](engine.py#L254) `_simulate_paper_fill` walks the book until `target_usd` is reached, ignoring the limit price entirely. A GTC BUY at limit 0.40 fills at 0.59 (best ask) just as fast as a market BUY. This defeats the whole purpose of testing a maker strategy in paper mode — every order is treated as a taker.

### The fix

Pass `limit_price` and `order_type` to `_simulate_paper_fill`. For GTC orders that don't cross (BUY limit < best_ask, or SELL limit > best_bid), return `(True, None, 0.0)` — "posted, resting, not filled". The `gtc_resting` branch in `_place_buy` (added in the prior follow-up) already handles fill_price=0.0 correctly by skipping the inventory credit.

For FAK or for GTC orders that DO cross the spread (BUY limit ≥ best_ask), keep the current book-walk behavior, but cap the walk at the limit price (a 0.55-limit BUY shouldn't fill at 0.59 just because best_ask is 0.59 — that would violate the limit).

### Steps

- [ ] **Step 1: Write the failing tests**

Create `tests/test_paper_sim_gtc_resting.py`:

```python
"""Test that paper-mode GTC orders rest on the book when they don't cross."""

from engine import BotEngine
from models import BtcMarket


def _seed_book(eng: BotEngine):
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.up_bids = {0.48: 100.0}
    eng.state.up_asks = {0.54: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.54: 100.0}


def test_gtc_buy_below_ask_does_not_fill():
    """GTC BUY at limit 0.49 (best_ask=0.54) → rests on book, fill_price=0.0."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.49, order_type="GTC",
    )
    assert ok is True
    assert err is None
    assert fill == 0.0  # signal: posted, not filled


def test_gtc_buy_at_or_above_ask_fills():
    """GTC BUY at limit 0.55 (best_ask=0.54) → crosses spread, fills at 0.54."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.55, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.54  # best ask is touched


def test_gtc_sell_above_bid_does_not_fill():
    """GTC SELL at limit 0.55 (best_bid=0.48) → rests on book, fill_price=0.0."""
    from config import _SELL
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
        limit_price=0.55, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.0


def test_gtc_sell_at_or_below_bid_fills():
    """GTC SELL at limit 0.47 (best_bid=0.48) → crosses, fills at 0.48."""
    from config import _SELL
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_SELL, direction="UP",
        requested_usd=None, requested_shares=10.0,
        limit_price=0.47, order_type="GTC",
    )
    assert ok is True
    assert fill == 0.48


def test_fak_order_walks_book_regardless_of_limit():
    """FAK orders are taker semantics — fill at the book even when limit doesn't matter."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=0.55, order_type="FAK",
    )
    assert ok is True
    assert fill == 0.54


def test_no_limit_price_keeps_legacy_market_walk():
    """Backwards compat: if limit_price is None, walk the book as before (market order)."""
    from config import _BUY
    eng = BotEngine()
    _seed_book(eng)
    ok, err, fill = eng._simulate_paper_fill(
        side=_BUY, direction="UP",
        requested_usd=5.0, requested_shares=None,
        limit_price=None, order_type="FAK",
    )
    assert ok is True
    assert fill == 0.54
```

- [ ] **Step 2: Run tests, verify FAIL**

```
pytest tests/test_paper_sim_gtc_resting.py -v
```
Expected: All FAIL with `TypeError: _simulate_paper_fill() got an unexpected keyword argument 'limit_price'`.

- [ ] **Step 3: Modify `_simulate_paper_fill` signature and body**

In `engine.py`, find `_simulate_paper_fill` (around line 254). Add the two new keyword-only parameters and the resting-order short-circuit:

```python
    def _simulate_paper_fill(
        self, *, side: str, direction: str,
        requested_usd: Optional[float], requested_shares: Optional[float],
        limit_price: Optional[float] = None,
        order_type: str = "FAK",
    ) -> tuple[bool, Optional[str], float]:
        """Walk the visible book to estimate a realistic fill.

        Returns (ok, err, avg_fill_price). avg_fill_price is 0.0 on failure
        or on a GTC order that's resting on the book without crossing.

        For GTC orders:
          - BUY with limit_price < best_ask: rests, returns (True, None, 0.0).
          - SELL with limit_price > best_bid: rests, returns (True, None, 0.0).
          - Else: crosses spread, walks book up to limit (taker behavior).

        For FAK orders: walks book regardless of limit (taker semantics).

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
            best_ask = levels[0][0]
            # GTC that doesn't cross: order rests on book; no fill yet.
            if order_type == "GTC" and limit_price is not None and limit_price < best_ask:
                return True, None, 0.0
            if requested_usd is None:
                raise ValueError("BUY requires requested_usd")
            target_usd = float(requested_usd)
            consumed_usd, consumed_shares = 0.0, 0.0
            for price, shares_at_level in levels:
                # Respect the limit price: don't walk past it.
                if limit_price is not None and price > limit_price:
                    break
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
                # Walked all levels and limit didn't break — check if we got enough.
                if consumed_usd < target_usd:
                    return False, "insufficient_liq", 0.0
            if consumed_shares <= 0:
                return False, "insufficient_liq", 0.0
            avg_price = consumed_usd / consumed_shares
            return True, None, avg_price

        # SELL
        book = self.state.up_bids if direction == "UP" else self.state.down_bids
        levels = sorted(book.items(), key=lambda kv: kv[0], reverse=True)   # bids descending
        if not levels:
            return False, "no_liq", 0.0
        best_bid = levels[0][0]
        # GTC that doesn't cross: order rests.
        if order_type == "GTC" and limit_price is not None and limit_price > best_bid:
            return True, None, 0.0
        if requested_shares is None:
            raise ValueError("SELL requires requested_shares")
        target_shares = float(requested_shares)
        consumed_usd, consumed_shares = 0.0, 0.0
        for price, shares_at_level in levels:
            # Respect the limit price: don't walk past it (downward for SELLs).
            if limit_price is not None and price < limit_price:
                break
            remaining_shares = target_shares - consumed_shares
            if remaining_shares <= shares_at_level:
                consumed_shares += remaining_shares
                consumed_usd += remaining_shares * price
                break
            consumed_shares += shares_at_level
            consumed_usd += shares_at_level * price
        else:
            if consumed_shares < target_shares:
                return False, "insufficient_liq", 0.0
        if consumed_shares <= 0:
            return False, "insufficient_liq", 0.0
        avg_price = consumed_usd / consumed_shares
        return True, None, avg_price
```

- [ ] **Step 4: Update `_submit_order` to pass the new parameters through**

In `engine.py`, find the paper-mode short-circuit in `_submit_order` (around line 638). Currently it calls:

```python
            ok, err, avg_price = self._simulate_paper_fill(
                side=side, direction=direction,
                requested_usd=(size if side == _BUY else None),
                requested_shares=(size if side == _SELL else None),
            )
```

Change to also pass `limit_price` and `order_type`:

```python
            ok, err, avg_price = self._simulate_paper_fill(
                side=side, direction=direction,
                requested_usd=(size if side == _BUY else None),
                requested_shares=(size if side == _SELL else None),
                limit_price=price,
                order_type=order_type,
            )
```

(`price` is the `_submit_order` parameter — for GTC it's the limit price the dispatcher computed.)

- [ ] **Step 5: Run tests**

```
pytest tests/test_paper_sim_gtc_resting.py -v
```
Expected: all 6 PASS.

```
pytest -q
```
Expected: all tests PASS. Total ~124 tests. The previously-passing `tests/test_paper_fill.py` may need its expectations updated — review if it fails.

Also re-run the E2E paper test:
```
pytest tests/test_strategy_e2e_paper.py -v
```
Expected: PASS (the test should still work since it doesn't depend on specific fill behavior — it only checks no stuck orders / flat inventory at window end).

- [ ] **Step 6: Commit**

```powershell
git add engine.py tests/test_paper_sim_gtc_resting.py
git commit -m "fix(strategy-v3): paper-sim respects GTC limit price (orders rest when not crossing)"
```

---

## Verification: Re-run paper mode after all three fixes

After all three tasks land, the paper mode should produce dramatically different (more realistic) behavior:

- [ ] **Step 1: Verify .env has `STRAT_PAPER_MODE=1`**

- [ ] **Step 2: Run the server**

```powershell
python server.py 2>&1 | tee logs/strategy-v3-paper-run-fixed.log
```

Let it run for ~5-10 minutes through 1-2 windows. Then Ctrl-C.

- [ ] **Step 3: Inspect the log**

Expected differences from the prior broken run:
- Trade rate **dramatically lower** — most ticks should produce no fill because GTC bids rest on the book without crossing.
- When a fill does happen, it's because the orderbook actually moved to touch our resting bid (rare in paper mode since no synthetic taker flow).
- The "PnL=" log line shows actual fill prices, not limit prices.
- If we do see fills, the PnL is close to 0 or slightly positive (the spread we tried to capture), not the misleading +$0.40 per trade.

Compute the realized vs displayed PnL:

```bash
python -X utf8 << 'EOF'
import re
with open('logs/strategy-v3-paper-run-fixed.log', encoding='utf-8', errors='replace') as f:
    lines = f.readlines()

cycles = []
buy_fill = None
for line in lines:
    m = re.search(r'PAPER BUY (?:UP|DOWN) size=\$([\d.]+) avg_fill=([\d.]+)', line)
    if m:
        usd = float(m.group(1)); fill = float(m.group(2))
        buy_fill = fill
        continue
    m = re.search(r'PAPER SELL (?:UP|DOWN) size=([\d.]+) sh avg_fill=([\d.]+)', line)
    if m and buy_fill is not None:
        sh = float(m.group(1)); fill = float(m.group(2))
        cycles.append((buy_fill, fill, sh))
        buy_fill = None
print(f'Filled buy-sell cycles: {len(cycles)}')
total = sum((s-b)*sh for b,s,sh in cycles)
print(f'Realized PnL (actual fills): ${total:.2f}')
EOF
```

Expected: number of cycles is much lower than 200, and realized PnL is much closer to zero (positive or negative within a few dollars on $50 capital).

Acceptance: the bot should produce realistic numbers — paper-mode behavior approximates what live trading would look like, modulo the absence of synthetic taker flow against our resting orders.

---

## Self-review summary

**Spec coverage:**
- Bug 1 (BIDs above ASK) → Task 1 (cap with `STRAT_MAKER_TICK`).
- Bug 2 (logged PnL uses limit) → Task 2 (move log line post-fill, use `effective_price`).
- Bug 3 (paper sim ignores limit) → Task 3 (pass `limit_price` + `order_type`; rest GTCs that don't cross; cap walk by limit on FAK/crossed GTCs).
- Verification → re-run paper mode and confirm realistic numbers.

**Placeholder scan:** No "TBD"/"TODO"/"add error handling" in any step. All code blocks are concrete and ready to paste.

**Type consistency:**
- `MakerParams.maker_tick: float` used in `desired_quotes` and constructed in `engine.py::_check_strategy`.
- `_simulate_paper_fill(limit_price: Optional[float] = None, order_type: str = "FAK")` matches the call site in `_submit_order` (which passes `price` and `order_type`).
- `_place_sell` log line ordering: intent log before submit, PnL log after `effective_price` is computed.

**Plan complete.**
