import typing as t


class Box:
    @t.overload
    def get(self, key: str) -> str: ...
    @t.overload
    def get(self, key: int) -> int: ...
    def get(self, key: t.Any) -> t.Any:
        if key is None:
            return ""

        return key
