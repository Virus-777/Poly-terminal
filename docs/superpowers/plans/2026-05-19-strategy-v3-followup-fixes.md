# Strategy v3 Follow-up Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the four critical/important gaps surfaced by the final code review of branch `feat/strategy-v3` so the hybrid maker strategy is genuinely live-deployable.

**Architecture:** Five focused TDD tasks: (1) GTC orders no longer credit phantom inventory on post; (2) `_worker_positions_loop` detects fills and credits inventory + cleans up tracked orders; (3) `_place_buy/_sell` `auto.busy` reset is parameterized so dispatchers can manage the lock end-to-end; (4) daily-loss / consec-loss / single-window kill switches wired into rotation and orchestrator; (5) fix the `test_manual_buy_rejects_when_clob_unauthenticated` test for paper-mode + clean a stale comment.

**Tech Stack:** Same as main plan — Python 3.13 stdlib + py_clob_client_v2, pytest + pytest-asyncio.

**Prior plan:** `docs/superpowers/plans/2026-05-19-hybrid-maker-strategy-v3.md`
**Spec:** `docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md`

---

## Task 1: Decouple GTC posts from inventory credit

**Files:**
- Modify: `engine.py` (`_place_buy`)
- Test: `tests/test_place_buy_gtc.py` (new)

The current `_place_buy` credits `actual_size / effective_price` shares to `auto.inventory` on ANY successful `_submit_order` return — including a GTC post that hasn't filled. For GTC orders, only the immediately-matched portion (`size_matched` from the response, surfaced as `fill_price > 0` paired with `actual_size`) is real fill. The rest is resting on the book.

The simplest correct rule: for GTC, only credit inventory if `fill_price > 0` (the response told us something filled at that price). For FAK, the existing behavior is correct (FAK is fill-or-cancel-residual; whatever `_submit_order` confirms is real fill).

- [ ] **Step 1: Write the failing test**

Create `tests/test_place_buy_gtc.py`:

```python
"""Tests for the GTC vs FAK inventory-credit accounting in _place_buy.

The strategy v3 maker strategy posts GTC bids and relies on them NOT
being credited as filled inventory until they actually match. This test
locks in that behavior.
"""

import asyncio
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket


def _seed_market(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.btc_price = 101.0
    eng.state.balance = 100.0
    eng.state.up_asks = {0.50: 100.0}
    eng.state.down_asks = {0.50: 100.0}


@pytest.mark.asyncio
async def test_gtc_post_with_zero_fill_does_not_credit_inventory(monkeypatch):
    """A GTC post that didn't match anything (fill_price=0.0) leaves inventory flat."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()  # truthy stand-in
    # _submit_order returns (True, "oid-123", 0.0) — order posted but not filled.
    with patch.object(eng, "_submit_order", return_value=(True, "oid-123", 0.0)):
        ok, oid, fill = await eng._place_buy(
            "UP", "0xUP", 0.49, 5.0, "GTC", "MAKER_BID",
        )
    assert ok is True
    assert oid == "oid-123"
    assert eng.state.auto.inventory.shares_up == 0.0
    assert eng.state.auto.inventory.shares_down == 0.0


@pytest.mark.asyncio
async def test_gtc_post_with_partial_fill_credits_partial(monkeypatch):
    """A GTC post that partially matched (fill_price > 0) credits the matched portion."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    # fill_price=0.50 means _submit_order observed a fill at 50¢/share. The
    # crediting must be based on size_matched, not the full posted size.
    # For this test we treat fill_price as the per-share avg and size as
    # the posted USDC; the implementation should reconcile this via the
    # CLOB response's actual size_matched (Task 2 adds the proper reconciler).
    # For now we only assert: when fill_price>0 some inventory gets credited.
    with patch.object(eng, "_submit_order", return_value=(True, "oid-456", 0.50)):
        ok, _oid, _fill = await eng._place_buy(
            "UP", "0xUP", 0.50, 5.0, "GTC", "MAKER_BID",
        )
    assert ok is True
    # The conservative credit for a GTC at fill_price>0 is actual_size/fill_price
    # — this is the EXISTING behavior, just restricted to fill_price>0 only.
    assert eng.state.auto.inventory.shares_up > 0


@pytest.mark.asyncio
async def test_fak_post_credits_inventory_regardless_of_fill_price(monkeypatch):
    """FAK orders ALWAYS credit on `ok` since FAK is atomic match-or-cancel."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    with patch.object(eng, "_submit_order", return_value=(True, "oid-789", 0.0)):
        ok, _oid, _fill = await eng._place_buy(
            "UP", "0xUP", 0.50, 5.0, "FAK", "MOMENT",
        )
    assert ok is True
    # FAK keeps existing semantics: any ok=True means the matched portion is real.
    # Using effective_price = token_price (when fill_price=0).
    assert eng.state.auto.inventory.shares_up > 0
```

- [ ] **Step 2: Run tests, verify they fail**

Run from `e:\Work\btc-5m`:
```
pytest tests/test_place_buy_gtc.py -v
```
Expected: `test_gtc_post_with_zero_fill_does_not_credit_inventory` FAILS (inventory.shares_up is 10.0, not 0.0). The other two PASS already because they assert "> 0" which the current code satisfies.

- [ ] **Step 3: Modify `_place_buy` in engine.py**

