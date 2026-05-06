# Strip strategy — keep only monitor + manual trade rails

**Date:** 2026-05-07
**Status:** approved (brainstorming → writing-plans next)
**Scope:** one PR / one branch. Remove all strategy decision logic from the backend; preserve the monitor pipeline, manual-trade REST + paper-mode plumbing, and the WS/REST contract that the existing frontend depends on. A new strategy will be added later in a separate change.

## Problem

Strategy v2 (fair-value latency scalper) is being retired. The user will replace it with a different strategy in a follow-up change. Until then, the codebase should contain only:

- The monitoring pipeline (Pyth, market loop, Polymarket WS orderbook, Chainlink, positions/orders/balance refresh, preflight).
- The manual-trade rails (`_place_buy`, `_place_sell`, `_submit_order`, paper-mode book-walking simulator) and their REST endpoints.
- A stable WS snapshot shape and REST surface so the existing frontend continues to load and render without modification.

The frontend (under `web/`) is **not** modified. Strategy-telemetry widgets driven by now-dead `auto.*` fields will render as inert zeros / `undefined`; that's accepted.

## Files deleted

### Backend code modules (6)
- `strategy.py`
- `strategy_pricing.py`
- `strategy_signals.py`
- `strategy_sizing.py`
- `strategy_spike.py`
- `strategy_risk.py`

### Tests (8)
- `tests/test_strategy_pricing.py`
- `tests/test_strategy_risk.py`
- `tests/test_strategy_signals.py`
- `tests/test_strategy_sizing.py`
- `tests/test_strategy_spike.py`
- `tests/test_post_sl_cooldown.py`
- `tests/test_intra_spread.py`
- (no full deletions in tests/test_engine_helpers.py — see "Tests / Edited" below)

### Specs/plans (9)
- `strategy.md` (root)
- `Strategy-current.md` (root, untracked)
- `docs/superpowers/plans/2026-05-03-fair-value-latency-scalper.md`
- `docs/superpowers/specs/2026-05-05-dynamic-sizing-and-paper-fixes-design.md`
- `docs/superpowers/plans/2026-05-05-dynamic-sizing-and-paper-fixes.md`
- `docs/superpowers/specs/2026-05-05-spike-entry-design.md`
- `docs/superpowers/plans/2026-05-05-spike-entry.md`
- `docs/superpowers/specs/2026-05-06-tier1-fixes-design.md`
- `docs/superpowers/plans/2026-05-06-tier1-fixes.md`

The two `2026-05-02` docs (backend-extraction, web-ui) are unrelated to strategy and survive.

## `engine.py` changes

### Inheritance
```py
# before
class BotEngine(StrategyMixin): ...
# after
class BotEngine: ...
```
Drop `from strategy import StrategyMixin` and the `from strategy_risk import DailyPnL, CircuitBreaker` block in `__init__`.

### Methods relocated from `strategy.py` into `engine.py`
The frontend depends on the side effects and event emissions of these methods, so they survive — just hosted on `BotEngine` directly:

- `_place_buy`, `_place_sell` — manual trade entry/exit. Continue to set `auto.busy`, populate/clear `auto.holding_up/down`, increment/reset `auto.buy_count`, and emit `trade` + `auto_state` events.
- `_submit_order` — synchronous order submission (called via `asyncio.to_thread`). Paper-mode branch preserved verbatim.
- `_simulate_paper_fill` — book-walking fill simulator used by `_submit_order`'s paper branch.
- `_emit_trade` — broadcasts `trade` events.
- `_cap_sell_shares`, `_conditional_balance_shares`, `_parse_raw_balance_from_clob_error` — sell-path helpers.
- `toggle_auto`, `set_auto_config`, `_auto_stop`, `_broadcast_auto_state` — flag-flippers + broadcast helpers used by `/api/auto/toggle`, `/api/auto/config`, and the insufficient-balance error path inside `_submit_order`. They flip `auto.enabled` / set `auto.size` / `auto.order_type` and broadcast `auto_state`. **No strategy decision logic.**

The `_paper_rng` static class attribute (test injection point for paper-reject probability) moves with `_submit_order`.

