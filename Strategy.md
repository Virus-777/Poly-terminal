# Strategy v2 — Fair-Value Latency Scalper for Polymarket BTC 5-min Markets

**Status:** design (approved 2026-05-03)
**Replaces:** current `strategy.py` (Δ-threshold + momentum + last-window rules)
**Account:** $50 USDC on Polygon
**Realistic target:** $50–100/day (median ~$30–40); $150/day is the optimistic ceiling
**Philosophy:** stable, high-frequency, edge-driven. Many small wins, tightly bounded losses.

---

## 1. Core thesis

Pyth Hermes BTC/USD ticks every ~400 ms. Polymarket's CLOB orderbook reacts to BTC price moves with a measurable lag (~1 s on average from observation). Within that window, top-of-book asks/bids are *stale* relative to true fair value of the UP/DOWN binary outcome.

We compute fair value of UP/DOWN every Pyth tick using a Black-Scholes-style binary model with a rolling vol estimate, then buy when an ask is below fair by a clear margin (≥ $0.04). We exit fast on TP/SL, and only hold to resolution when deep in-the-money (mark ≥ $0.92 at T ≤ 30 s).

Our edge is **not** a smarter pricing model — every market maker uses the same math. Our edge is that we recompute it ~400 ms before they do, and we act on the resulting mispricing before the orderbook tightens.

---

## 2. Risk envelope (hard limits)

| Parameter | Value | Rationale |
|---|---|---|
| Account capital | $50 | Given |
| Per-trade size | $1.50 | 3% of capital |
| Per-trade TP | +$0.30 (≈ +$0.10/share at $0.50 entry) | Cap winners; prevent reversal |
| Per-trade SL | −$0.20 (≈ −$0.067/share at $0.50 entry) | Cap losers; ~1.5:1 R:R |
| Max concurrent positions | 1 (hedge mode OFF) | Simple state machine |
| Daily kill-switch | realized P&L ≤ −$20 | 40% of capital |
| Circuit breaker | 5 consecutive losses → pause 60 s | Prevents tilt-style bleed |
| Min book depth at top | $1.50 | Need to fill our position |
| Max entry ask price | $0.85 | Below this, R:R is favorable |
| Entry T window | 10 s ≤ T ≤ 280 s | Skip last 10 s (latency) and first 20 s (vol warming) |

### Expected value (60% win rate, ~200 trades/day)

- Scalp leg: 200 × $0.10 EV = ~$20/day
- Deep-ITM resolution holds: ~30/day × +$0.30 incremental = ~$9/day
- **Median expected: ~$30–40/day. Good days: $50–80. $150/day is the optimistic ceiling.**

---

## 3. Fair-value model

### Binary pricing formula

For a 5-min UP/DOWN binary settling against `BTC > target` at window close:

```
F_up = N( (BTC_now - target) / (sigma * sqrt(T)) )
F_dn = 1 - F_up
```

where `N(·)` is the standard normal CDF (computed as `0.5 * (1 + erf(d / sqrt(2)))` — no scipy dependency required), `sigma` is BTC's per-second standard deviation in dollars (units: $/√sec), `T` is seconds remaining.

Under a Brownian motion assumption for BTC over 5 minutes, this is the probability of finishing above target. It's the same model market makers use; our edge is timing, not modeling.

### Volatility estimator

From the engine's existing `spot_history` (310 s rolling buffer of `(ts, price)`):

```python
def compute_sigma(spot_history, lookback_secs=60):
    now = time.time()
    pts = [(t, p) for t, p in spot_history if t >= now - lookback_secs]
    if len(pts) < 10:
        return SIGMA_FALLBACK   # $5/sec

    # Brownian-motion normalization: price increment over dt has stddev = σ·√dt,
    # so dividing each increment by √dt makes them iid with stddev = σ_per_sec.
    norm_incs = [(p2 - p1) / math.sqrt(max(t2 - t1, 1e-3))
                 for (t1, p1), (t2, p2) in zip(pts, pts[1:])]
    sd = stdev(norm_incs)   # this is σ in $/sqrt(sec), i.e. per-second stddev
    return clamp(sd, SIGMA_FLOOR, SIGMA_CEIL)  # [$2, $20] per √sec
```

