"""Django-style view. `django` is not installed; only `shop/urls.py` imports it."""

from .cart import calculate_total


def checkout_view(request):
    """Registered by `path("checkout/", checkout_view)` in shop/urls.py."""
    total = calculate_total(request["items"])
    return {"total": total}
