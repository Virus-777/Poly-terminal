# Strip strategy v3 — monitor-only build

**Date:** 2026-05-20
**Status:** brainstorming → writing-plans next
**Scope:** one PR / one branch. Remove strategy v3 (hybrid maker) and all order-placement / order-cancel rails. Preserve every read-only monitor: Pyth feed, Polymarket market loop, CLOB order books, Chainlink oracle, USDC balance, positions, open-orders display, preflight, logs.

## Problem

Strategy v3 (the Avellaneda-Stoikov-lite hybrid maker shipped 2026-05-19) is being retired. There is no replacement queued; the user wants the codebase reduced to a pure monitor that streams every observable data source and renders it, with no ability to place or cancel orders. The CLOB SDK stays connected for read-only queries (balance, positions, open orders, preflight).

## Files deleted

### Backend modules (4)
- `strategy_fair.py`
- `strategy_maker.py`
- `strategy_endgame.py`
- `strategy_complement.py`

### Tests (15)
- `tests/test_check_strategy.py`
- `tests/test_strategy_fair.py`
- `tests/test_strategy_maker.py`
- `tests/test_strategy_endgame.py`
- `tests/test_strategy_complement.py`
- `tests/test_strategy_models.py`
- `tests/test_strategy_e2e_paper.py`
- `tests/test_place_buy_gtc.py`
- `tests/test_place_sell_pnl_log.py`
- `tests/test_paper_sim_gtc_resting.py`
- `tests/test_paper_fill.py`
- `tests/test_engine_cancel_order.py`
- `tests/test_auto_busy_race.py`
- `tests/test_reconcile_open_orders_v3.py`
- `tests/test_risk_envelope.py`

### Frontend modules (4)
- `web/src/components/AutoTradeForm.tsx`
- `web/src/components/StrategyTelemetry.tsx`
- `web/src/components/ManualTradePanel.tsx`
- `web/src/components/Toaster.tsx`
- `web/src/api.ts`

### Docs (1)
- `docs/superpowers/specs/2026-05-19-hybrid-maker-strategy-v3-design.md`

## Files modified

### `engine.py`
Remove from imports: every `STRAT_*` symbol, `AUTO_SIZE_DEFAULT`, `InventoryState`, `SigmaState`, `OpenOrderTrack`, `MarketOrderArgs`, `OrderArgs`, `OrderType`, `_BUY`, `_SELL`.

Delete dataclass `AutoState` entirely. Drop `auto: AutoState` field from `EngineState`.

Drop from `BotEngine.__init__`: `_paper_oid_seq`, `_http_post_active`, `_last_http_post_ms`, `_cond_balance`, `COND_BALANCE_TTL_SEC`.

Delete methods:
- `_emit_trade`, `_simulate_paper_fill`
- `toggle_auto`, `set_auto_config`, `_auto_stop`, `_broadcast_auto_state`
- `_place_buy`, `_place_sell`
- `_conditional_balance_shares`, `_cap_sell_shares`, `_parse_raw_balance_from_clob_error`, `_submit_order`
- `_check_strategy`, `_maybe_trip_daily_kill`, `_maybe_recompute_sigma`, `_first_adverse_quote`, `_record_adverse_cancel`, `_adverse_cancel_rate`
- `_fire_cancel`, `_fire_complement`, `_dispatch_endgame`, `_dispatch_maker_post`, `_cancel_order`
- `_refresh_cond_balance`, `_reconcile_open_orders_v3`

Modify:
- `_on_pyth_tick`: drop the `asyncio.ensure_future(self._check_strategy(...))` line and the `btc_price_track` deque maintenance (no consumer remains). Keep tick broadcast and `spot_history` trim.
- `_on_market_rotation`: drop the inventory-settle / consec-loss bookkeeping / `auto.window_entry_balance` / `_cond_balance.clear()` / `_broadcast_auto_state()` calls. Keep order-book clear, `target_price` reset, `target_ts` set, market-info pre-warm.
- `_worker_positions_loop`: drop the `_refresh_cond_balance` call (only consumer was the SELL path).
- `_refresh_orders`: drop the `_reconcile_open_orders_v3` call.
- `_clob_init_sync`: drop the `_timed_post` wrap (only consumer was `_submit_order` latency telemetry).
- `snapshot()`: drop `paper_mode` and `paper_balance_init` keys.

### `server.py`
Delete pydantic bodies `AutoToggleBody`, `AutoConfigBody`, `ManualBuyBody`, `ManualSellBody`. Delete helper `_require_clob`. Delete routes `/api/auto/toggle`, `/api/auto/config`, `/api/manual/buy`, `/api/manual/sell`. Keep `/api/health`, `/api/state`, `/ws`, static mount.

### `models.py`
Delete dataclasses `OpenOrderTrack`, `InventoryState`, `SigmaState`. Keep `BtcMarket`, `Position`, `OpenOrder`, `_window_ts`, `_btc_slug`, `_fmt_usd`, `_fmt_ts_utc`, `_depth_bar`, `_countdown`.

