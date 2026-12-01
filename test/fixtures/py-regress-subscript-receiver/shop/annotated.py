"""Containers whose element class is written as an annotation."""

from shop.handlers import Handler, Item

TABLE: dict[str, Handler] = {}


def annotated(handlers: dict[str, Handler], items: list[Item], key: str) -> int:
    """`handlers[key].run()` and `items[0].stop()` are one element of a typed container."""
    first = handlers[key].run()
    second = items[0].stop()
    third = TABLE[key].run()
    return first + second + third
