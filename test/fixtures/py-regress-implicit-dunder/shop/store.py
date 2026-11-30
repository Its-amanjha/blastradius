class Store:
    def __init__(self) -> None:
        self._data = {"a": 1}

    def __getitem__(self, key: str) -> int:
        return self._data[key]


def read_default(key: str) -> int:
    return _default[key]


_default = Store()
