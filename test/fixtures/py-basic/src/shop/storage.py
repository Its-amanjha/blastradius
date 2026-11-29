"""Storage base class, reached by `super().save()`."""


class BaseStore:
    """Minimal persistence interface."""

    def save(self) -> str:
        return "saved"
