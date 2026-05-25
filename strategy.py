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
    return []
