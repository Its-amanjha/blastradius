"""An annotated attribute behind a subscript."""

from shop.handlers import Handler


class Registry:
    """`self.table` is annotated in `__init__`, so `self.table[key].run()` is provable."""

    def __init__(self) -> None:
        self.table: dict[str, Handler] = {}

    def dispatch(self, key: str) -> int:
        return self.table[key].run()
