"""A read-only property that only returns the attribute it holds."""

from shop.router import UrlDispatcher


class Owner:
    """`table` is a property over `self._table`, so `self.table.add_get(...)` is provable."""

    def __init__(self) -> None:
        self._table = UrlDispatcher()

    @property
    def table(self) -> UrlDispatcher:
        return self._table

    def register(self) -> int:
        self.table.add_get("/typed")
        return 1
