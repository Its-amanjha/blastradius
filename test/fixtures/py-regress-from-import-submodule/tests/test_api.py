from shop import api


def test_total() -> None:
    assert api.total(21) == 42
