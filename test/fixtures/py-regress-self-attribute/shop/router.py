"""A route table, and the objects that own one as an attribute."""


class UrlDispatcher:
    """The attribute's class: `add_get` is reached as `self.router.add_get(...)`."""

    def __init__(self) -> None:
        self.routes = 0

    def add_get(self, path: str) -> None:
        self.routes = self.routes + len(path)


class Base:
    """Binds the attribute in its own `__init__`, which a subclass inherits."""

    def __init__(self) -> None:
        self.router = UrlDispatcher()


class App(Base):
    """Calls through the attribute the base class bound."""

    def setup(self) -> int:
        self.router.add_get("/checkout")
        return 1


def make_router():
    return UrlDispatcher()


class Loose:
    """The attribute comes from a factory call, so its class is not provable."""

    def __init__(self) -> None:
        self.router = make_router()

    def setup(self) -> int:
        self.router.add_get("/ignored")
        return 0


class Branchy:
    """The attribute is bound in a branch, so neither binding can be proven."""

    def __init__(self, fast: bool) -> None:
        if fast:
            self.router = UrlDispatcher()
        else:
            self.router = UrlDispatcher()

    def setup(self) -> int:
        self.router.add_get("/branchy")
        return 0
