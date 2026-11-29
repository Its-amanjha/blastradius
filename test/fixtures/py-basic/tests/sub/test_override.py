"""The fixture name exists at two levels, so the edge is `unknown`."""


def test_override(discount_policy):
    assert discount_policy > 0
