"""``DATABASES = {"default": pso_django.database.default()}``: PostgreSQL from the PSO environment (PSO_DB_*), UTC sessions."""

from __future__ import annotations

from typing import Any

from pso.settings import load_settings


def default(*, service: str | None = None, conn_max_age: int = 60) -> dict[str, Any]:
    """``service`` names the database when PSO_SERVICE_NAME is not set (a management command run by hand)."""
    d = load_settings(default_service=service).database
    return {
        "ENGINE": "django.db.backends.postgresql", "HOST": d.host, "PORT": str(d.port), "NAME": d.name, "USER": d.user, "PASSWORD": d.password,
        "CONN_MAX_AGE": conn_max_age, "CONN_HEALTH_CHECKS": True, "OPTIONS": {"sslmode": d.sslmode, "options": "-c timezone=UTC"},
        "TEST": {"NAME": f"test_{d.name}"},
    }
