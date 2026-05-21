# Hybrid Limit-Order Strategy — Design

**Date:** 2026-05-21
**Status:** Draft for implementation
**Supersedes:** `BTC-5m-strategy.md` (the market-order strategy)

## Motivation

The current `BTC-5m-strategy.md` describes a directional snipe using **market orders**. Measured end-to-end latency from a Pyth BTC tick to a Polymarket CLOB order acknowledgement is approximately 300–700 ms. Over that window the YES/NO ask routinely moves by 1–3 cents. With market orders this slippage is silently absorbed into the entry price, eroding or eliminating the edge on every trade.

This spec replaces that design with a **hybrid limit-order strategy** built around two complementary edges:

1. **Passive ladder** — resting GTC bids one and two ticks above the current best bid. Earns the bid-ask spread when the market crosses through us. This becomes the primary revenue source.
2. **Aggressive snipe** — a slippage-protected marketable limit (FAK) on the same large-move trigger the v1 strategy used. Replaces the market order with a price-ceilinged limit that silently aborts when slippage exceeds tolerance.

Capital envelope is unchanged from the prior fair-value scalper: **$50 capital, $50–100/day target**. The hybrid pair is expected to deliver more total fills (passive leg) with the same upside on outlier moves (snipe leg).

---

## 1. Trading rules

Let `T` = seconds remaining in the current 5-minute window. `Δ` = `BTC − target_price` for UP, `target_price − BTC` for DOWN. All rules below are written for UP; mirror for DOWN.

### 1.1 Enable / disable gates (both legs)

| Condition | Action |
|---|---|
| `\|Δ\| < $10` | No-trade zone. Cancel any resting quotes. No new entries. |
| `T < 30s` | No new entries. Existing positions enter aggressive exit mode. |
| `T < 10s` | Hard flatten. Cancel everything, send marketable FAK at `best_bid − $0.01`. |
| `share_ask > $0.90` | No new entries on that side. |
| Daily realized PnL ≤ `−$10` (20% of capital) | Kill switch — disable both sides until next UTC day. |
| 3 consecutive losses | Pause both legs for 60s; reset on any win. |
| `target_price == 0` | No trading until price-to-beat is polled. |
| No BTC tick in last 3s | No new entries (stale feed). |
| `poly_connected == False` or `clob_authenticated == False` | No new entries. |

### 1.2 Passive leg (primary revenue source)

**Quoting trigger (UP):**
- `Δ ≥ +$20` AND `T ∈ [30s, 270s]` AND no UP position currently held → quote UP.
- Otherwise cancel any open UP bids and stay flat.

**Quote prices:**
- L1 (front of book): `best_bid + $0.01`, size 5 shares.
- L2 (one tick deeper): `best_bid`, size 5 shares.
- Skip the ladder if `spread < $0.02` (no room to be a maker) or if `share_ask > $0.90`.

**Reprice triggers (cancel-and-repost both rungs):**
- BTC moves by ≥ $5 from the price at quote time.
- Best bid moves by ≥ $0.01.
- Heartbeat: re-evaluate every 2s even if nothing changed.

**Order type:** GTC (Good Til Cancelled).

### 1.3 Snipe leg (latency-arb safety net)

**Trigger (UP):**
- (`Δ ≥ +$50` continuously for ≥ 10s) **OR** (`BTC > 10-tick-average + $5` AND `10-tick-average > target + $10`)
- AND no UP position currently held
- AND `share_ask ≤ $0.90`
- AND `T ≥ 30s`

**Order:** FAK limit at `best_ask + $0.01`, size 5 shares.

The `+$0.01` buffer absorbs one tick of slippage during the 300–700 ms transit. If `best_ask` has run past `our_limit` by the time the order arrives, FAK cancels with zero fill — no harm done. No cooldown on a no-fill snipe; the next tick can re-attempt if the trigger still holds.

### 1.4 Exit logic (per filled position, both legs)

On entry fill at `fill_price`:

1. **Immediately post resting take-profit:** GTC SELL at `fill_price + $0.07`, full position size.
2. **Monitor for stop conditions** (any trigger):
   - `Δ` reverses against position by ≥ $20 (e.g. bought UP at Δ=+$25, BTC drops to Δ=+$5).
   - `T < 30s`.
   - `share_bid` drops by ≥ $0.05 from fill price.
