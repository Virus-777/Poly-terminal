# Tier 1 implementation fixes — intra-side spread, markup regex, post-SL cooldown

**Date:** 2026-05-06
**Status:** approved (brainstorming → writing-plans next)
**Scope:** one PR / one branch — three small, independent code-correctness fixes scoped to non-strategy concerns

## Problem

Yesterday's post-mortem ([2026-05-05 daily log analysis](../../../logs/2026-05-05.log)) and tonight's
01:16-01:20 trace identified three implementation issues that compound the
strategy's losses without changing what the strategy *intends* to do:

1. **`_book_sane` doesn't check intra-side spread.** It only checks
   `up_ask + dn_ask` is within `[0.96, 1.10]`. A book with `up_ask=0.63 /
   up_bid=0.51` (12 ¢ intra-side spread) passes if the par sum is OK. The
   bot then buys at top-ask 0.63 even though the bid is 0.51 — guaranteeing
   a 12 ¢/share unrealized loss the moment the trade clears. This caused
   trade #5 in tonight's trace (BUY DOWN 0.630 → SL 0.510 in 1 second,
   −$1.52 on tier-4 size).

2. **Markup-stripping regex is too greedy.** `_MARKUP_RE = re.compile(r"\[/?[^\[\]]*\]")`
   matches *any* `[…]` group, not just Rich tag names. So strategy labels
   like `[FV+5.2c x $8.00]` and `[SPIKE+12.0 x $8.00]` get eaten when
   `log_trade` writes to the daily log file. Trades become unauditable —
   the operator can't tell which trades were spike-driven, what edge tier
   each entry was at, or trace specific decisions back to model state.

3. **No post-SL cooldown.** The strategy can re-enter the same side one
   tick after stopping out. Tonight's trace had trade #5 (SL'd DOWN at
   0.510) and trade #6 (re-bought DOWN at 0.523) one tick (1 second)
   apart. The market hadn't reset; the model's view hadn't updated; the
   re-entry was on the same false signal. Both losses combined: −$3.40.

## Goal

Three implementation fixes — none touching strategy decision logic:

1. Reject entries when the candidate-side intra-side spread exceeds a
   configurable threshold (default 5 ¢).
2. Tighten `_MARKUP_RE` to match only word+space content, preserving
   strategy labels with non-word characters (`+`, `.`, `$`).
3. Add a configurable post-SL cooldown (default 10 s) that blocks new
   entries on the same side that just stopped out.

After this work, none of these three loss patterns can fire under the
documented scenarios.

## Design

### Fix A — Intra-side spread gate

**New config** ([config.py](../../../config.py), Strategy v2 block):

```python
# Reject entries when (top_ask − top_bid) on the candidate side exceeds
# this threshold (USD). Wide intra-side spreads usually signal a fast-
# moving or briefly illiquid book, where the bid is likely to retreat
# further before any sell can land.
STRAT_MAX_INTRA_SPREAD = float(os.getenv("STRAT_MAX_INTRA_SPREAD", "0.05"))
```

**New helper** on `BotEngine` ([engine.py](../../../engine.py), in the
existing block of `_top_ask_with_depth` / `_top_bid` helpers around line
182-198):

```python
def _intra_side_spread_ok(self, side: str, max_spread: float) -> bool:
    """True iff (top_ask − top_bid) on `side` is ≤ `max_spread`.

    Returns False when either side of the book is empty (defensive — we
    can't compute the spread, so treat as untradeable). 1e-9 tolerance
    absorbs IEEE-754 float drift on cent-precision prices.
    """
    ask, _ = self._top_ask_with_depth(side)
    bid    = self._top_bid(side)
    if ask <= 0.0 or bid <= 0.0:
        return False
    return (ask - bid) <= max_spread + 1e-9
```

**Wired into the fair-value entry path** in `_check_main_signal` —
filter alongside `should_enter`, before appending to `candidates`:

```python
candidates: list[tuple[str, float, float, str]] = []
if up_dir_ok and self._intra_side_spread_ok("UP", STRAT_MAX_INTRA_SPREAD) \
              and should_enter(...):
    candidates.append(("UP", fair_up - up_ask, up_ask, m.up_token))

if dn_dir_ok and self._intra_side_spread_ok("DOWN", STRAT_MAX_INTRA_SPREAD) \
              and should_enter(...):
    candidates.append(("DOWN", fair_dn - dn_ask, dn_ask, m.down_token))
```