### `config.py`
Delete every `STRAT_*` env constant, `AUTO_SIZE_DEFAULT`, the entire "Paper-mode" block (`STRAT_PAPER_MODE`, `STRAT_PAPER_REJECT_PROB`, `STRAT_PAPER_BALANCE_INIT`). Trim the optional CLOB import block down to what read-only paths consume:
```python
from py_clob_client_v2 import (
    ClobClient,
    AssetType,
    BalanceAllowanceParams,
    OpenOrderParams,
)
```
Drop `MarketOrderArgs`, `OrderArgs`, `OrderType`, `_BUY`, `_SELL`.

### `web/src/App.tsx`
Remove imports + JSX slots for `AutoTradeForm`, `StrategyTelemetry`, `ManualTradePanel`, `Toaster`. Right column becomes `MarketPanel` only.

### `web/src/store.ts`
Delete types `AutoState`, `Holding`, `TradeEvent`, `Toast`. Delete helpers `holdingFromWire`, `autoFromWire`, `openPositionsCost`, `unrealizedPnl`, `pushToast`, `toastForTrade`. Drop state slices `auto`, `trades`, `toasts`, `paperMode`, `paperBalanceInit`, and the `dismissToast` action. Drop event handlers `auto_state`, `trade`. Strip the `signal` toast branch from the `log` handler. Drop the `shutdown` toast write.

### `web/src/types.ts`
Delete `WireHolding`, `WireAutoState`, `WireTradeEvent`. Drop fields `auto`, `paper_mode`, `paper_balance_init` from `WireEngineState`. Drop event variants `auto_state` and `trade` from the `WireEvent` union. Delete REST shapes `AutoToggleResp`, `AutoConfigReq`, `ManualBuyReq`, `ManualSellReq`, `ManualResp`.

### `web/src/store.test.ts`
Edit to remove assertions on `auto`, `trades`, `toasts`, `paperMode`, `paperBalanceInit`, `auto_state`, `trade`. Keep snapshot/tick/orderbook/positions/orders/log assertions.

### Backend tests retained (some edited)
- `tests/test_engine_log.py` — no change expected.
- `tests/test_engine_pubsub.py` — no change expected.
- `tests/test_engine_state.py` — drop any `auto` / `inventory` / `sigma_state` field assertions.
- `tests/test_market_rotation.py` — drop assertions on consec-loss / inventory reset; keep order-book and target-price reset assertions.
- `tests/test_orderbook_coalesce.py` — no change expected.
- `tests/test_pyth_read_timeout.py` — no change expected.
- `tests/test_server.py` — drop any `/api/auto/*` or `/api/manual/*` assertions.
- `tests/test_server_rest.py` — same.
- `tests/test_strip_markup_labels.py` — no change expected.
- `tests/test_engine_helpers.py` — drop assertions on removed helpers (`_simulate_paper_fill`, `_cap_sell_shares`, etc.).

### `CLAUDE.md`
Rewrite the "Big-picture architecture", "Strategy v3 (hybrid maker)" (delete entire section), and "Conventions worth knowing" sections to describe the monitor-only build. Notably:
- `_check_strategy`, `_place_buy`, `_place_sell`, `toggle_auto`, `set_auto_config`, manual REST endpoints, paper mode — all removed.
- `_worker_clob_init` still authenticates the SDK for **read-only** use (balance, positions, open orders, preflight). Without `PRIVATE_KEY` the engine still runs, just with empty balance/positions.
- The 8 worker list shrinks accordingly (still 8 workers in the monitor build — the only deletion is the strategy dispatch from `_on_pyth_tick`, no worker is removed; `_worker_pyth_pro` remains as the alternate Pyth path).

## What we explicitly keep

| Surface | Why |
|---|---|
| Pyth Hermes SSE + Pyth Pro WS workers | Live BTC spot |
| `_worker_market_loop` | 30-second market slug rotation |
| `_worker_poly_price_to_beat` | window `openPrice` (target) |
| `_worker_poly_ws` + `_apply_poly_ws_event` + `_ob_flusher` | Live order books |
| `_worker_chainlink_live` | BTC/USD oracle display |
| `_worker_positions_loop` | USDC balance, Data API positions, CLOB open orders |
| `_worker_preflight` | sanity-check auth, USDC allowance, ERC-1155 allowance |
| `_worker_clob_init` + `_clob_init_sync` | SDK auth (read-only consumer only) |
| `_refresh_orders`, `_refresh_balance` | feed the open-orders / balance broadcasts |
| Logging, pub/sub, snapshot, lifecycle | unchanged |
| Frontend `PriceBar`, `PriceChart`, `MarketPanel`, `OrderBook`, `PositionsTable`, `OrdersTable`, `LogPanel` | unchanged |

## Acceptance

1. `python server.py` starts, all eight workers come up, the snapshot serializes without errors.
2. The frontend builds (`cd web && npm run build`) and renders without referencing any deleted module.
3. `pytest` passes on the retained test set with zero strategy/order references.
4. `npm test` passes.
5. `grep -r STRAT_ . --exclude-dir={.worktrees,node_modules,.git,docs}` returns no Python results outside of historical specs.
6. No reference to `auto`, `inventory`, `paper_mode`, `_place_buy`, `_place_sell`, `_submit_order`, `_check_strategy`, `_cancel_order`, `manual/buy`, `manual/sell`, `auto/toggle`, `auto/config` remains in non-doc code.