3. **On stop trigger:**
   - Cancel the resting take-profit.
   - Send marketable FAK SELL at `best_bid − $0.01`.
   - If that FAK returns no fill within 500ms, retry once at `best_bid − $0.02`.
   - If that also fails, accept the position and ride to expiry. Log a `stop_failed` event.

The fallback "ride to expiry" exists because chasing the book down realizes losses faster than expiry resolution. At $1–2 per trade three failed chases erase the trade's edge.

---

## 2. Per-side state machine

Each side (UP and DOWN) runs an independent state machine. They share only the risk-envelope object.

### 2.1 States

```
IDLE ──┬──→ QUOTING ──┬──→ HAS_POSITION ──┬──→ COOLDOWN ──→ IDLE
       │              │                   │
       └──→ SNIPING ──┘                   └──→ STOPPING ──→ COOLDOWN ──→ IDLE
```

### 2.2 Transitions

| From | To | Trigger | Side effects |
|---|---|---|---|
| IDLE | QUOTING | Passive trigger fires | Submit two GTC bids (L1, L2) |
| IDLE | SNIPING | Snipe trigger fires | Submit one FAK at `ask + $0.01` |
| QUOTING | IDLE | Trigger lapsed OR reprice required OR position-full | Cancel both rungs |
| QUOTING | HAS_POSITION | Fill on L1 or L2 | Cancel the other rung; submit GTC TP at `fill + $0.07` |
| SNIPING | HAS_POSITION | FAK acks with fills | Submit GTC TP at `fill + $0.07` |
| SNIPING | IDLE | FAK acks with no fill | No cooldown — re-eligible next tick |
| HAS_POSITION | COOLDOWN | TP fill | Clean win; start 3s cooldown |
| HAS_POSITION | STOPPING | Any stop condition | Cancel TP; begin exit chain |
| STOPPING | COOLDOWN | Exit chain done (filled or ride accepted) | Start 3s cooldown |
| COOLDOWN | IDLE | 3s elapsed | — |

### 2.3 In-flight order tracking

Order submission is async (HTTP POST takes 100–300ms). A BTC tick can arrive mid-submission that would have triggered a different decision. The state machine maintains `pending_orders: dict[client_id, OrderIntent]`:

- A pending entry can be *intent-cancelled* before its ack arrives — once acked, we send a cancel-by-id.
- We never submit a new entry while an entry is pending. `SNIPING` and the brief moment between `IDLE → QUOTING` are blocking states.

### 2.4 Authoritative fill source

A new engine worker `_worker_poly_user_ws` subscribes to Polymarket's `user` channel. It pushes `order` events (place/cancel/match) and `trade` events (our fills) with sub-second latency. The state machine consumes those events as the source of truth for fill state.

The existing 2s/10s `_worker_positions_loop` remains as reconciliation, but no longer drives state transitions.

---

## 3. Risk envelope

All limits are enforced in code, not just documented.

### 3.1 Hard limits

| Limit | Value | Enforcement |
|---|---|---|
| Max position size per side | 5 shares (snipe) or 10 shares (passive, both rungs filled) | `should_enter()` returns False if pending+filled would exceed |
| Max concurrent positions | 1 per side, 2 total (UP+DOWN can both be live) | State machine: only IDLE allows entries |
| Max notional at risk | $10 across both sides | Pre-trade check on `position × price + pending × pending_price` |
| Max capital deployed in resting bids | $8 (unfilled GTCs) | Sum of `pending_bid_size × pending_bid_price` |
| Per-trade loss limit | $0.05/share bid drop → exit (≈ −$0.50 worst case at 10 shares from both passive rungs filling) | Stop trigger in HAS_POSITION |
| Daily realized PnL kill | −$10.00 (20% of capital) | Sticky until next UTC day |
| Consecutive-loss circuit breaker | 3 losses → 60s pause both sides | Counter resets on any win |
| Per-window trade count cap | 10 entries per 5-min window | Counter resets on market rotation |

### 3.2 Stop-chain fallback

When STOPPING fails to fill:

1. FAK at `best_bid − $0.01`.
2. If no fill in 500ms: FAK at `best_bid − $0.02`.
3. If still no fill: accept position, ride to expiry. Log `stop_failed`.

No further chasing.

### 3.3 Kill switch

