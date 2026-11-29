"""Fixture matched by argument name — the edge is `inferred`."""


def test_x(cart_service):
    assert cart_service == 0
