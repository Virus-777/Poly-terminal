# Paper Strategy v4 — design

**Date:** 2026-05-24
**Status:** Approved
**Author:** brainstorming session with user

## Context

The bot was carved down to monitor-only in May 2026 (see commit `e4bda32` and the cleanup in `2026-05-24-remove-unused-code`). The CLOB SDK is still authenticated for read access (balance, positions, open orders) but no order-placement code remains.

The user wants to add a simple rule-based strategy that runs against the live feeds, with two key constraints:

1. **Paper-mode only in this build.** Signals fire against live Binance trade prints + live Polymarket order books, but fills are simulated locally. No `create_order` call. Lets the strategy be validated under real latency/oracle-mismatch conditions before any real USDC is risked.
2. **Two latent risks the user is aware of** —
   - **Source mismatch:** Binance BTC/USDT vs Chainlink BTC/USD (Polymarket's resolution oracle) routinely differ by tens of dollars.
   - **Latency:** WS RTT to Binance Tokyo is ~2.3 s from the user's machine (one-way ~1 s). Signals fire on stale data; entries get bad prices; the 8¢ exit may already have happened by the time the signal evaluates.

   Paper mode lets these effects show up in the PnL log without burning real capital.

## Strategy rules (canonical)

### Inputs

- `btc_price` — latest Binance `btcusdt@trade` print.
- `target_price` — local snapshot, the Binance tick closest to the window-open boundary (already implemented).
- `last_10_prices` — rolling deque of the last 10 Binance trade prints. **Literal trade prints**, not time-spaced samples.
- `average_price` — `mean(last_10_prices)`. Only defined once the deque has 10 entries.
- Polymarket order book per outcome (`up_bids`, `up_asks`, `down_bids`, `down_asks`).
- `time_to_close = market.end_ts - now`.

### Entry — Strategy A (mean-reversion-confirmed-trend)

Fires `BuyUp` when ALL hold:

- `len(last_10_prices) == 10` (warmup gate).
- `btc_price > average_price + $5` (current above short-term mean).
- `average_price > target_price + $10` (mean already above the window-open snapshot).
- `paper_up is None` (no existing UP position).
- `best_up_ask <= 0.90` (price gate).
- `time_to_close > 30 s` (recency gate).
- `abs(btc_price - target_price) >= $10` (dead-zone gate).

Mirror for `BuyDown`: `btc < avg - $5 AND avg < target - $10`, `paper_down is None`, `best_down_ask <= 0.90`, same time/dead-zone gates.

### Entry — Strategy B (sustained-breakout)

Fires `BuyUp` when ALL hold:

- `btc_price >= target_price + $50` and **has been continuously** for ≥ 10 s.
   - Implementation: maintain `btc_above_band_since` (timestamp of first crossing). Reset to 0 whenever `btc_price < target_price + $50`. Trigger when `btc_above_band_since > 0 AND now - btc_above_band_since >= 10`.
- `paper_up is None`.
- `best_up_ask <= 0.90`.
- `time_to_close > 30 s`.
- `abs(btc_price - target_price) >= $10` (dead-zone gate — note this is automatically satisfied since the trigger requires +$50, but the check stays for symmetry).

Mirror for `BuyDown` with `btc_below_band_since`, `btc <= target - $50`.

### Exit — take profit

Fires `SellUp` when `paper_up is not None AND best_up_bid >= paper_up.entry_price + $0.08`.

Mirror for `SellDown`.

Exits ignore the dead-zone gate — once we hold a position we always evaluate the exit.

### Exit — window-end loser flush

Fires `SellUp("flush_loser")` when ALL hold:

- `paper_up is not None`.
- `time_to_close <= 10 s`.
- `best_up_bid < paper_up.entry_price` (i.e., we're underwater).

If we're winning at `time_to_close <= 10 s` (best_up_bid >= entry_price), we hold to resolution.

### Resolution simulation (held positions)

For any paper position that survives to market rotation (i.e., was winning at T-10 s and held to resolution), the engine simulates settlement by flushing at the current best bid at the moment of rotation:

- Rotation happens 0–30 s after `end_ts` (controlled by `_worker_market_loop`'s 30 s polling cadence).
- By then Polymarket has settled the market; the new order book of the *closed* outcome typically pegs winners near $0.99 and losers near $0.01.
- Best-bid flush at rotation is a faithful approximation of the binary outcome and avoids any hard-coded "credit $1.00" logic that would diverge from the real Polymarket payout.

Logged as `Paper SELL UP @ 0.99 [resolution] PnL +$5.45 cum +$8.87` (or `0.01` for a loser).

Mirror for `SellDown`.

### Precedence and one-position-per-side

If both Strategy A and Strategy B fire for the same side in the same tick, dispatch the first one evaluated and skip the second. The `paper_X is None` guard would block the second anyway.

The two sides are independent — you can hold UP and DOWN simultaneously.

## Architecture

### File layout

- **`strategy.py`** (new) — pure-function signal computation. No I/O. No state mutation. No logging.
- **`engine.py`** (modified) — new `_worker_strategy` task, new paper-fill simulator methods, new state fields, new `_on_spot_tick` work.
- **`tests/test_strategy.py`** (new) — unit tests against `compute_actions` with hand-built `EngineState` fixtures.

### `strategy.py` shape

```python
from dataclasses import dataclass
from typing import Literal

Trigger = Literal["strat_a", "strat_b"]
ExitReason = Literal["take_profit", "flush_loser", "resolution"]

@dataclass(frozen=True)
class BuyUp:   trigger: Trigger
@dataclass(frozen=True)
class BuyDown: trigger: Trigger
@dataclass(frozen=True)
class SellUp:   reason: ExitReason
@dataclass(frozen=True)
class SellDown: reason: ExitReason

Action = BuyUp | BuyDown | SellUp | SellDown

@dataclass(frozen=True)
class StratCfg:
    avg_gap:           float = 5.0    # $: btc vs avg threshold for strat A
    target_gap_a:      float = 10.0   # $: avg vs target threshold for strat A
    target_gap_b:      float = 50.0   # $: btc vs target threshold for strat B
    b_sustain_seconds: float = 10.0   # s: continuous duration for strat B
    take_profit:       float = 0.08   # share-price gain to trigger exit
    max_entry_price:   float = 0.90   # don't enter above this share price
    min_time_to_close: float = 30.0   # s: don't enter inside this window
    dead_zone:         float = 10.0   # $: don't enter if |btc - target| < this
    flush_window_s:    float = 10.0   # s: window-end flush for losers

def compute_actions(s: EngineState, cfg: StratCfg, now: float) -> list[Action]:
    ...
```

`now` is injected for testability — tests pass a fixed `now`, prod passes `time.time()`.

### State additions in `EngineState`

```python
# ── Strategy v4 (paper) ────────────────────────────────────────────────────
last_10_prices:        deque[float] = field(default_factory=lambda: deque(maxlen=10))
paper_up:              Optional["PaperPosition"] = None
paper_down:            Optional["PaperPosition"] = None
btc_above_band_since:  float = 0.0
btc_below_band_since:  float = 0.0
paper_realized_pnl:    float = 0.0
```

`PaperPosition` is added to `models.py`:

```python
@dataclass
class PaperPosition:
    side:        str      # "up" | "down"
    entry_price: float    # share price we "filled" at
    size_shares: float    # STRAT_SIZE_USD / entry_price
    entry_ts:    float
    trigger:     str      # "strat_a" | "strat_b"
```

### `_worker_strategy` worker

```python
async def _worker_strategy(self) -> None:
    if not STRAT_ENABLED:
        self.log("strategy", "STRAT_ENABLED=0 — strategy disabled")
        return
    self.log("strategy", f"Paper mode, size ${STRAT_SIZE_USD:.2f}, evaluating on each Binance tick")
    while not self._stopped:
        await self._tick_event.wait()
        self._tick_event.clear()
        if self.state.market is None:
            continue
        actions = compute_actions(self.state, STRAT_CFG, time.time())
        for a in actions:
            self._apply_paper_action(a)
```

`self._tick_event = asyncio.Event()`. `_on_spot_tick` calls `self._tick_event.set()` at the end. This decouples strategy evaluation from the Binance worker (a slow strategy iteration can't stall the tick handler).

### `_on_spot_tick` additions

```python
def _on_spot_tick(self, price: float) -> None:
    ...existing...
    # Strategy v4 state maintenance
    self.state.last_10_prices.append(price)
    if self.state.market is not None:
        tp = self.state.target_price
        if tp > 0:
            if price >= tp + STRAT_CFG.target_gap_b:
                if self.state.btc_above_band_since == 0:
                    self.state.btc_above_band_since = time.time()
            else:
                self.state.btc_above_band_since = 0.0
            if price <= tp - STRAT_CFG.target_gap_b:
                if self.state.btc_below_band_since == 0:
                    self.state.btc_below_band_since = time.time()
            else:
                self.state.btc_below_band_since = 0.0
    self._tick_event.set()
    ...broadcast btc_tick...
```

### `_apply_paper_action` (paper-fill simulator)

```python
def _apply_paper_action(self, a: Action) -> None:
    if isinstance(a, BuyUp):
        if not self.state.up_asks: return       # no liquidity, skip
        best_ask = min(self.state.up_asks.keys())
        size_shares = STRAT_SIZE_USD / best_ask
        pos = PaperPosition("up", best_ask, size_shares, time.time(), a.trigger)
        self.state.paper_up = pos
        self.log("strategy", f"Paper BUY UP @ {best_ask:.4f} "
                             f"size {size_shares:.2f}sh (${STRAT_SIZE_USD:.2f}) "
                             f"[{a.trigger}]")
    elif isinstance(a, SellUp):
        if not self.state.up_bids: return
        best_bid = max(self.state.up_bids.keys())
        pos = self.state.paper_up
        if pos is None: return
        pnl = (best_bid - pos.entry_price) * pos.size_shares
        self.state.paper_realized_pnl += pnl
        self.state.paper_up = None
        self.log("strategy",
                 f"Paper SELL UP @ {best_bid:.4f} size {pos.size_shares:.2f}sh "
                 f"[{a.reason}] PnL {_fmt_signed(pnl)} cum {_fmt_signed(self.state.paper_realized_pnl)}")
    # ...mirror for BuyDown, SellDown...
```

On market rotation (in `_on_market_rotation`), if `paper_up` or `paper_down` is still set, the engine force-flushes at the current best bid with `reason="resolution"` before clearing. This is the held-to-resolution path described above.

### Configuration

Every strategy constant is env-tunable. Defaults match the values used in the rules above.

Add to `.env.example`:

```
# ── Strategy v4 (paper) ───────────────────────────────────────────────────
# Master enable. 0 = engine ignores strategy entirely. Paper-mode fills only
# in this build — no real CLOB orders are placed regardless of this setting.
STRAT_ENABLED=0

# Dollar size per entry. Polymarket min order is $5.
STRAT_SIZE_USD=5.0

# Strategy A — mean-confirmed trend
STRAT_AVG_GAP=5.0                 # $: |btc - average| threshold (current vs short-term mean)
STRAT_TARGET_GAP_A=10.0           # $: |average - target| threshold (mean vs window-open snapshot)

# Strategy B — sustained breakout
STRAT_TARGET_GAP_B=50.0           # $: |btc - target| threshold
STRAT_B_SUSTAIN_S=10.0            # s: required continuous duration above/below the band

# Exit
STRAT_TAKE_PROFIT=0.08            # share-price gain (best_bid - entry_price) that triggers sell
STRAT_FLUSH_WINDOW_S=10.0         # s: at T<=this, flush underwater positions; winners hold to resolution

# Entry filters
STRAT_MAX_ENTRY_PRICE=0.90        # don't enter above this share price
STRAT_MIN_TIME_TO_CLOSE_S=30.0    # s: don't enter inside the last N seconds of the window
STRAT_DEAD_ZONE=10.0              # $: don't enter if |btc - target| is smaller than this
```

Read in `config.py`:

```python
from strategy import StratCfg  # pure dataclass, no I/O — safe to import

STRAT_ENABLED  = os.getenv("STRAT_ENABLED", "0") == "1"
STRAT_SIZE_USD = float(os.getenv("STRAT_SIZE_USD", "5.0"))

STRAT_CFG = StratCfg(
    avg_gap            = float(os.getenv("STRAT_AVG_GAP",            "5.0")),
    target_gap_a       = float(os.getenv("STRAT_TARGET_GAP_A",       "10.0")),
    target_gap_b       = float(os.getenv("STRAT_TARGET_GAP_B",       "50.0")),
    b_sustain_seconds  = float(os.getenv("STRAT_B_SUSTAIN_S",        "10.0")),
    take_profit        = float(os.getenv("STRAT_TAKE_PROFIT",        "0.08")),
    max_entry_price    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",    "0.90")),
    min_time_to_close  = float(os.getenv("STRAT_MIN_TIME_TO_CLOSE_S","30.0")),
    dead_zone          = float(os.getenv("STRAT_DEAD_ZONE",          "10.0")),
    flush_window_s     = float(os.getenv("STRAT_FLUSH_WINDOW_S",     "10.0")),
)
```

`strategy.py` has no env knowledge — `StratCfg` is a pure frozen dataclass. `config.py` is the only place env vars are read; `engine.py` imports `STRAT_CFG` and passes it into `compute_actions(state, STRAT_CFG, now)`. This keeps the strategy module testable without touching the environment.

On startup the engine logs the active config so it's auditable from the log scrollback:
`strategy  cfg avg_gap=5.0 target_gap_a=10.0 target_gap_b=50.0 sustain=10.0s tp=0.08 max_entry=0.90 min_t=30.0s dead_zone=10.0 flush=10.0s size=$5.00`.

### UI surface

No new components. All strategy activity flows through the existing log channel under source `"strategy"`. Add a color in `web/src/components/LogPanel.tsx`:

```typescript
strategy: 'text-yellow-300',
```

The log lines for a typical trade look like:

```
[18:42:11]  strategy  Paper BUY UP @ 0.4500 size 11.11sh ($5.00) [strat_a]
[18:43:27]  strategy  Paper SELL UP @ 0.5300 size 11.11sh [take_profit] PnL +$0.89 cum +$3.42
```

No persistent display of open paper positions in v1. The log scrollback shows what's been done; the most recent entry/exit log is the source of truth.

### Tests

`tests/test_strategy.py` — pure-function tests against `compute_actions`. ~10 cases:

| # | Case |
|---|---|
| 1 | Strategy A UP fires under canonical conditions. |
| 2 | Strategy A UP blocked by dead zone. |
| 3 | Strategy A UP blocked when best_up_ask > $0.90. |
| 4 | Strategy A UP blocked when time_to_close ≤ 30s. |
| 5 | Strategy A UP blocked when paper_up already set. |
| 6 | Strategy B UP fires after 10 s continuous above band. |
| 7 | Strategy B UP does NOT fire at 9 s. |
| 8 | Strategy B UP timer resets if BTC dips below band. |
| 9 | Exit UP fires when best_up_bid ≥ entry + $0.08. |
| 10 | Window-end flush fires at t ≤ 10 s when underwater, NOT when winning. |
| 11 | Same for DOWN (mirror table — one combined parametrized test). |

Engine-level tests are unchanged. `_apply_paper_action` is tested implicitly via existing market-rotation tests once we extend them, but the bulk of correctness lives in the pure module.

## Out of scope (explicit)

The following will NOT be in this build. Adding any of them requires a separate spec.

- Real CLOB order placement (`create_order` never imported or called).
- Cumulative PnL persistence across restarts (paper_realized_pnl is in-memory only).
- A persistent UI panel showing open paper positions or daily PnL.
- Stop-loss separate from window-end flush.
- Trailing stops.
- Multiple simultaneous strategies per side beyond A and B.
- Backtesting against historical data.