`STRAT_KILL=1` env var OR `POST /api/strategy/kill` immediately:
1. Cancels every open order.
2. Forces every state machine to STOPPING (or directly to IDLE if no position).
3. Disables new entries until `POST /api/strategy/resume` or `STRAT_KILL=0` + restart.

### 3.4 Paper mode

`STRAT_PAPER_MODE=1` short-circuits all order submission, synthesizing fills against the live book. Validates the state machine without spending money.

---

## 4. Architecture

### 4.1 New files

```
strategy_signals.py    Pure functions, no state, no I/O
strategy_state.py      SideState dataclass + State enum
strategy_risk.py       RiskEnvelope, DailyPnL, CircuitBreaker, KillSwitch
strategy_orders.py     Order submission + paper-mode stub
strategy.py            Orchestrator (wires the above to BotEngine)
```

### 4.2 Modified files

- `engine.py` — add `_worker_strategy` worker (owns one `Strategy` instance) and `_worker_poly_user_ws` worker (authoritative fill source).
- `config.py` — add `STRAT_*` env vars; re-export `OrderArgs` / `OrderType` from `py_clob_client_v2`.
- `server.py` — add `POST /api/strategy/kill` and `POST /api/strategy/resume`.
- `web/src/types.ts`, `web/src/store.ts` — add `strategy_status` wire event.
- `web/src/components/` — add `StrategyPanel` component, render in `App.tsx`.

### 4.3 Module interfaces

**`strategy_signals.py`** (pure functions):

```python
def should_quote_passive(side: Side, delta: float, t_remaining: float,
                         ask: float, spread: float, has_position: bool) -> bool
def should_snipe(side: Side, delta: float, btc_avg10: float, target: float,
                 btc_price: float, ask: float, t_remaining: float,
                 streak_above_50: float, has_position: bool) -> bool
def should_stop(side: Side, fill_delta: float, current_delta: float,
                fill_bid: float, current_bid: float, t_remaining: float) -> bool
def compute_ladder_prices(best_bid: float, best_ask: float) -> tuple[float, float] | None
def compute_snipe_limit(best_ask: float, buffer_cents: int = 1) -> float
def compute_tp_price(fill_price: float, profit_cents: int = 7) -> float
def compute_stop_chain(best_bid: float) -> list[float]   # [bid-0.01, bid-0.02]
```

**`strategy_state.py`**:

```python
class State(Enum):
    IDLE, QUOTING, SNIPING, HAS_POSITION, STOPPING, COOLDOWN

@dataclass
class SideState:
    side: Side                          # UP or DOWN
    state: State = State.IDLE
    cooldown_until: float = 0.0
    pending_orders: dict[str, OrderIntent] = field(default_factory=dict)
    resting_orders: dict[str, RestingOrder] = field(default_factory=dict)
    position_size: float = 0.0
    fill_price: float = 0.0
    fill_delta: float = 0.0
    fill_ts: float = 0.0
    last_quote_btc: float = 0.0          # for reprice trigger
    last_quote_bid: float = 0.0
    snipe_streak_start: float = 0.0
```

**`strategy_risk.py`**:

```python
class DailyPnL:        # tracks realized PnL per UTC day, sticky kill on breach
class CircuitBreaker:  # 3-consec-loss → 60s pause
class KillSwitch:      # env var + manual API toggle
class RiskEnvelope:    # composes the above; exposes can_enter(side, size, price) -> bool
                       # and per-window trade counter
```

**`strategy_orders.py`**:

```python
async def submit_fak(client, token_id, side, price, size, paper=False) -> FillResult
async def submit_gtc(client, token_id, side, price, size, paper=False) -> str  # client_id
async def cancel_order(client, order_id, paper=False) -> bool
async def cancel_all(client, token_id, paper=False) -> int
```

All wrap `py_clob_client_v2.create_and_post_order(OrderArgs(...))` via `asyncio.to_thread`.

**`strategy.py`** (orchestrator):

```python
class Strategy:
    def __init__(self, engine: BotEngine, paper: bool): ...
    async def on_btc_tick(self, price: float) -> None: ...
    async def on_user_fill(self, fill: Fill) -> None: ...
    async def on_market_rotation(self) -> None: ...
    async def _tick_side(self, ss: SideState, btc: float) -> None: ...
```

