"""Shared pytest fixtures (pytest is not installed; only the names matter)."""

import pytest

from shop.cart import calculate_total


@pytest.fixture
def cart_service():
    """The fixture body calls the changed function (decided 2026-11-30: `inferred`)."""
    return calculate_total([])


@pytest.fixture
def discount_policy():
    """Overridden in tests/sub/conftest.py, so the override itself is `unknown`."""
    return 0.10
