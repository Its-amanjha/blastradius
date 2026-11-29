"""The view the URL wiring reaches; also stdlib-only (shop.views imports nothing external)."""

import unittest

from shop.views import checkout_view


class CheckoutViewTest(unittest.TestCase):
    """A two-hop test: test -> checkout_view -> calculate_total."""

    def test_returns_total(self):
        request = {"items": [{"price": 3.0}]}
        self.assertEqual(checkout_view(request), {"total": 3.0})