Subscribes to engine events (`btc_tick`, `orderbook`, `user_fill`, `market`) and dispatches into state machines.

### 4.4 Wire surface additions

New event:

```typescript
{
  type: "strategy_status",
  data: {
    enabled: bool,
    paper: bool,
    kill: bool,
    up:   { state: State, position_size: number, fill_price: number, fill_ts: number },
    down: { state: State, position_size: number, fill_price: number, fill_ts: number },
    daily_pnl: number,
    daily_pnl_kill_at: number,
    consec_losses: number,
    trades_this_window: number,
  }
}
```

Broadcast on every state transition and on kill-switch toggles.

---

## 5. Env vars and calibration

### 5.1 Env vars (`STRAT_*` prefix, all overridable in `.env`)

| Var | Default | Purpose |
|---|---|---|
| `STRAT_ENABLED` | `0` | Master on/off. `0` = strategy code loaded but inert. |
| `STRAT_PAPER_MODE` | `1` | `1` = simulate fills against live book. Start here. |
| `STRAT_KILL` | `0` | Emergency disable. Mirrors API endpoint. |
| `STRAT_DAILY_KILL_USD` | `10.0` | Daily realized PnL kill threshold (negative). |
| `STRAT_CONSEC_LOSS_LIMIT` | `3` | Consecutive losses → pause. |
| `STRAT_LOSS_PAUSE_SEC` | `60` | Pause duration after circuit breaker trip. |
| `STRAT_COOLDOWN_SEC` | `3` | Post-exit cooldown per side. |
| `STRAT_MAX_TRADES_PER_WINDOW` | `10` | Per 5-min window entry cap. |
| `STRAT_MAX_NOTIONAL_USD` | `10.0` | Max combined position notional. |
| `STRAT_NO_TRADE_DELTA_USD` | `10.0` | `\|Δ\| < this` = no trade. |
| `STRAT_MAX_SHARE_PRICE` | `0.90` | Skip entries above this ask. |
| `STRAT_MIN_T_REMAINING_SEC` | `30` | No new entries past this point. |
| `STRAT_HARD_FLATTEN_SEC` | `10` | Force flatten everything below this. |
| `STRAT_PASSIVE_DELTA_USD` | `20.0` | Δ threshold to enable passive quoting. |
| `STRAT_PASSIVE_SIZE` | `5` | Shares per ladder rung. |
| `STRAT_PASSIVE_MIN_SPREAD` | `0.02` | Skip ladder if spread tighter. |
| `STRAT_PASSIVE_REPRICE_BTC` | `5.0` | BTC moves this much → reprice. |
| `STRAT_PASSIVE_HEARTBEAT_SEC` | `2` | Re-eval every N seconds. |
| `STRAT_SNIPE_DELTA_USD` | `50.0` | `Δ ≥ this` trigger. |
| `STRAT_SNIPE_STREAK_SEC` | `10` | Must persist this long. |
| `STRAT_SNIPE_AVG_DEV_USD` | `5.0` | Price vs 10-tick avg trigger. |
| `STRAT_SNIPE_AVG_DELTA_USD` | `10.0` | Avg vs target trigger. |
| `STRAT_SNIPE_BUFFER_CENTS` | `1` | FAK price = ask + this. |
| `STRAT_SNIPE_SIZE` | `5` | FAK size. |
| `STRAT_TP_CENTS` | `7` | Take-profit = fill + this. |
| `STRAT_STOP_BID_DROP_CENTS` | `5` | Stop if bid drops by this. |
| `STRAT_STOP_DELTA_REVERSE_USD` | `20.0` | Stop if Δ reverses by this. |

### 5.2 Calibration plan

**Day 0 — Smoke test (paper, hour 1).** `STRAT_ENABLED=1`, `STRAT_PAPER_MODE=1`. Verify all state transitions fire correctly, no exceptions, no stuck states. Watch `StrategyPanel`. Iterate on code until clean.

**Day 1 — Paper run (≥8 hours, ≥50 simulated trades).** If paper PnL is negative across 50 trades on defaults, **do not go live**. Re-examine signals first.

**Day 2 — Live, minimum size.** `STRAT_PAPER_MODE=0`, `STRAT_PASSIVE_SIZE=2`, `STRAT_SNIPE_SIZE=2`, `STRAT_MAX_NOTIONAL_USD=4`. Validate that real fills match paper-mode estimates within 10%. Measure realized slippage, FAK reject rate, GTC fill latency.

