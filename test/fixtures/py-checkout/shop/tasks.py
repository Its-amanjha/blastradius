"""Celery-style tasks (celery is not installed; only the names matter)."""

from celery import shared_task

from .cart import calculate_total


@shared_task
def send_receipt(items):
    """A `@shared_task` entry point, one proven hop from calculate_total."""
    total = calculate_total(items)
    return f"receipt:{total}"


def enqueue_receipt(task_name, items):
    """`.delay()` is resolved by string name at runtime, so it stays `unverified`."""
    return task_name, send_receipt.delay(items)
