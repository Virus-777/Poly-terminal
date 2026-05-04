# Spike-Entry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a `|change_2s| ≥ $10` fast-path entry to Strategy v2 that buys the in-the-money-after-spike side at top tier ($8), bypassing the fair-value edge gate but preserving every existing risk and sanity gate.

**Architecture:** New pure-function module `strategy_spike.py` exposing `should_spike_enter(*, change_2s, btc_price, target_price, threshold) → Optional[str]`. In `_check_main_signal`, the spike check runs after exit/risk/book-sanity checks but **before** the fair-value computation. If it fires, `_place_buy` is called with size `STRAT_SIZE_T4_USD` and the function returns; otherwise the existing fair-value path runs unchanged.

**Tech Stack:** Python 3.13, pytest (with pytest-asyncio), FastAPI/asyncio engine, py_clob_client.

**Spec:** [docs/superpowers/specs/2026-05-05-spike-entry-design.md](../specs/2026-05-05-spike-entry-design.md)

---

## Task 1: Add `STRAT_SPIKE_THRESHOLD` to config

**Files:**
- Modify: `config.py` (Strategy v2 sizing-tiers block, around line 40)

- [ ] **Step 1: Insert the new var**

Open [config.py](config.py). After the existing `STRAT_PAPER_REJECT_PROB` line, add:

```python
# Spike-entry trigger: |2-second BTC change| in USD that fires an
# immediate top-tier entry on the post-spike in-the-money side, skipping
# the fair-value edge gate. Higher = fewer trips, smaller = faster
# reaction with more false positives.
STRAT_SPIKE_THRESHOLD = float(os.getenv("STRAT_SPIKE_THRESHOLD", "10.0"))
```

- [ ] **Step 2: Verify it imports**

```bash
python -c "import config; print(config.STRAT_SPIKE_THRESHOLD)"
```

Expected output: `10.0`

- [ ] **Step 3: Commit**

```bash
git add config.py
git commit -m "Add STRAT_SPIKE_THRESHOLD config var"
```

---

## Task 2: Scaffold `strategy_spike.py`

**Files:**
- Create: `strategy_spike.py`
- Test: `tests/test_strategy_spike.py`

- [ ] **Step 1: Write the failing import test**

Create `tests/test_strategy_spike.py`:

```python
"""Tests for strategy_spike.should_spike_enter."""
from __future__ import annotations

import pytest

from strategy_spike import should_spike_enter


def test_module_exports_should_spike_enter():
    """Module imports cleanly and exposes the function."""
    assert callable(should_spike_enter)
```

- [ ] **Step 2: Run test to verify it fails**

```bash
pytest tests/test_strategy_spike.py -v
```

Expected: FAIL with `ModuleNotFoundError: No module named 'strategy_spike'`.

- [ ] **Step 3: Create the module with a stub**

Create `strategy_spike.py`:

```python
"""Strategy v2 spike-entry decision — pure function, no project imports, no I/O."""
from __future__ import annotations

from typing import Optional


def should_spike_enter(
    *,
    change_2s:    float,
    btc_price:    float,
    target_price: float,
    threshold:    float,
) -> Optional[str]:
    """Decide whether a spike-triggered fast entry should fire.

    Returns "UP" or "DOWN" if the recent 2-3s BTC change exceeds
    `threshold` (in USD) and BTC is on a clear side of target.
    The returned side is the in-the-money-after-spike side — i.e.
    whichever direction the post-spike price favors, regardless of
    which way the spike moved.

    Returns None if `|change_2s|` is below threshold, `target_price`
    is 0, or `btc_price` exactly equals `target_price`.
    """
    raise NotImplementedError
```

- [ ] **Step 4: Run test to verify it passes**

```bash
pytest tests/test_strategy_spike.py::test_module_exports_should_spike_enter -v
```

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add strategy_spike.py tests/test_strategy_spike.py
git commit -m "Scaffold strategy_spike.py with should_spike_enter stub"
```

---

## Task 3: Implement `should_spike_enter` body

**Files:**
- Modify: `strategy_spike.py`
- Modify: `tests/test_strategy_spike.py`

- [ ] **Step 1: Append failing tests covering all decision branches**

Append to `tests/test_strategy_spike.py` (after `test_module_exports_should_spike_enter`):

```python
@pytest.mark.parametrize("change_2s, btc, tgt, expected", [
    # Above threshold + BTC clearly above target → "UP"
    (+10.0,  80_000.0, 79_990.0, "UP"),
    (+15.0,  80_000.0, 79_990.0, "UP"),
    # Above threshold + BTC clearly below target → "DOWN"
    (+10.0,  80_000.0, 80_010.0, "DOWN"),
    (-15.0,  80_000.0, 80_010.0, "DOWN"),
    # Direction of change_2s is NOT consulted — only post-spike position
    (-10.0,  80_000.0, 79_990.0, "UP"),     # dropped, but still ITM=UP
    (+10.0,  80_000.0, 80_010.0, "DOWN"),   # rose, but still ITM=DOWN
])
def test_spike_enter_fires_above_threshold(change_2s, btc, tgt, expected):
    assert should_spike_enter(
        change_2s=change_2s, btc_price=btc, target_price=tgt, threshold=10.0,
    ) == expected


