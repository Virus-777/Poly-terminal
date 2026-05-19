# Hybrid maker-first 5m BTC strategy (v3)

**Status:** Draft
**Date:** 2026-05-19
**Replaces:** the momentum/Δ taker logic in `engine.py::_check_main_signal` (including the WIP `FORCE_FLAT_T_SEC` / `NO_BUY_T_SEC` patches on `main`).

## 1. Context and motivation

The current strategy is a Pyth-tick-driven taker: a 10-tick price track triggers a BUY UP/DOWN signal when `|Δ| ≥ MOMENT_THRESHOLD_USD` and price is on the same side of `target_price` as the move. It submits FAK orders for entries and FAK orders at fill+TP for exits.

**Live latency reality:** order submission through `py_clob_client_v2` takes 200–1200 ms end-to-end (capture → SDK → POST → confirm). At 200–1200 ms the taker strategy cannot win against sub-100 ms bots that own 73% of the arb profit in 2026 ([ILLUMINATION 2026](https://medium.com/illumination/beyond-simple-arbitrage-4-polymarket-strategies-bots-actually-profit-from-in-2026-ddacc92c5b4f)). Round-trip taker fees alone (`C × 0.07 × p × (1-p)` ≈ 3.5¢ at p=0.5) eat most of any 5-min binary edge. A public live audit of the identical archetype ([Jung-Hua Liu](https://medium.com/@gwrx2005/ai-augmented-arbitrage-in-short-duration-prediction-markets-live-trading-analysis-of-polymarkets-8ce1b8c5f362)) lost 49.5% and 13% of bankroll on two runs.

**Pivot:** the strategy stops being a taker. It becomes a maker — posting resting limit orders, earning the spread and Polymarket's 20% maker rebate ([Polymarket maker rebates](https://docs.polymarket.com/developers/market-makers/maker-rebates-program)). Resting orders are immune to fill-race latency; only cancel latency matters, and that is absorbed by quoting wider than naive fair value.

**Target:** stable profit ≈ $1 / 5-min window on $50 capital. Realistic per-window expectation after calibration is $0.35–0.55 central / ~$1 ceiling. Daily expectation $50–100 central / $145 ceiling.

## 2. Scope

In-scope:
- Replace `_check_main_signal` with a four-module hybrid: maker-first quoting, statistical fair-value, end-of-window certain-winner, complement arbitrage.
- Add resting-order bookkeeping and an explicit `_cancel_order` engine method.
- Add risk envelope: daily-loss kill, consec-loss kill, single-window kill.
- Three-phase rollout: paper → micro-live ($1/quote) → live.

Out-of-scope:
- Frontend changes. The existing WS event protocol does not change; the UI continues to render auto state, positions, balance, logs.
- Manual-trade endpoints. Untouched.
- Order plumbing (`_place_buy`, `_place_sell`, `_submit_order`). Reused as-is.
- Position/balance/preflight workers. Unchanged.
- New external dependencies. The fair-value math is one normal CDF; pure stdlib.

## 3. Architecture

```
                         ┌─────────────────────────────┐
                         │ BotEngine._check_strategy() │
                         │   (priority-ordered router) │
                         └──────┬──────────────────────┘
                                │
        ┌───────────────────────┼───────────────────────┐
        │                       │                       │
        ▼                       ▼                       ▼
┌─────────────────┐   ┌───────────────────┐   ┌──────────────────┐
│ complement_arb  │   │  endgame (T≤60s)  │   │ mid-window maker │
│  (highest pri)  │   │ certain-winner +  │   │  AS-lite quoting │
└────────┬────────┘   │   force-flat      │   │ around p_fair    │
         │            └─────────┬─────────┘   └────────┬─────────┘
         │                      │                      │
         └──────────────────────┼──────────────────────┘
                                ▼
                  ┌──────────────────────────────┐
                  │   _place_buy / _place_sell   │
                  │   _cancel_order  (new)       │
                  │   (existing FAK/GTC plumbing)│
                  └──────────────────────────────┘
```

### 3.1 New pure modules (stateless, stdlib-only)

| Module | Responsibility | Key public functions |
|---|---|---|
| `strategy_fair.py` | Black–Scholes binary fair value + rolling σ | `compute_fair(spot, open_price, sigma, T_remaining) -> float`<br>`compute_sigma(spot_history, lookback_s) -> float`<br>`binary_norm_cdf(x) -> float` |
| `strategy_maker.py` | Inventory-aware quote generation (Avellaneda–Stoikov-lite) | `desired_quotes(p_fair, book, inventory, sigma, T_remaining, params) -> list[QuoteAction]` |
| `strategy_endgame.py` | Last-60 s certain-winner detector + force-flat | `endgame_action(spot, open_price, sigma, T_remaining, inventory, book, params) -> EndgameAction` |
| `strategy_complement.py` | Risk-free `ask_up + ask_down < $1 − margin` sniffer | `complement_opportunity(up_book, down_book, params) -> ArbOrder \| None` |

All four modules:
- Accept plain dataclasses / tuples; never reference `BotEngine` or `EngineState`.
- Return action objects (`QuoteAction`, `EndgameAction`, `ArbOrder`) that the orchestrator translates to engine calls.
- Cover under unit tests with no asyncio, no network, no fixtures beyond the dataclasses.

### 3.2 Orchestrator on `BotEngine`

`_check_strategy(self, now: float, price: float, track: list[float])` replaces `_check_main_signal`. Same call site (`_on_pyth_tick`); same `auto.busy` interlock. Evaluation order, top-down, short-circuit on first action:

1. **Complement arb** — `strategy_complement.complement_opportunity(...)`. If non-None, fire two simultaneous FAK orders and return. Runs every tick.
2. **Endgame** — if `T_remaining ≤ STRAT_ENDGAME_T_S`, call `strategy_endgame.endgame_action(...)`. Translate the returned action and return.
3. **Mid-window maker** — if `T_remaining ≤ STRAT_MID_T_MAX_S` (default 240; the lower bound is implicit because endgame already short-circuited at `T_remaining ≤ STRAT_ENDGAME_T_S`), call `strategy_maker.desired_quotes(...)`. Reconcile against `EngineState.auto.open_orders` (post / cancel / leave-alone) and return.

If `T_remaining > STRAT_MID_T_MAX_S` (warmup, default first 60 s of the window), no-op — we are still accumulating σ history.

### 3.3 Engine-level state additions

Added to `EngineState.auto` (`models.py`):

```python
@dataclass
class OpenOrderTrack:
    client_id: str        # echo back from CLOB
    token: str            # UP or DOWN CLOB token id
    side: str             # "BUY" or "SELL"
    price: float
    size: float
    posted_ts: float
    spot_at_post: float   # BTC spot at the moment we issued the post — used by §4.4 adverse-cancel
    status: str           # "POSTED" | "FILLED" | "CANCELLED" | "CANCEL_INFLIGHT"

@dataclass
class InventoryState:
    shares_up: float
    shares_down: float
    entry_up_price: float    # vwap of fills on UP
    entry_down_price: float
    entry_up_ts: float
    entry_down_ts: float

@dataclass
class SigmaState:
    last_computed_ts: float
    last_sigma: float
    history_window_s: float
```

`InventoryState` replaces the existing `holding_up` / `holding_down` singletons (a thin migration: today's `Holding` is a special case of `InventoryState` with `shares_other = 0`).

### 3.4 New engine method

```python
async def _cancel_order(self, client_id: str, reason: str) -> bool:
    ...
```

Wraps `py_clob_client_v2.cancel_order(order_id=...)`. Updates the matching `OpenOrderTrack` to `CANCEL_INFLIGHT` immediately (optimistic), and on response either marks it `CANCELLED` or rolls back to `POSTED` (cancel-too-late case). Logs latency separately so we can measure real-world cancel responsiveness vs the 200–1200 ms post latency.

### 3.5 What gets retired

Deleted, not flagged:
- `_check_main_signal` body (the momentum/Δ logic).
- `MOMENT_THRESHOLD_USD`, `MOMENT_COOLDOWN_SEC`, `MOMENT_MAX_SHARE_PRICE`, `MOMENT_MIN_SHARE_PRICE`, `MOMENT_TP_PER_SHARE` in `config.py` and `.env.example`.
- The uncommitted `FORCE_FLAT_T_SEC` / `NO_BUY_T_SEC` patches — replaced by `STRAT_FORCE_FLAT_T_S` and the new endgame logic.

The `_last_signal_ts` per-side cooldown disappears; it is meaningless for a quoting strategy.

## 4. Mid-window maker loop

Triggers when `STRAT_MID_T_MIN_S ≤ T_remaining ≤ STRAT_MID_T_MAX_S` (defaults 30 / 240).

### 4.1 Fair value (strategy_fair)

```
σ        = compute_sigma(spot_history, STRAT_SIGMA_LOOKBACK_S)         # default 60 s realized
σ_T      = σ × sqrt(T_remaining / 300)                                  # vol scaled to window remaining
p_fair   = Φ( ln(spot / open) / σ_T )                                   # binary BS for "spot > open at T=0"
```

`compute_sigma` uses log-returns over the lookback: `σ = stdev(ln(p_t / p_{t−1})) × sqrt(N_per_window)`. `Φ` is `binary_norm_cdf` (Abramowitz–Stegun 7.1.26 series, ≤ 1e-7 error, stdlib `math` only).

`SigmaState` caches the most recent σ; recomputed only every `STRAT_SIGMA_REFRESH_S` (default 5 s) to bound CPU.

### 4.2 Quote generation (strategy_maker)

Avellaneda–Stoikov-lite. With inventory imbalance `q = shares_up − shares_down` (units: shares; sign indicates direction):

```
reservation = p_fair − γ × q × σ²                                       # AS reservation price
half_spread = (BUFFER × σ_T) + (γ × σ² / 2)
desired_bid_up   = clamp(reservation       − half_spread, 0.01, 0.99)
desired_ask_up   = clamp(reservation       + half_spread, 0.01, 0.99)
desired_bid_down = clamp((1 − reservation) − half_spread, 0.01, 0.99)
desired_ask_down = clamp((1 − reservation) + half_spread, 0.01, 0.99)
```

`BUFFER` (default 2.0) is the σ-multiplier on the spread component — the latency-staleness absorber. `γ` (default 0.1) is the inventory-aversion coefficient.

`desired_quotes` returns:
- BIDs for sides we don't yet own (post fresh).
- ASKs for sides where we *do* own inventory (TP exits at `entry_fill + STRAT_MAKER_TP`, default 2¢; the AS half-spread is the *floor*, not the actual exit — the actual ASK is `max(entry_fill + STRAT_MAKER_TP, reservation + half_spread)`).
- No quote for a side if the order book is too thin (top-of-book size < `STRAT_MIN_BOOK_DEPTH`, default $20).
- No quote at all if `|p_fair − 0.5| > STRAT_EXTREME_GUARD` (default 0.45) — the market is too one-sided for two-sided quoting.

Returned actions take one of three forms:
- `POST(side, token, price, size)` — new quote.
- `CANCEL(client_id)` — cancel an obsolete quote.
- `LEAVE_ALONE(client_id)` — within `STRAT_REPRICE_THRESHOLD` of desired and < `STRAT_MAX_QUOTE_AGE_S` old.

### 4.3 Orchestrator reconcile

For each desired action returned by `desired_quotes`:
- `POST` → claim `auto.busy`, call `_place_buy(side, ..., order_type="GTC")` or analogous SELL. Append to `auto.open_orders`.
- `CANCEL` → claim `auto.busy`, call `_cancel_order(client_id, reason="reprice")`.
- `LEAVE_ALONE` → no-op.

Only one action per tick (the highest-priority one — POSTs before CANCELs when both are needed, since we want exposure live before old quotes die). The `auto.busy` interlock prevents the next tick from issuing a second action mid-flight.

### 4.4 Adverse-selection emergency cancel

Independent of reconcile, runs every Pyth tick:

```
for each open BID:
  spot_at_post = open_orders[id].spot_at_post
  if (spot has moved K × σ against the BID since posted):
    cancel(id, reason="adverse")

for each open ASK:
  same test, opposite sign
```

`K` default `STRAT_ADVERSE_K = 1.5`. We trigger on a *smaller* σ move than the AS half-spread because cancel latency is 200–1200 ms — by the time the cancel lands, we want to already be a step ahead of the market.

If the order fills before the cancel lands, the orchestrator routes the resulting inventory to the adaptive-exit path in §5.

### 4.5 Sizing

`STRAT_MAKER_SIZE = $5` per quote. With up to four simultaneous quotes (`bid_up`, `ask_up`, `bid_down`, `ask_down`) the mid-window peak exposure is $20. Capital reserved for endgame ($5) + complement arb ($20) + free buffer ($5) = $50.

## 5. End-of-window logic

Triggers when `T_remaining ≤ STRAT_ENDGAME_T_S` (default 60). Mid-window maker stops posting at this boundary; any unfilled mid-window quotes get cancelled in priority order.

### 5.1 Force-flat (T ≤ STRAT_FORCE_FLAT_T_S, default 20)

If `inventory.shares_up > 0`, FAK-sell `shares_up` at best UP bid. Same for DOWN. No exceptions: settlement loss avoidance dominates any spread loss. (This is the spirit of the WIP `FORCE_FLAT_T_SEC` on `main`, ported to the new state model.)

### 5.2 Certain-winner buy (30 ≤ T ≤ 60, no current inventory)

```
σ_T          = σ × sqrt(T_remaining / 300)
delta_sigma  = (spot − open) / σ_T
if |delta_sigma| > STRAT_CERTAIN_THRESHOLD:                             # default 2.0
    winning_side = "UP" if delta_sigma > 0 else "DOWN"
    best_ask     = top ask on winning side
    if STRAT_CERTAIN_MIN_PRICE ≤ best_ask ≤ STRAT_CERTAIN_MAX_PRICE:   # defaults 0.93 / 0.99
        POST limit BUY at best_ask, size = STRAT_ENDGAME_SIZE          # default $5
```

Limit (GTC), not FAK — we have 30 s of runway and want the maker rebate. If unfilled by force-flat time, the order is cancelled by the 5.4 sweep below.

### 5.3 Adaptive exit on mid-window inventory carried into endgame

If at endgame entry we hold inventory:
- Compute `delta_sigma` (as 5.2).
- If `sign(holding) == sign(delta_sigma)` (we are on the winning side) → hold to expiry. Force-flat at T ≤ 20 s will catch it if it doesn't settle as $1.
- If `sign(holding) ≠ sign(delta_sigma)` and `|delta_sigma| > STRAT_ADAPTIVE_CUT_THRESHOLD` (default 1.0) → FAK-sell now, eat the spread.
- Otherwise (small `|delta_sigma|`) → hold; the trade is still near coin-flip EV.

### 5.4 Sweep open mid-window quotes

Cancel every `OpenOrderTrack` with status `POSTED` that was placed by `strategy_maker`. The endgame regime owns the book from `T_remaining ≤ STRAT_ENDGAME_T_S` onward.

## 6. Complement arbitrage

```
function complement_opportunity(up_book, down_book, params):
  best_ask_up   = min ask on UP   (and its size)
  best_ask_down = min ask on DOWN (and its size)
  cost          = best_ask_up + best_ask_down
  if cost < (1.0 − STRAT_COMPLEMENT_MARGIN):                            # default 0.03
    size = min(top size both sides, STRAT_COMPLEMENT_SIZE)              # default $10
    return ArbOrder(buy_up_at=best_ask_up, buy_down_at=best_ask_down, size=size)
  return None
```

On detection, the orchestrator submits **two simultaneous FAK** orders (taker on both legs is intentional — the opportunity decays in <1 s and limit orders risk single-leg fills). Per-event profit: `(1 − cost) × size_shares − 2 × taker_fee_per_share`. Two-leg taker fees at a typical (p_up, p_down) ≈ (0.4, 0.55) work out to ~$0.016/share; the 3¢ margin guarantees ≥ $0.014/share net-positive on every detected event, with most events landing closer to $0.03–0.05/share net.

Detection runs on every WS orderbook update (not Pyth tick) — it is book-event-driven. Misses are expected (we will fill 10–30% of detected events given our latency); each successful event delivers $0.20–$1.00, so 1–2 hits/day = $0.30–1.50/day average.

## 7. Risk envelope

All limits env-overridable (`STRAT_*`):

| Kill | Default | Action |
|---|---|---|
| Daily loss | $15 (30% of capital) | FAK-flat all inventory, halt new posts until calendar-day rollover |
| Consec losing windows | 5 | 30-min pause |
| Single-window mid-flight loss | $5 | Force-flat, skip rest of current window |
| Adverse cancel rate (per 1 min) | 20 | Disable mid-window maker for 5 min (signal: bad σ regime) |

The single-window kill is a defense against pathological microstructure events (flash spike against multiple stuck quotes). The adverse-cancel-rate kill catches `STRAT_SIGMA_LOOKBACK_S` mis-calibration in real time.

## 8. Three-phase rollout

| Phase | Duration | `STRAT_PAPER_MODE` | `STRAT_MAKER_SIZE` | `STRAT_DAILY_LOSS_KILL` | Goal |
|---|---|---|---|---|---|
| 1 — Paper | 1–2 weeks | 1 | $5 | n/a | σ calibration, orchestrator state-machine validation, fill-rate baseline |
| 2 — Micro-live | 1–2 weeks | 0 | $1 | $3 | Real fill-rate measurement, cancel-latency measurement, BUFFER / K tuning |
| 3 — Live | ongoing | 0 | $5 | $15 | Full envelope; weekly P&L review |

Phase transition gates:
- 1 → 2: paper P&L > 0 over the trailing 7 days; no orchestrator deadlocks logged; σ calibration plot looks stable.
- 2 → 3: micro-live P&L within ±$3/day over trailing 7 days; adverse-cancel rate < 5/min average; complement arb has logged ≥ 1 successful event.

## 9. Configuration surface

All new env vars (added to `config.py` and `.env.example`):

```
# Regimes
STRAT_MID_T_MAX_S=240           # mid-window maker becomes active when T_remaining drops to this
                                # (so we wait the first 60 s of the window for σ history to fill).
                                # Lower bound is implicit via STRAT_ENDGAME_T_S short-circuit.
STRAT_ENDGAME_T_S=60            # endgame regime threshold
STRAT_FORCE_FLAT_T_S=20         # force-flat any inventory at T ≤ 20s

# Fair value
STRAT_SIGMA_LOOKBACK_S=60
STRAT_SIGMA_REFRESH_S=5

# Maker
STRAT_BUFFER=2.0                # σ-multiplier for half-spread
STRAT_GAMMA=0.1                 # AS inventory-aversion
STRAT_MAKER_SIZE=5.0            # $/quote
STRAT_MAKER_TP=0.02             # $/share TP above fill
STRAT_REPRICE_THRESHOLD=0.005   # min price drift to trigger reprice
STRAT_MAX_QUOTE_AGE_S=30        # force reprice if quote older than this
STRAT_ADVERSE_K=1.5             # cancel threshold in units of σ
STRAT_MIN_BOOK_DEPTH=20         # skip side if top-of-book size below this
STRAT_EXTREME_GUARD=0.45        # skip two-sided quoting if |p_fair - 0.5| > this

# Endgame
STRAT_CERTAIN_THRESHOLD=2.0     # |delta_sigma| to trigger certain-winner buy
STRAT_CERTAIN_MIN_PRICE=0.93
STRAT_CERTAIN_MAX_PRICE=0.99
STRAT_ENDGAME_SIZE=5.0
STRAT_ADAPTIVE_CUT_THRESHOLD=1.0

# Complement arb
STRAT_COMPLEMENT_MARGIN=0.03    # required gap below $1 — covers 2-leg taker fee with headroom
STRAT_COMPLEMENT_SIZE=10.0

# Risk
STRAT_PAPER_MODE=0
STRAT_DAILY_LOSS_KILL=15.0
STRAT_CONSEC_LOSS_KILL=5
STRAT_SINGLE_WINDOW_KILL=5.0
STRAT_ADVERSE_CANCEL_RATE_KILL=20
```

## 10. Testing

Backend (`pytest` + `pytest-asyncio`):

| Test file | Validates |
|---|---|
| `tests/test_strategy_fair.py` | `compute_fair` matches reference values for known (spot, open, σ, T) tuples; symmetric around `spot == open`; converges to {0,1} as T → 0. `compute_sigma` produces stable results across history lengths and rejects pathological inputs (NaN, empty, all-equal). |
| `tests/test_strategy_maker.py` | `desired_quotes` for {flat, long-UP, long-DOWN, long-both} × {calm σ, volatile σ} × {early, mid, late T}. Inventory skew bends quotes the right direction. Extreme-guard kills two-sided quoting at `p_fair = 0.95`. Min-book-depth skips thin sides. |
| `tests/test_strategy_endgame.py` | Force-flat fires at T=20 s with inventory. Certain-winner buy fires only when `\|delta_sigma\| > 2`. Adaptive exit cuts losing inventory at `\|delta_sigma\| > 1`, holds otherwise. Sweep cancels mid-window quotes only. |
| `tests/test_strategy_complement.py` | Detects opportunity when `best_ask_up + best_ask_down < 0.98`; returns None at the boundary. Sizes correctly when top-of-book is shallow. Returns None on empty book. |
| `tests/test_strategy_orchestrator.py` | Priority order (complement > endgame > mid-window). Regime transitions across `STRAT_ENDGAME_T_S`. `auto.busy` interlock prevents double-firing. Inventory carry-over from mid-window to endgame correctly routes to adaptive-exit. |
| `tests/test_strategy_paper_e2e.py` | One full 5-min window simulated in paper mode with scripted Pyth ticks and synthetic orderbook events. Asserts P&L within reasonable bound, no stuck inventory at T=0, log output well-formed, all three regimes exercised. |

Frontend: no changes (the WS event protocol does not change). Existing `vitest` suites must still pass.

## 11. Known unknowns / open risks

- **σ calibration.** The most fragile parameter. `STRAT_SIGMA_LOOKBACK_S=60` is a starting point; expect to tune in phase 1.
- **Real cancel latency.** We assume 200–1200 ms is symmetric for post and cancel; if cancels are systematically slower we will need to widen `BUFFER` or tighten `STRAT_ADVERSE_K`.
- **CLOB rate limits.** Quote-and-cancel churn could throttle us. Mitigation: `STRAT_REPRICE_THRESHOLD` and `STRAT_MAX_QUOTE_AGE_S` bound the rate. We will measure in phase 1.
- **Fee schedule changes.** Polymarket changed maker rebates in 2025 (referenced in [SwapHunt](https://medium.com/coinmonks/polymarket-just-changed-its-fees-heres-what-bot-traders-need-to-know-c11132e55d5c)); could change again. The complement-arb margin and the maker break-even both depend on the current schedule.
- **Profit expectation is a *range*, not a point.** $1/window is the optimistic ceiling, not a guarantee. Central case is $0.35–0.55/window. Anyone reading this spec should set their expectations accordingly.
