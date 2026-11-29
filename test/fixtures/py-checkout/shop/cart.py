"""Cart totals: the symbol every M6 scenario changes."""


def calculate_total(items, currency="USD"):
    """Sum the prices; the scenario changes this signature, not just the body."""
    subtotal = sum(item["price"] for item in items)
    return subtotal if currency == "USD" else subtotal * 0.92