### Methods deleted entirely
All strategy-decision helpers and the per-tick orchestrator:
- `_preflight_ok`
- `_top_ask_with_depth`
- `_top_bid`
- `_intra_side_spread_ok`
- `_post_sl_cooldown_ok`
- `_iter_holdings_with_bids`
- `_book_sane`
- `_check_main_signal`
- `_on_price_tick`

### Workers
- `_worker_auto_tick` deleted. Drop its `_tasks.append(...)` line in `start()`.
- All other workers (`_worker_pyth`, `_worker_market_loop`, `_worker_poly_price_to_beat`, `_worker_chainlink_live`, `_worker_poly_ws`, `_worker_clob_init`, `_worker_positions_loop`, `_worker_preflight`) untouched.

### `_on_pyth_tick`
- Drop the 2-second momentum (`_p2s` lookup, `change_2s` calculation).
- Drop the `self._on_price_tick(price, change_2s)` call at the end of the function.
- Keep state updates, `btc_tick` broadcast, and 310-second `spot_history` retention.

### `_on_market_rotation`
- Strip the synthetic-settlement loop entirely (the `for holding in holdings: settle_value_per_share = …; pnl_usd = …; self._daily_pnl.add(...)` block).
- Keep order-book clearing, `target_price = 0.0`, `target_ts = market.end_ts - 300`.
- **Keep** the `auto.holding_up = None` / `auto.holding_down = None` / `auto.buy_count = 0` resets so the frontend's manual-position view resets each window. Drop the `realized_pnl_today` / `daily_killed` writes (those fields are removed from `AutoState` — see below).
- Keep the trailing `auto_state` broadcast.

### Instance attrs removed
- `self._daily_pnl`
- `self._breaker`

### `AutoState` field changes (unused-items sweep)
The `WireAutoState` interface in `web/src/types.ts` is **not** updated — frontend stays untouched per user directive. Strategy-telemetry fields below get removed from the backend dataclass; the snapshot will simply omit them and the frontend will read `undefined`. This is accepted; affected widgets (`StrategyTelemetry.tsx`) render blank/NaN until the new strategy lands.

Removed from `AutoState`:
- `signal_pending` (only set by strategy interlock — deleted with `_on_price_tick`)
- `realized_pnl_today` (only updated by `_daily_pnl` — deleted)
- `daily_killed` (only updated by `_daily_pnl` — deleted)
- `sigma_per_sec` (only updated by `_check_main_signal` — deleted)
- `last_fair_up` (only updated by `_check_main_signal` — deleted)
- `last_fair_dn` (only updated by `_check_main_signal` — deleted)
- `last_sl_ts` (only updated by `_place_sell` SL branch — deleted; never carried on the wire anyway)

Kept (driven by manual trade flow): `enabled`, `size`, `order_type`, `busy`, `buy_count`, `holding_up`, `holding_down`.

`Holding` dataclass kept verbatim — `_place_buy` instantiates it on successful fills.

### `_KNOWN_SOURCES`
Keep the `"auto"` source name — flag-flipper logs and manual-trade logs both write under that source.

## `server.py` changes

- `/api/health`, `/api/state`, `/ws` — unchanged.
- `/api/manual/buy`, `/api/manual/sell` — unchanged. Continue calling `engine._place_buy` / `_place_sell` (now hosted on `BotEngine` directly). The `auto.busy`-as-409 lock check is preserved.
- `/api/auto/toggle` — unchanged signature. Calls `engine.toggle_auto()` (now a flag-only flipper). The body-driven `enabled` path is preserved.
- `/api/auto/config` — unchanged signature. Calls `engine.set_auto_config(...)` (now a flag-only flipper).
- `_require_clob` — unchanged (still reads `STRAT_PAPER_MODE`).

## `config.py` changes

Keep:
- `STRAT_PAPER_MODE`
- `STRAT_PAPER_REJECT_PROB`
- `STRAT_PAPER_BALANCE_INIT`
- `AUTO_SIZE_DEFAULT` (backs `AutoState.size` default)

Delete (and remove from `.env.example`):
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