**Wired into the spike fast-path** — same gate, between the
ask/depth/T-window checks and `_place_buy`:

```python
if not self._intra_side_spread_ok(spike_side, STRAT_MAX_INTRA_SPREAD):
    return
```

The check is **per-candidate**, not in `_book_sane`. `_book_sane` is a
global "is the order book in a reasonable state" check (par sum,
non-empty); intra-side spread is per-side and per-candidate. Mixing
them would force one to handle the other's failure modes.

### Fix D — Markup regex tighten

One-line change in [engine.py:97](../../../engine.py#L97):

```python
# Before:
_MARKUP_RE = re.compile(r"\[/?[^\[\]]*\]")
# After:
_MARKUP_RE = re.compile(r"\[/?[\w\s]+\]")
```

`\w` is `[A-Za-z0-9_]`; `\s` is whitespace. Together they match Rich tag
content: `bold`, `red`, `bold red`, `bright_cyan`, `on red`, `/bold red`,
etc. They do NOT match strategy label content with `+`, `.`, `$`, `(`,
`)`, etc.

Verification on real label strings:

| Input | Old behavior | New behavior |
|---|---|---|
| `[bold red]label[/bold red]` | strip both tags ✓ | strip both tags ✓ |
| `[FV+5.2c x $8.00]` | strip (BUG) | preserve ✓ |
| `[SPIKE+12.0 x $8.00]` | strip (BUG) | preserve ✓ |
| `[Resolution]` | strip | strip (`Resolution` is alpha → matches) |
| `[]` (empty) | strip | leave alone (`[\w\s]+` requires ≥1 char) |

The `[Resolution]` case is technically a behavior change — labels
containing only word chars still get stripped — but no current strategy
label or Rich tag in this codebase is structured that way except actual
Rich tags. Acceptable.

No new config.

### Fix E — Post-SL cooldown

**New config** ([config.py](../../../config.py), Strategy v2 block):

```python
# After a stop-loss exit, block new entries on the SAME side for this
# many seconds. Prevents the "SL → next-tick re-entry on the same
# false signal" pattern observed in 2026-05-06 01:18 trace
# (DOWN SL'd at 0.510 → re-bought DOWN at 0.523 1 tick later).
# 0.0 disables cooldown entirely.
STRAT_POST_SL_COOLDOWN_SEC = float(os.getenv("STRAT_POST_SL_COOLDOWN_SEC", "10"))
```

**New `AutoState` field** in [engine.py](../../../engine.py):

```python
@dataclass
class AutoState:
    enabled:        bool  = False
    ...
    last_sl_ts:     dict[str, float] = field(default_factory=dict)
    # Maps "UP"/"DOWN" → time.time() of the most recent SL exit on that
    # side. Read by entry gates; written by _place_sell on SL.
```

**Recording the SL timestamp** in [strategy.py:`_place_sell`](../../../strategy.py),
inside the `if ok:` branch, conditional on the `reason` parameter:

```python
if ok:
    pnl_usd = (effective_price - entry) * size
    self._daily_pnl.add(pnl_usd)
    self._breaker.on_close(pnl_usd)
    ...
    if reason == "SL":
        self.state.auto.last_sl_ts[direction] = time.time()
    ...
```

**Cooldown helper** on `BotEngine`:

```python
def _post_sl_cooldown_ok(self, side: str, cooldown_sec: float) -> bool:
    """True iff the most recent SL on `side` is older than `cooldown_sec`.

    Returns True when no SL on this side has ever fired (default 0 ts).
    cooldown_sec=0 disables the gate entirely.
    """
    if cooldown_sec <= 0.0:
        return True
    last = self.state.auto.last_sl_ts.get(side, 0.0)
    return (time.time() - last) >= cooldown_sec
```

**Wired into both entry paths** in `_check_main_signal`:

```python
# Fair-value path:
if up_dir_ok and self._post_sl_cooldown_ok("UP", STRAT_POST_SL_COOLDOWN_SEC) \
              and self._intra_side_spread_ok("UP", STRAT_MAX_INTRA_SPREAD) \
              and should_enter(...):
    candidates.append(("UP", ...))
# (and symmetric for DOWN)

# Spike fast-path (after spike_side is determined):
if not self._post_sl_cooldown_ok(spike_side, STRAT_POST_SL_COOLDOWN_SEC):
    return
```

**Cooldown is same-side only.** If the bot SL'd DOWN at 01:18:28, a
DOWN entry signal at 01:18:30 (2 s later) is blocked but a UP entry
signal in that window is allowed. Trades #7 and #8 in tonight's trace
were UP wins immediately after a DOWN SL — that pattern would still be
permitted under this design.

### Test plan

**Unit (TDD — test first, fix after):**

1. `tests/test_intra_spread.py` — table tests on `_intra_side_spread_ok`:
   - tight book (1 ¢ spread) → True
   - wide book (10 ¢ spread, threshold 5 ¢) → False
   - empty bid → False
   - empty ask → False
   - exact-equal spread (5 ¢ vs 5 ¢ threshold) → True (inclusive)

2. `tests/test_strip_markup_labels.py`:
   - `_strip_markup("[bold red]hello[/bold red]")` → `"hello"`
   - `_strip_markup("→ BUY UP @ 0.50 [FV+5.2c x $8.00]")` → unchanged
     (label preserved)
   - `_strip_markup("[SPIKE+12.0 x $8.00]")` → unchanged

3. `tests/test_post_sl_cooldown.py`:
   - `_post_sl_cooldown_ok` returns True when no prior SL recorded
   - Returns False within window
   - Returns True when timestamp is older than window
   - Returns True when `cooldown_sec=0` (disabled)
   - Cooldown for "UP" doesn't affect "DOWN"

**No new integration tests against `_check_main_signal` itself.** The
three helpers are unit-tested in isolation; the wiring into the entry
paths is straightforward and covered structurally by existing tests
that exercise the entry path with a clean state. (Mocking the full
strategy state to test the gates' wiring under cooldown / wide-spread
conditions would require setting up book state, fair values, etc. —
high-cost integration test for low marginal coverage.)

### File map

| File | Change |
|---|---|
| `config.py` | + `STRAT_MAX_INTRA_SPREAD` (0.05), + `STRAT_POST_SL_COOLDOWN_SEC` (10.0) |
| `engine.py` | tighten `_MARKUP_RE`; add `last_sl_ts` to `AutoState`; add `_intra_side_spread_ok` and `_post_sl_cooldown_ok` helpers |
| `strategy.py` | record `last_sl_ts` on SL exit; gate entries by spread + cooldown in both fair-value and spike paths |
| `.env.example` | document both new vars |
| `tests/test_intra_spread.py` | new (5 tests) |
| `tests/test_strip_markup_labels.py` | new (3 tests) |
| `tests/test_post_sl_cooldown.py` | new (5 tests) |

## Out of scope

- **SL slippage on tier-4** (covered partially by Tier-2's tighter
  `STRAT_SL_PER_SHARE = 0.04`)
- **`change_2s` unbounded-age lookback** (latent — no observed bug yet)
- **`compute_sigma` `min_points` cliff** (latent)
- **TP-vs-Deep-ITM priority** (intentional design choice per spec, not a bug)
- **Strategy redesign** (Tier 3 — out of scope per user direction)

## Risks

- **`STRAT_MAX_INTRA_SPREAD = 0.05` may be too strict during peak vol.**
  In genuinely fast markets the spread can briefly widen above 5 ¢ on
  legitimate prices; the bot will skip those entries. Tunable via env
  var; observe and adjust.
- **`STRAT_POST_SL_COOLDOWN_SEC = 10` may miss a real recovery signal.**
  Some genuine reversals happen within 10 s of an SL. The bot will sit
  out those windows. Same-side scope mitigates: if the reversal favors
  the *other* side, the bot can still enter.
- **Markup regex tighten changes one observable behavior**: `[Resolution]`
  (a single-word strategy reason) is still stripped by the new regex.
  No current code depends on `[Resolution]` surviving the strip; if a
  future change wraps a non-word reason in `[…]`, the regex may need
  another revisit.