@pytest.mark.parametrize("change_2s", [0.0, 5.0, -5.0, 9.99, -9.99])
def test_spike_enter_below_threshold_returns_none(change_2s):
    assert should_spike_enter(
        change_2s=change_2s, btc_price=80_000.0, target_price=79_990.0,
        threshold=10.0,
    ) is None


def test_spike_enter_target_zero_returns_none():
    """target_price=0 means window's openPrice not yet bound — no reference."""
    assert should_spike_enter(
        change_2s=15.0, btc_price=80_000.0, target_price=0.0, threshold=10.0,
    ) is None


def test_spike_enter_btc_equals_target_returns_none():
    """Exact tie at target is ambiguous — don't fire."""
    assert should_spike_enter(
        change_2s=15.0, btc_price=80_000.0, target_price=80_000.0,
        threshold=10.0,
    ) is None


def test_spike_enter_threshold_is_plumbed():
    """Custom threshold takes effect."""
    # change_2s=12 fires at threshold=10 but NOT at threshold=20
    assert should_spike_enter(
        change_2s=12.0, btc_price=80_000.0, target_price=79_990.0, threshold=10.0,
    ) == "UP"
    assert should_spike_enter(
        change_2s=12.0, btc_price=80_000.0, target_price=79_990.0, threshold=20.0,
    ) is None


def test_spike_enter_threshold_boundary_inclusive():
    """change_2s exactly equal to threshold fires (>= comparison)."""
    assert should_spike_enter(
        change_2s=10.0, btc_price=80_000.0, target_price=79_990.0, threshold=10.0,
    ) == "UP"
```

- [ ] **Step 2: Run tests to verify they fail**

```bash
pytest tests/test_strategy_spike.py -v
```

Expected: most tests FAIL with `NotImplementedError`.

- [ ] **Step 3: Implement `should_spike_enter`**

Replace the body of `should_spike_enter` in `strategy_spike.py`:

```python
def should_spike_enter(
    *,
    change_2s:    float,
    btc_price:    float,
    target_price: float,
    threshold:    float,
) -> Optional[str]:
    """Decide whether a spike-triggered fast entry should fire.

    Returns "UP" or "DOWN" if the recent 2-3s BTC change exceeds
    `threshold` (in USD) and BTC is on a clear side of target.
    The returned side is the in-the-money-after-spike side — i.e.
    whichever direction the post-spike price favors, regardless of
    which way the spike moved.

    Returns None if `|change_2s|` is below threshold, `target_price`
    is 0, or `btc_price` exactly equals `target_price`.
    """
    if abs(change_2s) < threshold:        return None
    if target_price <= 0:                 return None
    if btc_price > target_price:          return "UP"
    if btc_price < target_price:          return "DOWN"
    return None
```

- [ ] **Step 4: Run all spike tests to verify pass**

```bash
pytest tests/test_strategy_spike.py -v
```

Expected: all PASS (1 module export test + parametrized branch tests + threshold/edge cases).

- [ ] **Step 5: Commit**

```bash
git add strategy_spike.py tests/test_strategy_spike.py
git commit -m "Implement should_spike_enter (ITM-after-spike rule)"
```

---

## Task 4: Wire spike fast-path into `_check_main_signal`

**Files:**
- Modify: `strategy.py` (imports block + `_check_main_signal` body)

- [ ] **Step 1: Add config import**

Open [strategy.py](strategy.py). In the `from config import (...)` block (around line 11-25), add:

```python
    STRAT_SPIKE_THRESHOLD,
```

- [ ] **Step 2: Add the strategy_spike import**

After the existing `from strategy_sizing import SizeTiers, compute_size` line (around line 47), add:

```python
from strategy_spike import should_spike_enter
```

- [ ] **Step 3: Rename `_change_2s_unused` to `change_2s` in `_check_main_signal` signature**

Find the `_check_main_signal` method signature (around line 191):

```python
async def _check_main_signal(self, btc_price: float, _change_2s_unused: float) -> None:
    """Strategy v2: fair-value latency scalper. Per-tick orchestrator."""
```

Replace with:

```python
async def _check_main_signal(self, btc_price: float, change_2s: float) -> None:
    """Strategy v2: fair-value latency scalper + spike fast-path. Per-tick orchestrator."""
```

- [ ] **Step 4: Insert the spike fast-path block**

Find the line that begins the fair-value computation (search for `# ── 4. Spread / liquidity sanity` or `if not self._book_sane()`). After the `if not self._book_sane(): return` line (around line 257-258), and **before** the σ/fair_up computation, insert:

```python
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
            # Same T window, max-entry-price, and book-depth gates as fair-value path.
            if T < STRAT_T_ENTRY_MIN or T > STRAT_T_ENTRY_MAX:
                return
            ask, depth = self._top_ask_with_depth(spike_side)
            if ask <= 0.0 or ask > STRAT_MAX_ENTRY_PRICE:
                return
            if depth < STRAT_MIN_BOOK_DEPTH:
                return
            token_id = m.up_token if spike_side == "UP" else m.down_token
            label = f"SPIKE{change_2s:+.1f} x ${STRAT_SIZE_T4_USD:.2f}"
            await self._place_buy(
                spike_side, token_id, ask, STRAT_SIZE_T4_USD, "FOK", label,
            )
            return
```

The block sits between `if not self._book_sane(): return` and `# ── 1. Compute σ and fair values ──` (or whatever the next section is — locate by code, not line number).

> **Important note for the implementer**: the existing `_check_main_signal`
> body has its sections numbered 1-6 in comments. The spike block is
> labeled `4b` (between `# ── 4. Spread / liquidity sanity` and the fair
> value section). Don't renumber existing sections.

- [ ] **Step 5: Run full test suite**

```bash
pytest -x
```

Expected: all PASS, no regressions. The change_2s rename doesn't affect existing tests (the tests don't call `_check_main_signal` directly with the renamed parameter).

- [ ] **Step 6: Commit**

```bash
git add strategy.py
git commit -m "Wire spike fast-path into _check_main_signal before fair-value path"
```

---

## Task 5: Document `STRAT_SPIKE_THRESHOLD` in `.env.example`

**Files:**
- Modify: `.env.example`

- [ ] **Step 1: Append the new var**

Open `.env.example`. Find the existing `STRAT_PAPER_REJECT_PROB=0.01` line (the last line of the dynamic-sizing block before the `── Notes ──` section). After it, add:

```
# Spike-entry trigger: |2-second BTC change| in USD that fires an
# immediate top-tier entry on the post-spike in-the-money side, skipping
# the fair-value edge gate. Higher = fewer trips, smaller = faster
# reaction with more false positives.
STRAT_SPIKE_THRESHOLD=10.0
```

- [ ] **Step 2: Commit**

```bash
git add .env.example
git commit -m "Document STRAT_SPIKE_THRESHOLD in .env.example"
```

---

## Task 6: End-to-end smoke test

**Files:**
- (none — runtime verification)

- [ ] **Step 1: Run full pytest suite**

```bash
pytest
```

Expected: all PASS, no warnings.

- [ ] **Step 2: Verify config + module load cleanly**

```bash
python -c "
import config, strategy, strategy_spike
print(f'STRAT_SPIKE_THRESHOLD = {config.STRAT_SPIKE_THRESHOLD}')
print(f'should_spike_enter = {strategy_spike.should_spike_enter}')
print(f'Strategy imports OK')
"
```

Expected output: `STRAT_SPIKE_THRESHOLD = 10.0`, callable shown, "Strategy imports OK".

- [ ] **Step 3: Manual smoke check (user action — controller summarizes)**

After all tasks land:
1. Stop the running `python server.py` and restart it (so the new strategy code loads).
2. Watch `logs/<today>.log` for ≥10 minutes during volatile market periods.
3. Confirm `📝 PAPER BUY UP/DOWN size=$8.00 avg_fill=...` lines appear with `SPIKE±X.X x $8.00` labels during sharp BTC moves.
4. Confirm normal fair-value entries (`FV+X.Xc x $Y.YY` labels) continue to fire during calmer periods — the spike path doesn't suppress them.
5. If `SPIKE` lines never appear: σ regime may be too quiet; consider lowering `STRAT_SPIKE_THRESHOLD` via `.env`.
6. If `SPIKE` lines fire too often: raise the threshold.

- [ ] **Step 4: Final commit log review**

```bash
git log --oneline main..HEAD
```

Confirm the commit log lists the 5 commits from tasks 1-5. Open the PR or merge per the project's flow.

---

## Out of scope (deferred, separate spec)

- **Force-flip on opposite-side spike** (sell-then-buy when holding wrong side during a spike)
- **Multi-window spike thresholds** (e.g. `|Δ| ≥ $15 over 5s`)
- **Spike-magnitude → size ladder** (`$10 → $5`, `$20 → $8`)
- **Spike-only entry mode** (disable fair-value entirely)

## Risks (carried from spec)

- **False positives during quiet-but-noisy windows** — 2s/$10 is conservative against pure noise but not perfect. Threshold is env-tunable.
- **Tier-4 sizing concentration** — $8 is 16% of $50 paper bankroll; three losing spike trades trip the $20 daily kill.
- **Threshold may need regime-dependent tuning** — env-tunable so no code change required.
