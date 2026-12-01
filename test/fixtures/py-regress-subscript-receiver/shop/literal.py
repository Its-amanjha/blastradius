"""Containers whose element class comes from a literal of calls."""

from shop.handlers import Handler, Item

HANDLERS = {"a": Handler(), "b": Handler()}
MIXED = {"a": Handler(), "b": Item()}


def literal(key: str) -> int:
    """`HANDLERS[key].run()` is provable; `MIXED[key]` names two classes, so it is not."""
    first = HANDLERS[key].run()
    second = MIXED[key].stop()
    return first + second


def unknown(handlers, key):
    """No annotation and no literal: the element class cannot be proven."""
    return handlers[key].run()
