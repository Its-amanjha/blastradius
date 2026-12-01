import pytest
import subject


@pytest.fixture(autouse=True)
def hidden_charge():
    return getattr(subject, "charge")()
