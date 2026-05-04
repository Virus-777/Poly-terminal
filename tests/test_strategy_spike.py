"""Tests for strategy_spike.should_spike_enter."""
from __future__ import annotations

import pytest

from strategy_spike import should_spike_enter


def test_module_exports_should_spike_enter():
    """Module imports cleanly and exposes the function."""
    assert callable(should_spike_enter)
