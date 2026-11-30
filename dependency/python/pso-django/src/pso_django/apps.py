"""The Django application of PSO: builds the service's PSO capabilities once, when Django is ready.

``settings.PSO_PROJECT_DIR`` (default ``BASE_DIR``) is where ``dispatch/*.events.json`` lives. Dispatch handlers are found in the
``handlers`` module of every installed application (``orders/handlers.py``), like Django finds ``admin`` modules.
"""

from __future__ import annotations

from pathlib import Path

from django.apps import AppConfig, apps
from django.conf import settings

from pso.service import PsoService, build_service

_service: PsoService | None = None


class PsoConfig(AppConfig):
    name = "pso_django"
    label = "pso"
    verbose_name = "PSO Web Framework"
    default_auto_field = "django.db.models.BigAutoField"

    def ready(self) -> None:
        global _service
        project = Path(getattr(settings, "PSO_PROJECT_DIR", None) or getattr(settings, "BASE_DIR", "."))
        _service = build_service(project_dir=project, configure_logs=getattr(settings, "PSO_CONFIGURE_LOGGING", True))
        # a web process holds no broker connection (it publishes through the outbox, relayed by pso_worker): the broker is not part of
        # ITS readiness; the database is (see views.ready)
        _service.checks.pop("dispatch", None)
        from . import checks  # noqa: F401,PLC0415 - registers the system checks (Django's documented pattern: import in ready())


def service() -> PsoService:
    """The PSO capabilities of this service (available once Django is set up)."""
    if _service is None:
        raise RuntimeError("pso_django is not ready: add 'pso_django' to INSTALLED_APPS")
    return _service


def handler_modules() -> list[str]:
    return [f"{c.name}.handlers" for c in apps.get_app_configs() if (Path(c.path) / "handlers.py").is_file()]
