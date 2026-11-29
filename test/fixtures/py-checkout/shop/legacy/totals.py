"""A same-named function that nobody imports: risk `low`, confidence `name-match`."""


def calculate_total(items, currency="USD"):
    """Legacy copy of the name; no import ties it to shop/cart.py."""
    return sum(item["price"] for item in items)