Find `_place_buy` (around line 367). Locate the block at line 407:
```python
if ok:
    shares = round(actual_size / effective_price, 6) if effective_price else 0.0
    inv = self.state.auto.inventory
    ...
```

Change the condition so GTC orders only credit inventory when there was an actual fill (signaled by `fill_price > 0`):

```python
# For FAK orders, ok=True means the matched portion is final (FAK cancels
# the unfilled residual). Credit inventory unconditionally.
# For GTC orders, ok=True only means the order POSTED; the actual filled
# portion is reflected in fill_price (>0 if any immediate match, 0.0 if
# the bid is fully resting). Inventory is credited by _reconcile_open_orders
# (Task 2) when size_matched changes on the open order, not here.
gtc_resting = (order_type == "GTC" and fill_price <= 0.0)
if ok and not gtc_resting:
    shares = round(actual_size / effective_price, 6) if effective_price else 0.0
    inv = self.state.auto.inventory
    ...
```

Wrap the existing inventory-credit block under `if ok and not gtc_resting:` and leave the rest (buy_count increment, _cond_balance bump, _emit_trade) at the `if ok:` level so trade events are still emitted for GTC posts.

Concretely the diff:

```python
            if ok:
                gtc_resting = (order_type == "GTC" and fill_price <= 0.0)
                if not gtc_resting:
                    shares = round(actual_size / effective_price, 6) if effective_price else 0.0
                    inv = self.state.auto.inventory
                    fills_ts = time.time()
                    if direction == "UP":
                        total_shares = inv.shares_up + shares
                        if total_shares > 0:
                            inv.entry_up_price = (
                                (inv.entry_up_price * inv.shares_up + effective_price * shares)
                                / total_shares
                            )
                        inv.shares_up = total_shares
                        inv.entry_up_ts = fills_ts
                    else:
                        total_shares = inv.shares_down + shares
                        if total_shares > 0:
                            inv.entry_down_price = (
                                (inv.entry_down_price * inv.shares_down + effective_price * shares)
                                / total_shares
                            )
                        inv.shares_down = total_shares
                        inv.entry_down_ts = fills_ts
                    self.state.auto.buy_count += 1
                    prior_shares = (self._cond_balance.get(token_id) or (0.0, 0.0))[0]
                    self._cond_balance[token_id] = (prior_shares + shares, time.time())
                self._emit_trade(
                    action="buy", direction=direction, reason=label,
                    price=effective_price, size=actual_size, status="confirmed",
                )
```

- [ ] **Step 4: Run tests, expect all 3 PASS**

Run: `pytest tests/test_place_buy_gtc.py -v`
Expected: 3 PASS.

- [ ] **Step 5: Run the full suite for regressions**

Run: `pytest -q`
Expected: 94 prior passing + 3 new = 97 passing. Same single pre-existing failure (`test_manual_buy_rejects_when_clob_unauthenticated` — fixed in Task 5).

- [ ] **Step 6: Commit**

```powershell
git add engine.py tests/test_place_buy_gtc.py
git commit -m "fix(strategy-v3): do not credit inventory for resting GTC posts"
```

---

## Task 2: Fill detection in `_worker_positions_loop`

**Files:**
- Modify: `engine.py` (`_worker_positions_loop` + new helper `_reconcile_open_orders_v3`)
- Test: `tests/test_reconcile_open_orders_v3.py` (new)

After Task 1, GTC posts don't credit inventory. When a resting GTC bid actually fills (size_matched > 0 on a subsequent CLOB `get_open_orders` poll), the engine must:
1. Compute the delta in `size_matched` since last poll.
2. Credit that delta to `auto.inventory.shares_up/down` with proper VWAP entry price.
3. If the order is fully filled (`size_matched >= original_size`), mark `OpenOrderTrack.status = "FILLED"` and remove from `auto.open_orders_v3`.

The existing `_refresh_orders` already calls `self._clob.get_open_orders(OpenOrderParams())` and parses the response — we extend it (or add a helper invoked next to it) that does the reconcile.

- [ ] **Step 1: Add `size_matched_observed` field to OpenOrderTrack**

In `models.py`, find the `OpenOrderTrack` dataclass and add one more field:

```python
@dataclass
class OpenOrderTrack:
    client_id:    str
    token:        str
    side:         str
    price:        float
    size:         float
    posted_ts:    float
    spot_at_post: float
    status:       str = "POSTED"
    size_matched_observed: float = 0.0  # last-known size_matched from CLOB poll
```

Update the existing `tests/test_strategy_models.py::test_open_order_track_defaults` to also assert:
```python
    assert t.size_matched_observed == 0.0
```

- [ ] **Step 2: Write the failing test**

Create `tests/test_reconcile_open_orders_v3.py`:

