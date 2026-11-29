"""Stdlib-only suite: runs with `python -m unittest` and needs no pytest."""

import unittest

from shop.cart import calculate_total


class CalculateTotalTest(unittest.TestCase):
    """Covers the symbol every scenario changes."""

    def test_sum_of_prices(self):
        items = [{"price": 2.5}, {"price": 1.5}]
        self.assertEqual(calculate_total(items), 4.0)

    def test_foreign_currency(self):
        items = [{"price": 10.0}]
        self.assertAlmostEqual(calculate_total(items, "EUR"), 9.2)
