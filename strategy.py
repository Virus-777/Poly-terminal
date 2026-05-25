"""Pure-function strategy module.

No I/O. No state mutation. No logging. Engine imports `compute_actions`
and dispatches the returned actions through its paper-fill simulator.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Union

Trigger = Literal["strat_a", "strat_b"]
ExitReason = Literal["take_profit", "flush_loser", "resolution"]


@dataclass(frozen=True)
class BuyUp:
    trigger: Trigger


@dataclass(frozen=True)
class BuyDown:
    trigger: Trigger


@dataclass(frozen=True)
class SellUp:
    reason: ExitReason


@dataclass(frozen=True)
class SellDown:
    reason: ExitReason


Action = Union[BuyUp, BuyDown, SellUp, SellDown]


@dataclass(frozen=True)
class StratCfg:
    avg_gap:           float = 5.0
    target_gap_a:      float = 10.0
    target_gap_b:      float = 50.0
    b_sustain_seconds: float = 10.0
    take_profit:       float = 0.08
    max_entry_price:   float = 0.90
    min_time_to_close: float = 30.0
    dead_zone:         float = 10.0
    flush_window_s:    float = 10.0


def compute_actions(state, cfg: StratCfg, now: float) -> list[Action]:
    """Evaluate strategy rules against current state. Pure function.

    Args:
        state: EngineState — read only. Never mutated.
        cfg:   StratCfg — frozen tuning constants.
        now:   current epoch seconds. Injected for testability.

    Returns:
        Zero or more actions in the order they were evaluated.
        Engine dispatches each through _apply_paper_action.
    """
    if state.market is None:
        return []

    actions: list[Action] = []
    t_remaining = state.market.end_ts - now
    btc = state.btc_price
    target = state.target_price
    in_dead_zone = abs(btc - target) < cfg.dead_zone

    # Running per-side mutex: once any entry is queued for a side in this
    # tick (or a position is already held), no further entry for that side
    # may fire. Implements the spec's "dispatch first evaluated, skip the
    # second" precedence for Strategy A vs B on the same side.
    up_pending = state.paper_up is not None
    down_pending = state.paper_down is not None

    # Shared entry-side gates (apply to both A and B entries).
    common_gates = (
        (not in_dead_zone)
        and (t_remaining > cfg.min_time_to_close)
        and (target > 0.0)
    )

    # ── Strategy A (UP) ────────────────────────────────────────────────────
    if (not up_pending
            and common_gates
            and len(state.last_10_prices) == 10
            and state.up_asks):
        avg = sum(state.last_10_prices) / len(state.last_10_prices)
        best_ask = min(state.up_asks.keys())
        if (btc > avg + cfg.avg_gap
                and avg > target + cfg.target_gap_a
                and best_ask <= cfg.max_entry_price):
            actions.append(BuyUp(trigger="strat_a"))
            up_pending = True

    # ── Strategy A (DOWN) ──────────────────────────────────────────────────
    if (not down_pending
            and common_gates
            and len(state.last_10_prices) == 10
            and state.down_asks):
        avg = sum(state.last_10_prices) / len(state.last_10_prices)
        best_ask = min(state.down_asks.keys())
        if (btc < avg - cfg.avg_gap
                and avg < target - cfg.target_gap_a
                and best_ask <= cfg.max_entry_price):
            actions.append(BuyDown(trigger="strat_a"))
            down_pending = True

    # ── Strategy B (UP) — sustained breakout ────────────────────────────────
    if (not up_pending
            and common_gates
            and state.up_asks
            and state.btc_above_band_since > 0
            and now - state.btc_above_band_since >= cfg.b_sustain_seconds):
        best_ask = min(state.up_asks.keys())
        if best_ask <= cfg.max_entry_price:
            actions.append(BuyUp(trigger="strat_b"))
            up_pending = True

    # ── Strategy B (DOWN) — sustained breakout ──────────────────────────────
    if (not down_pending
            and common_gates
            and state.down_asks
            and state.btc_below_band_since > 0
            and now - state.btc_below_band_since >= cfg.b_sustain_seconds):
        best_ask = min(state.down_asks.keys())
        if best_ask <= cfg.max_entry_price:
            actions.append(BuyDown(trigger="strat_b"))
            down_pending = True

    # ── Exit: take profit (UP) ──────────────────────────────────────────────
    if state.paper_up is not None and state.up_bids:
        best_bid = max(state.up_bids.keys())
        if best_bid >= state.paper_up.entry_price + cfg.take_profit:
            actions.append(SellUp(reason="take_profit"))

    # ── Exit: take profit (DOWN) ────────────────────────────────────────────
    if state.paper_down is not None and state.down_bids:
        best_bid = max(state.down_bids.keys())
        if best_bid >= state.paper_down.entry_price + cfg.take_profit:
            actions.append(SellDown(reason="take_profit"))

    # ── Exit: window-end flush losers (UP) ──────────────────────────────────
    if (state.paper_up is not None
            and state.up_bids
            and t_remaining <= cfg.flush_window_s):
        best_bid = max(state.up_bids.keys())
        if best_bid < state.paper_up.entry_price:
            actions.append(SellUp(reason="flush_loser"))

    # ── Exit: window-end flush losers (DOWN) ────────────────────────────────
    if (state.paper_down is not None
            and state.down_bids
            and t_remaining <= cfg.flush_window_s):
        best_bid = max(state.down_bids.keys())
        if best_bid < state.paper_down.entry_price:
            actions.append(SellDown(reason="flush_loser"))

    return actions
