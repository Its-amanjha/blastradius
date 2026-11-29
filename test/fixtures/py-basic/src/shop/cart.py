"""Cart totals."""

from .pricing import rate
from .storage import BaseStore


def calculate_total(items, currency="USD"):
    """Sum the item prices and apply the currency rate."""
    subtotal = sum(item.price for item in items)
    return subtotal * rate(currency)


class Cart(BaseStore):
    """A cart that knows its items."""

    def __init__(self, items):
        self.items = items

    def other(self):
        return len(self.items)

    def total(self):
        return calculate_total(self.items)

    def persist(self):
        super().save()
        return self.other()
