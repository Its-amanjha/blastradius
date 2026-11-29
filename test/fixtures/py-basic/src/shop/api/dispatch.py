"""Relative import (`from ..pricing import rate`) — expected `resolved`."""

from ..pricing import rate


def price_for(items):
    return rate("USD") * len(items)
