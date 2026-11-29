"""Currency rates.

The only place a rate is read from.
"""

RATES = {"USD": 1.0, "EUR": 0.92, "GBP": 0.79}


def rate(currency: str) -> float:
    """Return the multiplier for `currency`."""
    return RATES.get(currency, 1.0)