If a deployed `.env` still carries these vars, no error — they're simply unused.

## Tests

### Kept as-is
- `tests/test_paper_fill.py` — paper fills survive in `_submit_order`.

### Edited
- `tests/test_engine_state.py` — drop the `assert a.signal_pending is False` line (field removed). Other assertions unchanged.
- `tests/test_engine_helpers.py` — keep the two `_cap_sell_shares` tests (manual sell path). Delete the rest: 6 `_preflight_ok` tests + 2 `_top_ask_with_depth` tests + 3 `_iter_holdings_with_bids` tests + 4 `_book_sane` tests + the `_make_engine_with_market` helper's `eng.state.auto.enabled = True` line is no longer load-bearing for the surviving tests but harmless. Drop the `from config import STRAT_AUTO_SIZE_BASE` reference inside the deleted `test_preflight_blocks_when_balance_below_size` test (deleted with the test).
- `tests/test_market_rotation.py` — keep `test_market_rotation_clears_state` (asserts books/target/holdings reset). Delete the other 10 tests (all assert synthetic-PnL settlement: `test_market_rotation_settles_held_up_winner`, `_tie_settles_up_as_winner`, `_settles_held_up_loser`, `_settles_held_down_winner`, `_settles_held_down_loser`, `_no_target_price_skips_settlement`, `_settles_both_sides_held`, `_settled_holding_calls_log_trade`, `_settled_loser_calls_log_trade`).
- `tests/test_server_rest.py` — manual buy/sell tests stay. Auto toggle/config tests get rewritten to assert flag-flipper semantics: a toggle flips `auto.enabled` and broadcasts `auto_state`; a config call sets `auto.size` / `auto.order_type` and broadcasts. No strategy effect to verify.

### Deleted
See "Files deleted" above.

## `CLAUDE.md` changes

Rewrite the "Big-picture architecture" section. The three-layer description (engine / strategy / server) collapses to two:

1. **`engine.py` — `BotEngine` (headless core).** Owns `EngineState`. Runs eight long-lived workers (Pyth, market loop, price-to-beat, Chainlink, Polymarket WS, CLOB init, positions loop, preflight). Manual-trade rails (`_place_buy` / `_place_sell` / `_submit_order` / paper-mode simulator) live here. The `auto.*` toggle/config endpoints flip flags but no strategy reads them — pending a new strategy.
2. **`server.py` — FastAPI lifespan wrapper.** Same endpoints as before, same WS contract.

Drop the entire strategy-priority bullet list ("Exits / Δ entry / Last-window / Idle / Momentum") and the `StrategyMixin` paragraph. Update the "Read-only mode" convention paragraph to also note that `/api/auto/*` endpoints are inert flag-flippers until a new strategy is wired.

The "Conventions worth knowing" subsection (Polymarket Gamma quirk, outcome token decimals, spot history retention, logging conventions, read-only mode) is otherwise preserved.

## Behavior changes for the operator

- The auto-on toggle on the frontend lights up but does nothing — no strategy reads `auto.enabled`.
- Manual buy/sell behave identically to today: same paper-mode handling, same CLOB submission, same `trade` events, same `auto.busy` lock against concurrent orders, same per-window `holding_up/down` display in the UI.
- Window rotation still clears books, target, and the per-window `holding_up/down`. It no longer credits a synthetic per-share P&L. `auto.realized_pnl_today` no longer exists in the snapshot; the frontend's "P&L today" widget renders blank.
- The 2-second momentum (`change_2s`) calculation is gone.
- `STRAT_*` env vars (other than `STRAT_PAPER_*`) silently ignored.

## Out of scope

- No frontend changes (`web/` untouched).
- No new strategy. The new strategy lands in a follow-up change and may attach itself anywhere — re-add an `_on_price_tick` hook from `_on_pyth_tick`, run as its own worker, etc. That decision is deferred to the new strategy's own brainstorming/spec.
- No changes to `api.py`, `models.py`, `tests/conftest.py`, or any of the `tests/test_paper_fill.py` / `tests/test_engine_state.py` content beyond what's listed above.
