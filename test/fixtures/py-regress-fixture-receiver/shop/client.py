"""The objects a pytest fixture hands to a test."""


class Client:
    """What the `client` fixture produces."""

    def get(self, path: str) -> int:
        return len(path)


class Session:
    """What the `session` fixture yields."""

    def post(self, path: str) -> int:
        return len(path)
