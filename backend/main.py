"""Compatibility ASGI entry. Implementation lives in backend.api.main."""
from backend.api.main import app, create_app

__all__ = ["app", "create_app"]