```python
"""Tests for BotEngine._reconcile_open_orders_v3 fill-detection logic.

The maker strategy posts GTC bids that may fill incrementally. This
reconciler runs inside _worker_positions_loop and translates size_matched
deltas observed in get_open_orders into auto.inventory credits.
"""

import time
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket, OpenOrderTrack


def _seed(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )


def test_no_open_orders_v3_is_noop():
    eng = BotEngine()
    _seed(eng)
    eng._reconcile_open_orders_v3([])
    assert eng.state.auto.inventory.is_flat()


def test_first_observation_credits_size_matched():
    """First time we see size_matched > 0 on a tracked order, credit the delta."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    # CLOB returned this order with size_matched=2.5 (USDC matched)
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 2.5, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    # 2.5 USDC at 0.49 = ~5.10 shares
    assert eng.state.auto.inventory.shares_up > 5.0
    assert eng.state.auto.inventory.shares_up < 5.2
    assert eng.state.auto.inventory.entry_up_price == pytest.approx(0.49, abs=1e-6)
    assert eng.state.auto.open_orders_v3["oid-1"].size_matched_observed == pytest.approx(2.5)


def test_subsequent_observation_credits_only_delta():
    """When size_matched grows from 2.5 to 4.0, credit only the +1.5 delta."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
        size_matched_observed=2.5,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    eng.state.auto.inventory.shares_up = 5.10204  # ~2.5/0.49
    eng.state.auto.inventory.entry_up_price = 0.49
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 4.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    # Delta of 1.5 USDC at 0.49 = ~3.06 more shares → total ~8.16
    assert eng.state.auto.inventory.shares_up == pytest.approx(5.10204 + 1.5/0.49, abs=0.01)


def test_fully_filled_order_marked_and_removed():
    """When size_matched >= original_size, status=FILLED and order removed from open_orders_v3."""
    eng = BotEngine()
    _seed(eng)
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="BUY",
        price=0.49, size=5.0, posted_ts=time.time(), spot_at_post=100.0,
        size_matched_observed=0.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 5.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    assert "oid-1" not in eng.state.auto.open_orders_v3


def test_untracked_order_id_is_ignored():
    """If get_open_orders returns an id we don't track, do nothing."""
    eng = BotEngine()
    _seed(eng)
    eng._reconcile_open_orders_v3([
        {"id": "untracked", "size_matched": 1.0, "original_size": 5.0, "asset_id": "0xUP"},
    ])
    assert eng.state.auto.inventory.is_flat()


def test_sell_order_decrements_inventory_on_fill():
    """A tracked SELL with size_matched delta decrements inventory.shares_up."""
    eng = BotEngine()
    _seed(eng)
    eng.state.auto.inventory.shares_up = 10.0
    eng.state.auto.inventory.entry_up_price = 0.49
    track = OpenOrderTrack(
        client_id="oid-1", token="0xUP", side="SELL",
        price=0.52, size=10.0, posted_ts=time.time(), spot_at_post=100.0,
    )
    eng.state.auto.open_orders_v3["oid-1"] = track
    # size_matched for a SELL is in shares (not USDC). Plan assumption.
    eng._reconcile_open_orders_v3([
        {"id": "oid-1", "size_matched": 4.0, "original_size": 10.0, "asset_id": "0xUP"},
    ])
    assert eng.state.auto.inventory.shares_up == pytest.approx(6.0)
```

- [ ] **Step 3: Run tests, verify they fail**

Run: `pytest tests/test_reconcile_open_orders_v3.py -v`
Expected: FAIL with `AttributeError: 'BotEngine' object has no attribute '_reconcile_open_orders_v3'`.

- [ ] **Step 4: Add `_reconcile_open_orders_v3` method to BotEngine**

Find `_refresh_orders` (around line 1668). Add a new helper method directly after it:

```python
    def _reconcile_open_orders_v3(self, raw_orders: list[dict]) -> None:
        """Reconcile auto.open_orders_v3 against CLOB get_open_orders snapshot.

        For each tracked OpenOrderTrack:
          - If the CLOB no longer reports it: assume fully matched or
            externally cancelled. Drop the entry; inventory is reconciled
            via the size_matched delta seen on the LAST poll where it was
            still present (handled by the size_matched_observed cache).
          - Else: compute delta = current_size_matched - track.size_matched_observed.
            For BUY: shares_credit = delta / price; add to inventory.shares_<side>,
            update VWAP entry.
            For SELL: shares_debit = delta (size_matched is in shares for sells);
            decrement inventory.shares_<side>, clear entry_price if zero.

        size_matched semantics (per Polymarket CLOB API):
          - BUY: size_matched is USDC amount matched (price × shares).
          - SELL: size_matched is shares matched.
        """
        by_id = {o.get("id", ""): o for o in raw_orders if o.get("id")}
        m = self.state.market
        if m is None:
            return
        for cid in list(self.state.auto.open_orders_v3.keys()):
            track = self.state.auto.open_orders_v3[cid]
            o = by_id.get(cid)
            if o is None:
                # The CLOB no longer reports this order. Either fully filled
                # or externally cancelled. Drop the tracker; do not infer
                # additional fill (the last delta we observed was already
                # credited; if the final tail filled we'd miss it but the
                # next _refresh_cond_balance pass will reconcile via the
                # on-chain CONDITIONAL balance).
                track.status = "FILLED"
                del self.state.auto.open_orders_v3[cid]
                continue
            cur_size_matched = float(o.get("size_matched", 0))
            delta = cur_size_matched - track.size_matched_observed
            if delta > 0:
                inv = self.state.auto.inventory
                is_up = (track.token == m.up_token)
                if track.side == "BUY":
                    shares_credit = round(delta / track.price, 6) if track.price > 0 else 0.0
                    if is_up:
                        total = inv.shares_up + shares_credit
                        if total > 0:
                            inv.entry_up_price = (
                                (inv.entry_up_price * inv.shares_up + track.price * shares_credit)
                                / total
                            )
                        inv.shares_up = total
                        inv.entry_up_ts = time.time()
                    else:
                        total = inv.shares_down + shares_credit
                        if total > 0:
                            inv.entry_down_price = (
                                (inv.entry_down_price * inv.shares_down + track.price * shares_credit)
                                / total
                            )
                        inv.shares_down = total
                        inv.entry_down_ts = time.time()
                else:  # SELL — delta is in shares
                    shares_debit = delta
                    if is_up:
                        inv.shares_up = max(0.0, inv.shares_up - shares_debit)
                        if inv.shares_up == 0:
                            inv.entry_up_price = 0.0
                    else:
                        inv.shares_down = max(0.0, inv.shares_down - shares_debit)
                        if inv.shares_down == 0:
                            inv.entry_down_price = 0.0
            track.size_matched_observed = cur_size_matched
            # Fully filled?
            original_size = float(o.get("original_size", 0))
            if original_size > 0 and cur_size_matched >= original_size:
                track.status = "FILLED"
                del self.state.auto.open_orders_v3[cid]
```

