import pytest
from shop.calc import total


@pytest.fixture
def calc():
    return total([1, 2])
