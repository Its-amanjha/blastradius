"""Response objects: the class a function-local receiver holds."""


class Resp:
    """A response whose cookie setter is called through a local variable."""

    def __init__(self, code: int) -> None:
        self.code = code

    def set_cookie(self, name: str, value: str) -> None:
        self.code = self.code if name else len(value)

    def send(self) -> int:
        return self.code