- [ ] **Step 5: Wire `_reconcile_open_orders_v3` into `_worker_positions_loop` slow tier**

In `_worker_positions_loop`, find the call to `await asyncio.to_thread(self._refresh_orders)` (around line 1625). The `_refresh_orders` already fetches and stores raw orders to `self.state.open_orders`. We can either:
- Add a second `get_open_orders` call (wasteful).
- Refactor `_refresh_orders` to also pass the raw list to `_reconcile_open_orders_v3`.

Choose the second. Modify `_refresh_orders` so that AFTER it sets `self.state.open_orders = orders` and broadcasts, it ALSO calls:

```python
            try:
                self._reconcile_open_orders_v3(raw)
            except Exception as e:
                self.log("auto", f"reconcile_open_orders_v3 failed: {e}", "error")
```

Place this immediately after the existing `self.broadcast({"type": "orders", ...})` block inside `_refresh_orders`.

- [ ] **Step 6: Run tests for both task 1 and 2**

```
pytest tests/test_place_buy_gtc.py tests/test_reconcile_open_orders_v3.py tests/test_strategy_models.py -v
```
Expected: all PASS.

Also run full suite:
```
pytest -q
```
Expected: 100+ tests passing, same pre-existing failure.

- [ ] **Step 7: Commit**

```powershell
git add engine.py models.py tests/test_reconcile_open_orders_v3.py tests/test_strategy_models.py
git commit -m "feat(strategy-v3): add fill detection via _reconcile_open_orders_v3"
```

---

## Task 3: Fix `auto.busy` re-entry race in dispatchers

**Files:**
- Modify: `engine.py` (`_place_buy`, `_place_sell`, `_fire_complement`, `_dispatch_endgame`, `_dispatch_maker_post`)
- Test: `tests/test_auto_busy_race.py` (new)

`_place_buy` / `_place_sell` reset `auto.busy = False` in their `finally:` block. The v3 dispatchers `_fire_complement` / `_dispatch_endgame` / `_dispatch_maker_post` each call into `_place_buy` / `_place_sell` and then perform additional state mutations (e.g., registering an `OpenOrderTrack`). Between `_place_buy`'s finally and the dispatcher's last instruction, `auto.busy` is False — meaning the next Pyth tick can fire `_check_strategy` and post a duplicate quote before the order is registered.

The fix: add a `manage_busy: bool = True` parameter to `_place_buy` / `_place_sell`. When called from a dispatcher, pass `manage_busy=False`. The dispatcher is responsible for resetting busy in its own `finally`.

- [ ] **Step 1: Write the failing test**

Create `tests/test_auto_busy_race.py`:

```python
"""Tests for the auto.busy interlock during v3 dispatcher coroutines.

After a v3 dispatcher (e.g., _dispatch_maker_post) calls _place_buy and
registers the resulting OpenOrderTrack, auto.busy MUST remain True
until the dispatcher returns. Otherwise a concurrent Pyth tick can
fire _check_strategy and double-post.
"""

import asyncio
from unittest.mock import patch

import pytest

from engine import BotEngine
from models import BtcMarket
from strategy_maker import QuoteAction


def _seed_market(eng: BotEngine) -> None:
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=99999999999.0,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.btc_price = 101.0
    eng.state.balance = 100.0
    eng.state.up_asks = {0.50: 100.0}


@pytest.mark.asyncio
async def test_dispatch_maker_post_holds_busy_through_track_registration(monkeypatch):
    """auto.busy is True from before _place_buy until after the OpenOrderTrack is added."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    eng = BotEngine()
    _seed_market(eng)
    eng.state.auto.busy = True  # set by orchestrator before calling _dispatch_maker_post

    captured_busy_values: list[bool] = []

    async def fake_place_buy(*args, **kwargs):
        # Snapshot busy state inside _place_buy: it MUST still be True
        # (manage_busy=False means the dispatcher owns the lock).
        captured_busy_values.append(eng.state.auto.busy)
        return True, "oid-x", 0.0

    eng._place_buy = fake_place_buy

    action = QuoteAction(kind="POST", token="0xUP", side="BUY", price=0.49, size=5.0)
    await eng._dispatch_maker_post(action, eng.state.market, spot_now=101.0)

    # Inside _place_buy, busy stayed True.
    assert captured_busy_values == [True]
    # After dispatcher returns, busy is released.
    assert eng.state.auto.busy is False
    # The track was registered while busy was held.
    assert "oid-x" in eng.state.auto.open_orders_v3


@pytest.mark.asyncio
async def test_place_buy_default_resets_busy(monkeypatch):
    """When called directly (e.g., from manual REST handler), _place_buy still resets busy."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", False)
    eng = BotEngine()
    _seed_market(eng)
    eng._clob = object()
    eng.state.auto.busy = True
    with patch.object(eng, "_submit_order", return_value=(True, "oid-y", 0.0)):
        await eng._place_buy("UP", "0xUP", 0.50, 5.0, "FAK", "MANUAL")
    assert eng.state.auto.busy is False  # default manage_busy=True applied
```

