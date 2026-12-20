"""Health, readiness and metrics endpoints, and the problem answers for Django's own error handlers."""

from __future__ import annotations

import asyncio
from typing import Any

from django.db import connections
from django.http import HttpRequest, HttpResponse, JsonResponse

from .apps import service
from .middleware import problem_response


def live(request: HttpRequest) -> JsonResponse:
    return JsonResponse({"status": "UP"})


def _database() -> tuple[bool, str]:
    try:
        with connections["default"].cursor() as c:
            c.execute("SELECT 1")
        return True, connections["default"].vendor
    except Exception as ex:  # noqa: BLE001 - a database that cannot answer is down
        return False, type(ex).__name__


def ready(request: HttpRequest) -> JsonResponse:
    svc = service()
    ok_db, detail = _database()
    ok, checks = asyncio.run(svc.readiness()) if svc.checks else (not svc.draining, {})
    checks = {**checks, "database": {"status": "UP" if ok_db else "DOWN", "detail": detail}}
    good = ok and ok_db
    return JsonResponse({"status": "UP" if good else "DOWN", "checks": checks}, status=200 if good else 503)


def metrics(request: HttpRequest) -> HttpResponse:
    # no consumer lag / dead-letter depth here: a web process holds no broker connection (pso_worker consumes, and has no HTTP endpoint)
    return HttpResponse(service().metrics.render(), content_type="text/plain; version=0.0.4")


def not_found(request: HttpRequest, exception: Any = None) -> HttpResponse:
    return problem_response(request, "not_found")


def server_error(request: HttpRequest) -> HttpResponse:
    return problem_response(request, "internal_error")


def bad_request(request: HttpRequest, exception: Any = None) -> HttpResponse:
    return problem_response(request, "bad_request")


def permission_denied(request: HttpRequest, exception: Any = None) -> HttpResponse:
    return problem_response(request, "forbidden")
