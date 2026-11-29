"""FastAPI-style router (fastapi is not installed; it is imported by name only)."""

from fastapi import APIRouter

from ..cart import calculate_total

router = APIRouter()


@router.post("/api/checkout")
def place_order(payload):
    """POST /api/checkout -> calculate_total at one proven hop (M6, expected `high`)."""
    return {"total": calculate_total(payload["items"])}
