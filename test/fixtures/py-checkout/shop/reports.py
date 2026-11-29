"""A report job: proven edge, but no entry point within 2 hops, so `med` (PRD §5.3)."""

from .cart import calculate_total


def monthly_report(items):
    return f"report:{calculate_total(items)}"
