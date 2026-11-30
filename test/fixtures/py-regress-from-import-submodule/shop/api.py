from shop import pricing


def total(items: int) -> int:
    return pricing.rate(items)
