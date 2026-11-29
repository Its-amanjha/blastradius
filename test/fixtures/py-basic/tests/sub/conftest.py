"""A second `discount_policy`: the override cannot be resolved statically."""

import pytest


@pytest.fixture
def discount_policy():
    return 0.25
