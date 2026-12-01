"""The classes whose methods are reached through a loop variable."""


class Handler:
    """One handler, walked over in a loop."""

    def run(self) -> int:
        return 1


class Item:
    """One item, walked over in a loop."""

    def stop(self) -> int:
        return 0