Note: `σ` carries units of $/√sec (the standard deviation of a 1-second price move). The fair-value formula `σ·√T` then produces $-units, matching `BTC − target` in the numerator.

- **Floor ($2/sec)** prevents pricing UP/DOWN too close to 0/1 in dead-vol periods (we'd over-trust noise mispricings).
- **Ceil ($20/sec)** prevents pricing both sides at ~0.50 during a flash crash (we'd see false edges everywhere).

### Sanity-check (BTC=$60,000, target=$60,000, σ=$5/sec)

| Scenario | T (s) | BTC − target | d | F_up | F_dn |
|---|---|---|---|---|---|
| Mid window, flat | 150 | 0 | 0.00 | 0.500 | 0.500 |
| Mid window, +$30 | 150 | +30 | 0.49 | 0.688 | 0.312 |
| Late window, +$30 | 30 | +30 | 1.10 | 0.864 | 0.136 |
| Late window, +$60 | 30 | +60 | 2.19 | 0.986 | 0.014 |
| Last 10 s, flat | 10 | 0 | 0.00 | 0.500 | 0.500 |

### Edge calculation

Per Pyth tick, for each side:

```
edge_up = F_up - up_ask     # how much fair value exceeds the ask
edge_dn = F_dn - down_ask
```

Enter when `edge ≥ MIN_EDGE` ($0.04). The 4-cent threshold covers:
- ~$0.01–0.02 model error (vol mis-estimate)
- ~$0.01 spread cost on exit
- ~$0.01 safety margin

---

## 4. Entry rule

Per Pyth tick (~400 ms), evaluate both sides. At most one entry per tick (the higher-edge side wins ties).

```python
def should_enter(side, state, fair, ask, T, depth_usd) -> bool:
    if state.auto.busy or state.auto.signal_pending: return False
    if state.daily_pnl.killed(): return False
    if state.breaker.paused(): return False
    if state.balance < STRAT_AUTO_SIZE_BASE: return False
    if T < STRAT_T_ENTRY_MIN or T > STRAT_T_ENTRY_MAX: return False
    if not ask or ask > STRAT_MAX_ENTRY_PRICE: return False
    if depth_usd < STRAT_MIN_BOOK_DEPTH: return False
    if has_holding(side): return False
    if has_holding(other_side(side)): return False   # hedge OFF
    edge = fair - ask
    if edge < STRAT_MIN_EDGE: return False
    return True
```

### Tie-breaker

If both UP and DOWN qualify on the same tick, pick the side with the larger `edge`. Don't enter both (hedge mode is off by default).

### Hard guards (checked before model fires)

| Guard | Reason |
|---|---|
| `up_ask + down_ask < 0.96` | Book is broken/illiquid; sums shouldn't fall below ~par. |
| `up_ask + down_ask > 1.10` | Excessive spread; we'd lose to bid-ask on exit. |
| `\|btc − target\| > 5·σ·√T` | Outlier event; model unreliable, sit out. |
| `target_price == 0` | Window's `openPrice` not yet set; can't compute fair. |
| `len(spot_history) < 30 s of data` | Vol estimate too noisy. |

### Order type

**FOK** (fill-or-kill market order) for entries. We want the fill *now* at the visible ask, before the orderbook reprices. GTC limit risks the price moving past us.

### What this replaces from the current strategy

| Removed | Replacement |
|---|---|
| `STRAT_DELTA_THRESHOLD` ($100 Δ entry) | `MIN_EDGE` ($0.04) — model handles arbitrarily small Δ when σ is small enough to matter. |
| `STRAT_MOMENTUM_THRESHOLD` (2-sec momentum) | σ-aware fair-value gap — implicit momentum encoding. |
| `STRAT_LAST_WINDOW_*` rules | Generic T < 280 entries; deep-ITM hold (Section 5) covers the late-window case. |
| `STRAT_PROFIT_TARGET` ($0.05) | `STRAT_TP_PER_SHARE` ($0.10) — explicit per-share TP. |
| `auto.buy_count < 3` cap | Single-position constraint (`has_holding(side)`). |

### Preserved from the current strategy

- `_place_buy` / `_place_sell` / `_submit_order` plumbing (untouched).
- `auto.busy` / `signal_pending` serialization.
- Insufficient-balance auto-stop.
- FOK retry-on-balance-error logic in `_submit_order`.

---

## 5. Exit rule

Per Pyth tick, evaluate every open holding. Exits checked **before** entries on the same tick.

```python
def should_exit(holding, T, top_bid):
    if not top_bid: return None                    # no bid → can't sell
    pnl_per_share = top_bid - holding.entry_price
    
    # 1. Take profit — lock the win (always wins, per design pick 4a)
    if pnl_per_share >= STRAT_TP_PER_SHARE:
        return ("TP", top_bid)
    
    # 2. Deep-ITM resolution hold — let it settle for the full $1
    if T <= 30 and top_bid >= STRAT_DEEP_ITM_THRESHOLD:
        return None                                # HOLD to resolution
    
    # 3. Time-stop — flatten before close
    if T <= STRAT_T_TIMEOUT_EXIT:
        return ("Timeout", top_bid)
    
    # 4. Stop loss — accept the loss while bid still exists
    if pnl_per_share <= -STRAT_SL_PER_SHARE:
        return ("SL", top_bid)
    
    return None
```

### Priority order rationale

| Priority | Reason |
|---|---|
| TP first | Guaranteed win — never pass it up for a "maybe better" deep-ITM hold. |
| Deep-ITM hold second | Only fires when TP isn't already triggered (i.e. bid < entry+0.10 but ≥ 0.92 — happens when entry was ≥ ~0.82). Captures the last-window settlement premium. |
| Time-stop third | At T ≤ 8 s, blockchain confirmation latency means we can't safely place new exits. Flatten. |
| SL last | A drawdown about to recover into TP is preferable to a forced-out loss. SL only triggers when also not deep-ITM. |

### Sell order type

**FOK** against the top bid. SL/TP threshold is on `bid`, so price is already committed.

### Edge cases

- **No bid available** (book empty on our side): hold and re-check next tick. If T ≤ 8 s we accept worst-case resolution.
- **Bid < SL but T ≤ 8 s**: time-stop wins (priority 3 above SL). Flatten at whatever bid exists.
- **Submit fails** (balance/network): existing `_submit_order` retry logic handles transient errors. `auto.busy` clears in `finally`.
- **Concurrent exit + entry on same tick**: exits always win for `auto.busy`; entries wait the next tick.

### Worked examples

```
T=200s: BTC=60,030, target=60,000, σ=4 → F_up=0.78. up_ask=0.71. Edge=0.07. ENTER UP at 0.71.
        Position: 2.11 shares (1.50/0.71). TP=0.81. SL=0.643.
T=180s: BTC=60,050. up_bid=0.79. pnl=+0.08/sh. Hold (TP not hit).
T=160s: BTC=60,055. up_bid=0.82. pnl=+0.11/sh ≥ 0.10 → SELL TP at 0.82.
        Realized: 2.11 × 0.11 ≈ +$0.23.
```

```
T=200s: ENTER UP at 0.71.
T=190s: BTC=60,010. up_bid=0.66. pnl=-0.05. Hold.
T=170s: BTC=59,990. up_bid=0.62. pnl=-0.09 ≤ -0.067 → SELL SL at 0.62.
        Realized: 2.11 × -0.09 ≈ -$0.19.
```

```
T=60s:  ENTER UP at 0.84 (BTC well above target). Edge from σ-shrinkage near close.
T=30s:  BTC=60,200. up_bid=0.94. pnl=+0.10 → TP fires (priority 1).
        SELL at 0.94. Realized: 1.79 × 0.10 ≈ +$0.18.
        (Note: per design pick 4a, TP wins over deep-ITM hold here.)
```

---

## 6. Risk limiters & kill-switches

### 6.1 Daily P&L kill-switch

```python
class DailyPnL:
    def __init__(self):
        self.realized = 0.0
        self.day = utc_today()
    
    def add(self, pnl_usd: float):
        if utc_today() != self.day:
            self.day = utc_today()
            self.realized = 0.0
        self.realized += pnl_usd
    
    def killed(self) -> bool:
        return self.realized <= -STRAT_DAILY_KILL_USD
```

- **Reset boundary:** UTC 00:00 (matches Polymarket's market clock).
- **When killed:** `auto.enabled = False`, log a clear "DAILY KILL" event, broadcast to UI.
- **Re-enable:** manually toggling auto-trade resets implicitly via the next tick check.

### 6.2 Consecutive-loss circuit breaker

```python
class CircuitBreaker:
    def __init__(self):
        self.consec_losses = 0
        self.pause_until = 0.0
    
    def on_close(self, pnl_usd: float):
        if pnl_usd < 0:
            self.consec_losses += 1
            if self.consec_losses >= STRAT_CONSEC_LOSS_LIMIT:
                self.pause_until = time.time() + STRAT_BREAKER_PAUSE_SEC
                self.consec_losses = 0      # reset after firing
        else:
            self.consec_losses = 0          # any winner resets
    
    def paused(self) -> bool:
        return time.time() < self.pause_until
```

**Why 5 losses / 60 s?** Five consecutive losses at $0.20 each = −$1.00. Not catastrophic but a clear signal the model is mispriced (likely σ estimate is stale during a regime shift). 60 s lets the vol estimator refresh before re-engaging.

### 6.3 Hedge mode (OFF in v1)

For both `edge_up ≥ 0.04` AND `edge_dn ≥ 0.04` to hold simultaneously, the book must satisfy `up_ask + down_ask ≤ F_up + F_dn − 0.08 = 0.92`. That's an extreme dislocation (~8 cents of arbitrage on the par sum). It happens, but rarely.

**Decision: hedge mode is OFF in v1.** Only one open position at a time. If the opposite side later shows ≥ 0.04 edge, we ignore it — the existing position will likely TP into it anyway, freeing the slot. Simpler state machine, easier to reason about.

### 6.4 Preserved guards (already in code)

- `balance < $1` → `_auto_stop`
- `balance < SIZE` → `_auto_stop`
- `_clob is None` → no entries / exits
- Insufficient-USDC error in `_submit_order` → `_auto_stop`

### 6.5 Spread / liquidity sanity

- `up_ask + down_ask ∉ [0.96, 1.10]` → no entry on either side this tick.
- Top-of-book size × ask < $1.50 → no entry on that side.
- Spot history < 30 s of data → no entry (vol estimator unreliable).

### 6.6 Intentionally NOT in v1

| Excluded | Why |
|---|---|
| Kelly-fraction sizing | Fixed $1.50 is simpler. Revisit after 2 weeks of data. |
| Multi-tick momentum filter | The σ-aware fair-value already encodes momentum implicitly. |
| Reactive book-walking | Walking the book to fill larger size adds slippage risk. |
| ML/LSTM price prediction | Out of scope and probably overfit. |
| Shorting | Polymarket CLOB doesn't natively short; covered by buying opposite side. |

### 6.7 Observability

Every entry decision (whether or not it fires) emits a debug-level log line with:
`T`, `BTC`, `target`, `σ`, `F_up`, `F_dn`, `up_ask`, `down_ask`, `edge_up`, `edge_dn`, `decision`.

Every closed trade emits a structured event:
`{entry_price, exit_price, shares, T_at_entry, T_at_exit, reason, pnl_usd, edge_at_entry, sigma_at_entry}`.

---

## 7. Implementation plan & code organization

### 7.1 File layout

```
strategy.py              — StrategyMixin (orchestration; calls into pricing/risk/exec)
strategy_pricing.py      — pure functions: compute_sigma, compute_fair, binary_norm_cdf
strategy_risk.py         — DailyPnL, CircuitBreaker (stateful but small; no I/O)
strategy_exec.py         — _place_buy, _place_sell, _submit_order (lifted from current strategy.py)
config.py                — add new STRAT_* constants (see Section 8)
tests/test_strategy_pricing.py
tests/test_strategy_risk.py
tests/test_strategy_signals.py    — entry/exit decision tests against synthetic state
```

Pricing math, risk state, and order submission are independently testable. The current `strategy.py` mixes signal logic with order plumbing, which makes the decision rules hard to unit-test in isolation.

### 7.2 Engine integration

The engine's existing `_on_price_tick(price, change_2s)` hook stays. `change_2s` is no longer used (the σ model subsumes it), but we keep the parameter for compatibility — just ignore it.

One small engine change — `EngineState.auto` gains telemetry fields:

```python
@dataclass
class AutoState:
    # ... existing fields ...
    realized_pnl_today: float = 0.0
    daily_killed:       bool  = False
    sigma_per_sec:      float = 0.0     # last computed σ
    last_fair_up:       float = 0.0
    last_fair_dn:       float = 0.0
```

These are informational; broadcast in `_broadcast_auto_state`. No new types.

### 7.3 Tick loop pseudocode (the new `_check_main_signal`)

```python
async def _check_main_signal(self, btc_price, _change_2s_unused):
    self.state.auto.signal_pending = False
    
    if not self._preflight_ok(): return    # CLOB ready, market loaded, balance ok
    
    T = self.state.market.end_ts - time.time()
    if T <= 0: return
    
    # 1. Compute σ and fair values
    sigma   = compute_sigma(self.state.spot_history)
    fair_up = compute_fair(btc_price, self.state.target_price, T, sigma)
    fair_dn = 1.0 - fair_up
    self.state.auto.sigma_per_sec = sigma
    self.state.auto.last_fair_up  = fair_up
    self.state.auto.last_fair_dn  = fair_dn
    
    # 2. Check exits FIRST (Section 5 logic)
    for holding, top_bid in self._iter_holdings_with_bids():
        decision = should_exit(holding, T, top_bid)
        if decision:
            reason, sell_price = decision
            await self._place_sell(holding.direction, holding.token,
                                   sell_price, holding.shares,
                                   "FOK", reason)
            return     # one action per tick; entries wait
    
    # 3. Risk gates
    if self._daily_pnl.killed():
        self._auto_stop("Daily kill -$20 hit"); return
    if self._breaker.paused(): return
    
    # 4. Spread/liquidity sanity
    if not self._book_sane(): return
    
    # 5. Compute edges; pick best side
    up_ask, up_depth = self._top_ask_with_depth("UP")
    dn_ask, dn_depth = self._top_ask_with_depth("DOWN")
    
    candidates = []
    if self._side_eligible("UP", up_ask, up_depth, T):
        edge = fair_up - up_ask
        if edge >= STRAT_MIN_EDGE: candidates.append(("UP", edge, up_ask, up_depth))
    if self._side_eligible("DOWN", dn_ask, dn_depth, T):
        edge = fair_dn - dn_ask
        if edge >= STRAT_MIN_EDGE: candidates.append(("DOWN", edge, dn_ask, dn_depth))
    
    if not candidates: return
    
    # 6. Pick highest-edge side and enter
    side, edge, ask, depth = max(candidates, key=lambda c: c[1])
    token_id = self.state.market.up_token if side == "UP" else self.state.market.down_token
    label = f"FV+{edge*100:.1f}c"
    await self._place_buy(side, token_id, ask, STRAT_AUTO_SIZE_BASE, "FOK", label)
```

**Helper methods on `BotEngine`** (small, trivially implementable):

| Method | Returns | Notes |
|---|---|---|
| `_preflight_ok()` | `bool` | CLOB authed, market loaded, balance ≥ SIZE, target_price > 0. |
| `_iter_holdings_with_bids()` | `Iterable[(Holding, float)]` | Yields each non-None holding paired with its top bid (or `None`). |
| `_top_ask_with_depth(side)` | `(price, depth_usd)` | `min(asks)` price and `price × size` at top of book. |
| `_side_eligible(side, ask, depth, T)` | `bool` | Wraps the per-side gates in §4 (no holding, T window, ask ≤ MAX_ENTRY_PRICE, depth ≥ MIN_BOOK_DEPTH). |
| `_book_sane()` | `bool` | UP+DOWN ask sum ∈ [BOOK_PAR_MIN, BOOK_PAR_MAX]; spot_history ≥ 30 s; outlier guard. |

### 7.4 P&L accounting hook

In `_place_sell`, after a confirmed fill:

```python
pnl_usd = (sell_price - holding.entry_price) * holding.shares
self._daily_pnl.add(pnl_usd)
self._breaker.on_close(pnl_usd)
self.state.auto.realized_pnl_today = self._daily_pnl.realized
```

Single source of truth for kill-switch state.

### 7.5 Frontend (out of scope for v1)

New `AutoState` fields (`realized_pnl_today`, `sigma_per_sec`, `last_fair_up/dn`) are auto-included in the broadcast `auto_state` event. Frontend just adds three small displays. No API changes needed.

### 7.6 Migration / rollout

1. Implement and unit-test `strategy_pricing.py` and `strategy_risk.py` first.
2. Replace `strategy.py` orchestration; keep `_place_buy`/`_place_sell`/`_submit_order` byte-identical.
3. Run **paper mode** for 24 h: no real orders, just log every entry/exit decision with full state. Compare to actual orderbook moves to validate the model.
4. Enable real trading at $1.50 size for 24 h. Monitor.
5. If stable (daily P&L within expected range), maintain. If not, tune Section 8 parameters.

---

## 8. Parameters & calibration

### 8.1 Initial constants (in `config.py`)

```python
# Strategy v2: fair-value latency scalper
STRAT_AUTO_SIZE_BASE     = float(os.getenv("STRAT_AUTO_SIZE_BASE",     "1.50"))
STRAT_TP_PER_SHARE       = float(os.getenv("STRAT_TP_PER_SHARE",       "0.10"))
STRAT_SL_PER_SHARE       = float(os.getenv("STRAT_SL_PER_SHARE",       "0.067"))
STRAT_DEEP_ITM_THRESHOLD = float(os.getenv("STRAT_DEEP_ITM_THRESHOLD", "0.92"))
STRAT_MIN_EDGE           = float(os.getenv("STRAT_MIN_EDGE",           "0.04"))
STRAT_MAX_ENTRY_PRICE    = float(os.getenv("STRAT_MAX_ENTRY_PRICE",    "0.85"))
STRAT_MIN_BOOK_DEPTH     = float(os.getenv("STRAT_MIN_BOOK_DEPTH",     "1.50"))
STRAT_T_ENTRY_MIN        = float(os.getenv("STRAT_T_ENTRY_MIN",        "10"))
STRAT_T_ENTRY_MAX        = float(os.getenv("STRAT_T_ENTRY_MAX",        "280"))
STRAT_T_TIMEOUT_EXIT     = float(os.getenv("STRAT_T_TIMEOUT_EXIT",     "8"))
STRAT_DAILY_KILL_USD     = float(os.getenv("STRAT_DAILY_KILL_USD",     "20"))
STRAT_CONSEC_LOSS_LIMIT  = int  (os.getenv("STRAT_CONSEC_LOSS_LIMIT",  "5"))
STRAT_BREAKER_PAUSE_SEC  = float(os.getenv("STRAT_BREAKER_PAUSE_SEC",  "60"))
STRAT_SIGMA_LOOKBACK_SEC = float(os.getenv("STRAT_SIGMA_LOOKBACK_SEC", "60"))
STRAT_SIGMA_FLOOR        = float(os.getenv("STRAT_SIGMA_FLOOR",        "2.0"))
STRAT_SIGMA_CEIL         = float(os.getenv("STRAT_SIGMA_CEIL",         "20.0"))
STRAT_SIGMA_FALLBACK     = float(os.getenv("STRAT_SIGMA_FALLBACK",     "5.0"))
STRAT_BOOK_PAR_MIN       = float(os.getenv("STRAT_BOOK_PAR_MIN",       "0.96"))
STRAT_BOOK_PAR_MAX       = float(os.getenv("STRAT_BOOK_PAR_MAX",       "1.10"))
```

### 8.2 Parameter rationale

| Param | Value | Reasoning |
|---|---|---|
| `AUTO_SIZE` | $1.50 | 3% of $50; affordable concurrent positions. |
| `TP_PER_SHARE` | $0.10 | 2× expected reaction-bar move (~5c) — keeps win rate ~60%. |
| `SL_PER_SHARE` | $0.067 | 1.5:1 reward:risk; matches tight-risk profile. |
| `DEEP_ITM_THRESHOLD` | $0.92 | Article's settlement-edge sweet spot. |
| `MIN_EDGE` | $0.04 | Covers ~$0.02 model error + $0.01 spread + $0.01 safety. |
| `MAX_ENTRY_PRICE` | $0.85 | Above this, R:R is unfavorable (max upside <$0.15). |
| `MIN_BOOK_DEPTH` | $1.50 | Need to actually fill our trade. |
| `T_ENTRY_MIN/MAX` | 10/280 s | Skip last 10 s (latency) and first 20 s (vol estimator warming). |
| `T_TIMEOUT_EXIT` | 8 s | Hard flatten before resolution risk. |
| `DAILY_KILL_USD` | $20 | 40% of $50 capital. |
| `CONSEC_LOSS_LIMIT` | 5 | −$1 cumulative drawdown trips a regime-shift cool-down. |
| `BREAKER_PAUSE_SEC` | 60 | One full vol-lookback window of new data. |
| `SIGMA_LOOKBACK_SEC` | 60 | Recent enough to track regime, long enough for stable estimate. |
| `SIGMA_FLOOR/CEIL` | $2/$20 per sec | Prevents pricing degeneration in dead-vol or flash-crash regimes. |
| `SIGMA_FALLBACK` | $5/sec | Used during cold start (first 30 s). |
| `BOOK_PAR_MIN/MAX` | $0.96/$1.10 | UP+DOWN ask sum must be roughly at par. |

### 8.3 Calibration plan (week 1 after deploy)

1. **Day 1 — Paper mode.** No real orders. Log every entry decision with full state. Verify:
   - σ is in a reasonable range ($3–$10/sec typically).
   - Fair-value calculations cross MIN_EDGE roughly 100–300 times/day.
   - Decision distribution: ~60–70% no-entry, ~30–40% would-enter.

2. **Day 2 — Real $1.50.** Live trade at full design. Track:
   - Realized win rate (target ≥ 55%).
   - Average win / average loss in $/share.
   - Daily P&L vs. expected EV ($30–$40/day median).

3. **Day 3–7 — Tune one knob at a time.**
   - If win rate < 55%: raise `MIN_EDGE` to $0.05.
   - If trade count < 100/day: lower `MIN_EDGE` to $0.03.
   - If σ estimate looks off: change `SIGMA_LOOKBACK_SEC`.
   - **Never change >1 knob per day** — you'll lose causality.

4. **Day 8+ — If stable.** Consider raising `AUTO_SIZE` to $2.00 (4% of capital). Linear EV increase, risk shape unchanged.

### 8.4 Out-of-scope kill conditions

- Engine restart during the day → realized P&L resets to 0. Acceptable: total drawdown for the *session* is what we track. (Future: persist `daily_pnl` to disk if needed.)
- Polymarket maintenance / WS disconnect → existing reconnect logic handles it. New strategy doesn't add anything here.

---

## 9. Testing

### 9.1 Unit tests — `strategy_pricing.py`

- `binary_norm_cdf(0) == 0.5`, `(±∞) == 0/1`, monotone in `d`.
- `compute_fair(BTC=target, ...) == 0.5` for all T, σ.
- `compute_fair(BTC > target, T → 0)` → 1.0; `(BTC < target, T → 0)` → 0.0.
- `compute_sigma(empty) == SIGMA_FALLBACK`.
- `compute_sigma(constant_price)` → `SIGMA_FLOOR` (clamped from 0).
- `compute_sigma(synthetic_brownian)` matches expected analytical σ within 20%.

### 9.2 Unit tests — `strategy_risk.py`

- `DailyPnL.add` accumulates within day.
- `DailyPnL` resets at UTC midnight (mock `utc_today()`).
- `DailyPnL.killed()` true at exactly −$20.
- `CircuitBreaker` trips at exactly 5 losses, resets on win.
- `CircuitBreaker.paused()` clears after `BREAKER_PAUSE_SEC`.

### 9.3 Integration tests — `strategy_signals.py`

- Build synthetic `EngineState`; assert `should_enter` fires on edge ≥ MIN_EDGE.
- Assert `should_enter` returns False when:
  - `daily_pnl.killed()`
  - `breaker.paused()`
  - `T < 10` or `T > 280`
  - book par sum out of range
  - depth < MIN_BOOK_DEPTH
  - already holding that side
- Assert `should_exit` returns TP/SL/Timeout/None per worked examples in Section 5.

### 9.4 Paper mode

A `STRAT_PAPER_MODE` env flag short-circuits `_submit_order` and returns a synthetic fill at the requested price. Logs all decisions. Used for the Day-1 dry run.

### 9.5 Live shadow

After paper mode, enable real trading at `STRAT_AUTO_SIZE_BASE = 0.50` (a third of design size) for 1 hour as a final smoke test before going to $1.50.

---

## 10. Open questions / future work

- **Fee model.** Polymarket CLOB currently has 0% trading fees, but an explicit `fee` constant (default 0) should be added so future fee changes don't silently invalidate the EV math.
- **Sigma per-asset.** This design is BTC-only. If we expand to ETH/SOL 5-min markets, σ must be estimated per asset.
- **Persistence.** Daily P&L resets on engine restart. If the engine restarts mid-day, we lose the kill-switch memory. Consider a simple JSON file keyed by UTC date.
- **Adaptive sizing.** Once we have 2 weeks of trade data, evaluate Kelly-fraction sizing (capped at e.g. 5% of capital).
- **UI surface.** Add `realized_pnl_today`, `sigma_per_sec`, `last_fair_up/dn` to the React frontend's auto-trade panel for live monitoring.

---

## Appendix A — Sources

- [Polymarket Debuts 5-Minute Bitcoin Prediction Markets With Instant Settlement (CoinMarketCap)](https://coinmarketcap.com/academy/article/polymarket-debuts-5-minute-bitcoin-prediction-markets-with-instant-settlement)
- [Deep Dive: How Chainlink Data Streams Power Polymarket's 5-Minute Settlement (BlockEden Forum)](https://blockeden.xyz/forum/t/deep-dive-how-chainlink-data-streams-power-polymarkets-5-minute-settlement-oracle-architecture-for-high-frequency-prediction-markets/786)
- [Unlocking Edges in Polymarket's 5-Minute Crypto Markets (Medium, Benjamin-Cup)](https://medium.com/@benjamin.bigdev/unlocking-edges-in-polymarkets-5-minute-crypto-markets-last-second-dynamics-bot-strategies-and-db8efcb5c196)
- [Polymarket's 5-Minute Crypto Prediction Markets Explode to $60M Daily Volume (CryptoRank)](https://cryptorank.io/news/feed/ac145-polymarket-crypto-prediction-markets-volume)
- [Real-Time Data Socket — Polymarket Documentation](https://docs.polymarket.com/market-data/websocket/rtds)
- [Data Streams: Low-Latency Market Data for DeFi (Chainlink)](https://chain.link/data-streams)
