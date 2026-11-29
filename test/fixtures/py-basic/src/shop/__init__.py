"""Public surface of the `shop` package.

`calculate_total` is re-exported here, so a consumer that imports it from `shop`
gets an `inferred` edge, not a `resolved` one.
"""

from .cart import calculate_total

__all__ = ["calculate_total"]