**Day 3+ — One knob per day, ≥30 trades observed.** Priority order:
1. `STRAT_PASSIVE_DELTA_USD` ($20 → try $15 / $25).
2. `STRAT_TP_CENTS` (7 → try 5 / 9).
3. `STRAT_SNIPE_BUFFER_CENTS` (1 → try 2 if reject rate > 50%).
4. `STRAT_PASSIVE_SIZE` (5 → 10) once daily PnL is consistently positive.

**Pre-scale gate.** Don't increase total capital from $50 until:
- 5 consecutive sessions with positive realized PnL, AND
- daily kill has not tripped in those 5 sessions, AND
- avg per-trade slippage (realized − paper) is < $0.01.

### 5.3 Not env-configurable (intentional)

- State machine transitions (structural, not tunable).
- Stop-chain fallback prices (`bid − $0.01`, then `bid − $0.02`). Changes via code review only.
- User-feed WS subscription details (engine concern).

---

## 6. Testing strategy

Three layers; all required before live trading.

### 6.1 Layer 1 — Unit tests (pure functions)

`tests/test_strategy_signals.py`, `tests/test_strategy_risk.py`. No async, no network. Whole layer < 1s.

Table-driven boundary tests for every `should_*` function: just-below threshold, exactly at, just-above. At least one test per gate that can disable an entry. State tests for `DailyPnL` (sticky kill), `CircuitBreaker` (reset-on-win), `RiskEnvelope` (per-window counter rollover).

### 6.2 Layer 2 — State-machine integration tests (mocked I/O)

`tests/test_strategy_orchestrator.py`. `pytest-asyncio`. Orchestrator runs against a fake `BotEngine` and a fake `strategy_orders` module that records calls and replays canned fills. Whole layer < 3s.

Test cases (12 total):

1. `test_idle_to_quoting_on_passive_trigger`
2. `test_quoting_to_has_position_on_fill` (other rung cancelled, TP submitted)
3. `test_quoting_reprices_on_btc_move`
4. `test_quoting_cancels_on_delta_drop` (back to IDLE)
5. `test_snipe_trigger_streak_under_10s_no_fire`
6. `test_snipe_fak_unfilled_returns_to_idle` (no cooldown)
7. `test_has_position_tp_fill_to_cooldown`
8. `test_has_position_stop_chain` (FAK1 no-fill → FAK2 no-fill → ride)
9. `test_hard_flatten_below_10s`
10. `test_market_rotation_resets_everything`
11. `test_daily_pnl_kill_blocks_entries`
12. `test_kill_switch_force_stops_all`

### 6.3 Layer 3 — Paper-mode end-to-end

First 8-hour paper run is **manual** with eyes on `StrategyPanel`. Then automate:

```bash
pytest tests/test_strategy_e2e.py --slow
```

Replays a recorded fixture (5 minutes of BTC ticks, Polymarket book changes, our user-feed events) against the real engine + strategy. Asserts:
- No exceptions across the session.
- Final PnL matches recorded PnL within ±$0.50.
- End-of-session invariants: no resting orders, no positions, no stuck states.

Gated behind `--slow` so default `pytest` stays fast.

### 6.4 Frontend tests (Vitest)

- `web/src/components/StrategyPanel.test.tsx` — render snapshot, assert state badge, PnL row, kill button enable/disable.
- `web/src/store.test.ts` — extend existing test to assert `strategy_status` events update the store.

### 6.5 Not tested (intentional)

- `py_clob_client_v2` SDK itself.
- Network failure modes of order submission (covered by engine retry/log).
- Exact PnL numbers in unit tests (too brittle); PnL only in Layer 3.

---

## Open items

None at this stage — every numeric threshold, every state transition, every env var, and every test case has been settled during brainstorming. Implementation can begin against this spec.

## References

- Prior spec (market-order, now superseded): `BTC-5m-strategy.md`
- Strip-strategy completion spec (the change that left the codebase monitor-only): `docs/superpowers/specs/2026-05-20-strip-strategy-v3-monitor-only-design.md`
- Polymarket CLOB order types: GTC, FAK (fill-and-kill / IOC), FOK, GTD — wrapped by `py_clob_client_v2.OrderArgs(order_type=...)`.
