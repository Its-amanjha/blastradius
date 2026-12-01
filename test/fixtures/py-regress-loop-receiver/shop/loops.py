"""Loops whose element class is written down."""

from shop.handlers import Handler, Item

HANDLERS = [Handler(), Handler()]


def walk(items: list[Item]) -> int:
    """`for item in items` where `items` is annotated."""
    total = 0
    for item in items:
        total += item.stop()
    return total


def over_literal() -> int:
    """`for handler in HANDLERS` is provable from the literal."""
    total = 0
    for handler in HANDLERS:
        total += handler.run()
    return total


def over_mapping(table: dict[str, Handler]) -> int:
    """`.items()` gives the value type; iterating a mapping gives its keys."""
    total = 0
    for key, handler in table.items():
        total += handler.run()
    for name in table:
        total += len(name)
    return total


def over_values(table: dict[str, Handler]) -> None:
    """`.values()` gives the value type too."""
    for handler in table.values():
        handler.run()


def over_enumerate(items: list[Item]) -> None:
    """`enumerate(items)` binds the index first, the element second."""
    for index, item in enumerate(items):
        item.stop()


def over_zip(first: list[Item], second: list[Handler]) -> None:
    """`zip(first, second)` gives each name its own iterable's element type."""
    for item, handler in zip(first, second):
        handler.run()


def over_unknown(rows) -> int:
    """Nothing types `rows`, so nothing resolves."""
    total = 0
    for row in rows:
        total += row.stop()
    return total