- [ ] **Step 2: Run tests, verify they fail**

Run: `pytest tests/test_auto_busy_race.py -v`
Expected: `test_dispatch_maker_post_holds_busy_through_track_registration` FAILS (captured_busy_values is `[False]` because current `_place_buy` resets busy in its finally before returning, AND the test's fake `_place_buy` replaces the real one entirely so busy state may differ — actually with current code the dispatcher pattern is: set busy True externally before calling ensure_future, then _dispatch_maker_post awaits _place_buy which resets busy=False in its finally before the dispatcher's track-registration completes). The second test should already pass with the current code.

(If the first test gets confused because the fake `_place_buy` doesn't perform the legacy busy-reset, that's actually what we want to verify: the v3 path's `manage_busy=False` semantics. The test is checking that when the dispatcher controls busy, it stays True throughout.)

- [ ] **Step 3: Add `manage_busy` parameter to `_place_buy` and `_place_sell`**

Modify `_place_buy` signature (around line 367):

```python
    async def _place_buy(
        self, direction: str, token_id: str, token_price: float,
        size: float, order_type: str, label: str,
        *, manage_busy: bool = True,
    ) -> tuple[bool, Optional[str], float]:
        if manage_busy:
            self.state.auto.busy = True
        try:
            ...
            return ok, err, fill_price
        finally:
            if manage_busy:
                self.state.auto.busy = False
                self._broadcast_auto_state()
```

Apply the same pattern to `_place_sell` (around line 455). The dispatcher path will pass `manage_busy=False`; all other call sites (manual REST endpoints, paper-fill simulator helpers, the FAK exits in endgame) pass nothing and get the default `True`.

- [ ] **Step 4: Update v3 dispatchers to use `manage_busy=False` and own the lock**

For each of `_fire_complement`, `_dispatch_endgame`, `_dispatch_maker_post`: wrap in try/finally, pass `manage_busy=False` to `_place_buy/_place_sell`, reset `auto.busy = False` in the `finally`.

`_fire_complement`:

```python
    async def _fire_complement(self, arb, up_token: str, down_token: str) -> None:
        """Two simultaneous FAK BUYs for a complement-arb opportunity."""
        try:
            size_up   = arb.shares * arb.buy_up_at
            size_down = arb.shares * arb.buy_down_at
            await asyncio.gather(
                self._place_buy("UP",   up_token,   arb.buy_up_at,   size_up,   "FAK", "COMPLEMENT_ARB", manage_busy=False),
                self._place_buy("DOWN", down_token, arb.buy_down_at, size_down, "FAK", "COMPLEMENT_ARB", manage_busy=False),
                return_exceptions=True,
            )
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()
```

`_dispatch_endgame`:

```python
    async def _dispatch_endgame(self, action, market) -> None:
        """Translate one EndgameAction into the engine call."""
        from strategy_endgame import EndgameAction
        try:
            if not isinstance(action, EndgameAction):
                self.log("auto", f"endgame: unknown action {action}", "error")
                return
            if action.kind == "FAK_SELL":
                direction = "UP" if action.token == market.up_token else "DOWN"
                await self._place_sell(direction, action.token, action.price, action.size, "FAK", action.reason, manage_busy=False)
            elif action.kind == "GTC_BUY":
                direction = "UP" if action.token == market.up_token else "DOWN"
                await self._place_buy(direction, action.token, action.price, action.size * action.price, "GTC", action.reason, manage_busy=False)
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()
```

`_dispatch_maker_post`:

```python
    async def _dispatch_maker_post(self, action, market, spot_now: float) -> None:
        """Translate one maker POST QuoteAction into _place_buy / _place_sell."""
        from strategy_maker import QuoteAction
        from models import OpenOrderTrack
        try:
            assert isinstance(action, QuoteAction)
            direction = "UP" if action.token == market.up_token else "DOWN"
            if action.side == "BUY":
                ok, cid, _fill = await self._place_buy(
                    direction, action.token, action.price, action.price * action.size,
                    "GTC", "MAKER_BID", manage_busy=False,
                )
            else:
                ok, cid, _fill = await self._place_sell(
                    direction, action.token, action.price, action.size,
                    "GTC", "MAKER_ASK", manage_busy=False,
                )
            if ok and cid:
                self.state.auto.open_orders_v3[cid] = OpenOrderTrack(
                    client_id=cid,
                    token=action.token,
                    side=action.side,
                    price=action.price,
                    size=action.size,
                    posted_ts=time.time(),
                    spot_at_post=spot_now,
                )
        finally:
            self.state.auto.busy = False
            self._broadcast_auto_state()
```

- [ ] **Step 5: Run tests**

```
pytest tests/test_auto_busy_race.py -v
pytest -q
```
Expected: both new tests PASS. Full suite remains at +3 from prior tasks.

- [ ] **Step 6: Commit**

```powershell
git add engine.py tests/test_auto_busy_race.py
git commit -m "fix(strategy-v3): hold auto.busy through v3 dispatcher coroutines via manage_busy flag"
```

---

## Task 4: Wire daily-loss, consec-loss, single-window kill switches

**Files:**
- Modify: `engine.py` (`_check_strategy`, `_on_market_rotation`, `_place_sell`)
- Test: `tests/test_risk_envelope.py` (new)

Currently `auto.daily_loss_kill_at`, `auto.consec_losing_windows`, `auto.daily_loss`, `auto.window_entry_balance` exist as state fields but only `daily_loss_kill_at` is *read* (in `_check_strategy`). None are written. This task wires the three kills end-to-end.

Approach:
- **Window P&L tracking:** `auto.window_entry_balance` is set to `auto.realized_pnl_today` at the start of each window (in `_on_market_rotation`). The current window's P&L is `auto.realized_pnl_today - auto.window_entry_balance`.
- **Single-window kill:** in `_check_strategy`, if `current_window_pnl < -STRAT_SINGLE_WINDOW_KILL`, force-flat inventory and set `auto.pause_until_ts = m.end_ts` (skip rest of this window).
- **Consec-loss kill:** in `_on_market_rotation`, when the previous window resolves, compute `window_pnl = realized_pnl_today - window_entry_balance`. If `< 0`, increment `consec_losing_windows`; if `> 0`, reset to 0. If counter reaches `STRAT_CONSEC_LOSS_KILL`, set `pause_until_ts = now + 1800` (30 minutes).
- **Daily-loss kill:** track `auto.daily_loss = max(0.0, -auto.realized_pnl_today)`. When `daily_loss > STRAT_DAILY_LOSS_KILL`, set `daily_loss_kill_at = now`. Daily kill stays until manual reset (operator restart).

- [ ] **Step 1: Add `STRAT_CONSEC_LOSS_KILL` and `STRAT_SINGLE_WINDOW_KILL` to the engine.py config import**

In the `from config import (...)` block, ensure these are imported (they may already be — verify):

```
STRAT_CONSEC_LOSS_KILL,
STRAT_SINGLE_WINDOW_KILL,
```

- [ ] **Step 2: Write failing tests**

Create `tests/test_risk_envelope.py`:

```python
"""Tests for the strategy v3 risk-envelope kill switches.

Three kills:
- Single-window:   force-flat + pause when current_window_pnl < -STRAT_SINGLE_WINDOW_KILL
- Consec-loss:     30-min pause after STRAT_CONSEC_LOSS_KILL losing windows in a row
- Daily-loss:      no new posts for the rest of the calendar day at -STRAT_DAILY_LOSS_KILL realized loss
"""

import time
from unittest.mock import AsyncMock

import pytest

from engine import BotEngine
from models import BtcMarket, InventoryState


def _seed_market(eng: BotEngine, T_remaining: float = 150.0) -> None:
    end_ts = time.time() + T_remaining
    eng.state.market = BtcMarket(
        slug="btc-updown-5m-test",
        condition_id="0xCID",
        up_token="0xUP", down_token="0xDN",
        end_ts=end_ts,
        up_price=0.5, down_price=0.5,
    )
    eng.state.target_price = 100.0
    eng.state.btc_price = 100.0
    eng.state.up_bids   = {0.48: 100.0}
    eng.state.up_asks   = {0.52: 100.0}
    eng.state.down_bids = {0.48: 100.0}
    eng.state.down_asks = {0.52: 100.0}
    eng.state.spot_history.clear()
    for i in range(60):
        eng.state.spot_history.append((time.time() - 60 + i, 100.0 + 0.01 * (i % 3 - 1)))


@pytest.mark.asyncio
async def test_single_window_kill_force_flats_and_pauses(monkeypatch):
    """When window P&L drops below -STRAT_SINGLE_WINDOW_KILL, force-flat + pause to window end."""
    monkeypatch.setattr("engine.STRAT_PAPER_MODE", True)
    monkeypatch.setattr("engine.STRAT_SINGLE_WINDOW_KILL", 5.0)
    eng = BotEngine()
    _seed_market(eng, T_remaining=120.0)
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -6.0   # window P&L = -6, beyond -5 threshold
    eng.state.auto.inventory = InventoryState(
        shares_up=10.0, entry_up_price=0.50, entry_up_ts=time.time(),
    )
    eng._place_sell = AsyncMock(return_value=(True, None, 0.0))
    eng._place_buy = AsyncMock(return_value=(True, None, 0.0))
    eng._cancel_order = AsyncMock(return_value=True)

    await eng._check_strategy(time.time(), 100.0, [100.0])

    # Force-flat was called.
    eng._place_sell.assert_called()
    # Pause is set to window end.
    assert eng.state.auto.pause_until_ts >= eng.state.market.end_ts - 1


def test_on_market_rotation_increments_consec_losing_windows(monkeypatch):
    """Rotation where realized_pnl_today decreased → consec_losing_windows++."""
    monkeypatch.setattr("engine.STRAT_CONSEC_LOSS_KILL", 5)
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -1.5    # losing window
    eng.state.auto.consec_losing_windows = 2
    eng._on_market_rotation(_old_slug=None, _new_market=None)
    assert eng.state.auto.consec_losing_windows == 3


def test_on_market_rotation_resets_consec_on_winning_window(monkeypatch):
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = 0.5     # winning window
    eng.state.auto.consec_losing_windows = 4
    eng._on_market_rotation(_old_slug=None, _new_market=None)
    assert eng.state.auto.consec_losing_windows == 0


def test_consec_loss_threshold_triggers_pause(monkeypatch):
    """Reaching consec_loss_kill → set pause_until_ts = now + 1800."""
    monkeypatch.setattr("engine.STRAT_CONSEC_LOSS_KILL", 5)
    eng = BotEngine()
    eng.state.auto.window_entry_balance = 0.0
    eng.state.auto.realized_pnl_today = -0.5
    eng.state.auto.consec_losing_windows = 4   # this rotation will push to 5
    t0 = time.time()
    eng._on_market_rotation(_old_slug=None, _new_market=None)
    assert eng.state.auto.consec_losing_windows == 5
    assert eng.state.auto.pause_until_ts >= t0 + 1799


def test_daily_loss_kill_triggers_when_loss_exceeds_threshold(monkeypatch):
    """When -realized_pnl_today > STRAT_DAILY_LOSS_KILL, set daily_loss_kill_at."""
    monkeypatch.setattr("engine.STRAT_DAILY_LOSS_KILL", 15.0)
    eng = BotEngine()
    eng.state.auto.realized_pnl_today = -16.0
    eng.state.auto.daily_loss_kill_at = 0.0
    eng._maybe_trip_daily_kill()
    assert eng.state.auto.daily_loss_kill_at > 0.0


def test_daily_loss_kill_not_triggered_when_within_threshold(monkeypatch):
    monkeypatch.setattr("engine.STRAT_DAILY_LOSS_KILL", 15.0)
    eng = BotEngine()
    eng.state.auto.realized_pnl_today = -10.0
    eng.state.auto.daily_loss_kill_at = 0.0
    eng._maybe_trip_daily_kill()
    assert eng.state.auto.daily_loss_kill_at == 0.0
```

- [ ] **Step 3: Run tests, verify they fail**

```
pytest tests/test_risk_envelope.py -v
```
Expected: all 6 FAIL (`_maybe_trip_daily_kill` doesn't exist; rotation handler doesn't increment counters; single-window kill not implemented).

- [ ] **Step 4: Add `_maybe_trip_daily_kill` helper**

In `engine.py`, near the other strategy v3 helpers (`_maybe_recompute_sigma` etc.), add:

```python
    def _maybe_trip_daily_kill(self) -> None:
        """Set auto.daily_loss_kill_at if realized loss exceeds STRAT_DAILY_LOSS_KILL.

        Idempotent: once tripped, the timestamp is not overwritten on subsequent calls.
        """
        if self.state.auto.daily_loss_kill_at > 0:
            return
        loss = -self.state.auto.realized_pnl_today
        if loss > STRAT_DAILY_LOSS_KILL:
            self.state.auto.daily_loss_kill_at = time.time()
            self.log(
                "auto",
                f"DAILY-LOSS KILL: realized=-${loss:.2f} > limit=${STRAT_DAILY_LOSS_KILL:.2f}",
                "error",
            )
```

Call `self._maybe_trip_daily_kill()` from `_place_sell` immediately after `realized_pnl_today` is updated. Find the place in `_place_sell` where `self.state.auto.realized_pnl_today += pnl` (or similar) and add the helper call right after.

- [ ] **Step 5: Add single-window kill check to `_check_strategy`**

In `_check_strategy`, immediately after the existing `if now < auto.pause_until_ts: return` short-circuit, add:

```python
        # Single-window kill: if this window's mark-to-realized P&L is below
        # the threshold, force-flat all inventory and pause until window end.
        window_pnl = auto.realized_pnl_today - auto.window_entry_balance
        if window_pnl < -STRAT_SINGLE_WINDOW_KILL:
            if not auto.inventory.is_flat():
                self.log(
                    "auto",
                    f"SINGLE-WINDOW KILL: pnl=${window_pnl:.2f} < limit=-${STRAT_SINGLE_WINDOW_KILL:.2f}",
                    "warn",
                )
                # Fire force-flat on each held side, then pause to window end.
                if auto.inventory.shares_up > 0:
                    top_bid = max(self.state.up_bids.keys()) if self.state.up_bids else 0.0
                    if top_bid > 0:
                        auto.busy = True
                        asyncio.ensure_future(self._place_sell(
                            "UP", m.up_token, top_bid, auto.inventory.shares_up,
                            "FAK", "SINGLE_WINDOW_KILL",
                        ))
                if auto.inventory.shares_down > 0:
                    top_bid = max(self.state.down_bids.keys()) if self.state.down_bids else 0.0
                    if top_bid > 0:
                        auto.busy = True
                        asyncio.ensure_future(self._place_sell(
                            "DOWN", m.down_token, top_bid, auto.inventory.shares_down,
                            "FAK", "SINGLE_WINDOW_KILL",
                        ))
            auto.pause_until_ts = m.end_ts
            return
```

- [ ] **Step 6: Wire consec-loss into `_on_market_rotation`**

Find `_on_market_rotation` in `engine.py`. It already resets `auto.inventory`, `auto.open_orders_v3`, etc. Add the consec-loss logic BEFORE resetting `window_entry_balance`:

```python
        # Consec-loss kill: bookkeep prior window's P&L.
        prior_window_pnl = self.state.auto.realized_pnl_today - self.state.auto.window_entry_balance
        if prior_window_pnl < 0:
            self.state.auto.consec_losing_windows += 1
        elif prior_window_pnl > 0:
            self.state.auto.consec_losing_windows = 0
        if self.state.auto.consec_losing_windows >= STRAT_CONSEC_LOSS_KILL:
            self.state.auto.pause_until_ts = time.time() + 1800.0
            self.log(
                "auto",
                f"CONSEC-LOSS KILL: {self.state.auto.consec_losing_windows} losing windows → pause 30m",
                "warn",
            )

        # Reset window state for the new window.
        self.state.auto.window_entry_balance = self.state.auto.realized_pnl_today
```

Note: the existing rotation reset of inventory/open_orders_v3/sigma_state stays. Add the consec-loss block above it, and the `window_entry_balance` reset goes wherever the existing one is (just verify it's still present).

Also: `_on_market_rotation` may or may not take args `_old_slug` and `_new_market`. Match whatever the existing signature is. The test calls `eng._on_market_rotation(_old_slug=None, _new_market=None)` — if the actual signature differs, update the test prompt's call accordingly.

- [ ] **Step 7: Run all tests**

```
pytest tests/test_risk_envelope.py -v
pytest -q
```
Expected: all 6 risk-envelope tests PASS; full suite +6 from this task, no regressions.

- [ ] **Step 8: Commit**

```powershell
git add engine.py tests/test_risk_envelope.py
git commit -m "feat(strategy-v3): wire daily-loss, consec-loss, single-window kill switches"
```

---

## Task 5: Fix paper-mode-broken test + small cleanups

**Files:**
- Modify: `tests/test_server_rest.py` (one test)
- Modify: `engine.py` (one stale comment)

Final small fixes.

- [ ] **Step 1: Fix `test_manual_buy_rejects_when_clob_unauthenticated`**

The test asserts `503` when `_clob is None`, but `_require_clob()` in `server.py` returns early (no raise) when `STRAT_PAPER_MODE` is true. The test must force paper mode off for the duration.

Edit `tests/test_server_rest.py` — replace the test body with:

```python
@pytest.mark.asyncio
async def test_manual_buy_rejects_when_clob_unauthenticated(monkeypatch):
    from server import app, engine
    monkeypatch.setattr("server.STRAT_PAPER_MODE", False, raising=False)
    monkeypatch.setattr("config.STRAT_PAPER_MODE", False, raising=False)
    engine._clob = None
    engine.state.auto.busy = False
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.post(
            "/api/manual/buy",
            json={"direction": "UP", "size_usd": 5.0, "order_type": "FAK"},
        )
    assert r.status_code == 503
```

The two monkeypatches handle both styles of `STRAT_PAPER_MODE` reference (the `from config import STRAT_PAPER_MODE` happens inside `_require_clob` so we need to patch `config.STRAT_PAPER_MODE`). The `auto.busy = False` reset guards against test-ordering pollution from prior tests in the file.

- [ ] **Step 2: Run the test**

```
pytest tests/test_server_rest.py::test_manual_buy_rejects_when_clob_unauthenticated -v
```
Expected: PASS.

- [ ] **Step 3: Clean up the stale comment in `_check_strategy`**

In `engine.py`, find the docstring of `_check_strategy` (around line 828). It currently reads:

```python
        """Strategy v3 router. Replaces _check_main_signal (wired in Task 14)."""
```

`_check_main_signal` no longer exists. Replace with:

```python
        """Strategy v3 orchestrator. Called every Pyth tick from _on_pyth_tick.

        Priority order: complement-arb → endgame → mid-window maker.
        """
```

- [ ] **Step 4: Run the full test suite for regression check**

```
pytest -q
```
Expected: ALL tests PASS (including the previously-failing `test_manual_buy_rejects_when_clob_unauthenticated`). Final tally should be ~105 tests passing, 1 skipped, 0 failures.

- [ ] **Step 5: Commit**

```powershell
git add engine.py tests/test_server_rest.py
git commit -m "fix(strategy-v3): repair clob-unauth test for paper mode + clean stale comment"
```

---

## Self-Review

**Spec coverage (against final review's open follow-ups):**
1. Fix GTC accounting → Task 1 (decouple credit) + Task 2 (fill detection on subsequent reconcile).
2. Add `_reconcile_open_orders_v3` to `_worker_positions_loop` → Task 2.
3. Move `auto.busy = False` out of `_place_buy/_sell` finally for v3 dispatchers → Task 3.
4. Wire daily-loss, consec-loss, single-window kills → Task 4.
5. Rename `client_id` → `order_id` on `OpenOrderTrack` → **NOT INCLUDED.** Cosmetic-only per the review. Leave for a later cleanup PR.
6. Fix `test_manual_buy_rejects_when_clob_unauthenticated` under paper mode → Task 5.
7. Extract orchestrator to `engine_strategy.py` → **NOT INCLUDED.** "Optional" per the review. Out of scope.

**Type consistency:** All STRAT_* config names match prior tasks. All method names (`_reconcile_open_orders_v3`, `_maybe_trip_daily_kill`, `_dispatch_maker_post`) match each other across the tasks.

**Placeholder scan:** No "TBD"/"TODO" in any task. All test code is concrete. All implementation snippets are paste-ready.

**Plan complete.**
