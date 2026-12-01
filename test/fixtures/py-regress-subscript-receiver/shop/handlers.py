"""The classes whose methods are reached through a subscript."""


class Handler:
    """One handler behind a string key."""

    def run(self) -> int:
        return 1


class Item:
    """One item behind a list index."""

    def stop(self) -> int:
        return 0
