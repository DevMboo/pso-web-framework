"""Django system checks (``manage.py check``, run before every server start): unsafe PSO settings stop the service."""

from __future__ import annotations

from typing import Any

from django.conf import settings
from django.core.checks import Error, Warning, register

from .apps import service


@register()
def pso_settings(app_configs: Any, **kwargs: Any) -> list[Any]:
    out: list[Any] = []
    rf = getattr(settings, "REST_FRAMEWORK", {})
    if "pso_django.drf.PsoJwtAuthentication" not in rf.get("DEFAULT_AUTHENTICATION_CLASSES", []):
        out.append(Error("REST_FRAMEWORK.DEFAULT_AUTHENTICATION_CLASSES does not contain pso_django.drf.PsoJwtAuthentication", id="pso.E001"))
    perms = rf.get("DEFAULT_PERMISSION_CLASSES", [])
    if not perms or any(p.endswith(("AllowAny", ".Public")) for p in perms):
        out.append(Error("REST_FRAMEWORK.DEFAULT_PERMISSION_CLASSES must deny by default (pso_django.drf.Authenticated); open single views with Public", id="pso.E002"))
    if rf.get("EXCEPTION_HANDLER") != "pso_django.drf.exception_handler":
        out.append(Error("REST_FRAMEWORK.EXCEPTION_HANDLER must be pso_django.drf.exception_handler (RFC 9457 problems)", id="pso.E003"))
    mw = list(getattr(settings, "MIDDLEWARE", []))
    if not mw or mw[0] != "pso_django.middleware.PsoMiddleware":
        out.append(Error("pso_django.middleware.PsoMiddleware must be the first MIDDLEWARE entry", id="pso.E004"))
    if service().settings.production and settings.DEBUG:
        out.append(Error("DEBUG is True while PSO_ENV=production", id="pso.E005"))
    if getattr(settings, "ALLOWED_HOSTS", None) == ["*"] and service().settings.production:
        out.append(Warning("ALLOWED_HOSTS is '*' in production", id="pso.W001"))
    return out
