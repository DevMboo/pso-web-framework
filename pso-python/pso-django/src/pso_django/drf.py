"""Django REST Framework integration: bearer authentication, PSO permissions and RFC 9457 problems for every API error.

settings.py::

    REST_FRAMEWORK = {
        "DEFAULT_AUTHENTICATION_CLASSES": ["pso_django.drf.PsoJwtAuthentication"],
        "DEFAULT_PERMISSION_CLASSES": ["pso_django.drf.Authenticated"],   # deny by default
        "EXCEPTION_HANDLER": "pso_django.drf.exception_handler",
        "UNAUTHENTICATED_USER": None,
    }

A view narrows access with ``permission_classes = [require("products:write")]`` or opens it with ``[Public]``. DRF authenticates and
checks permissions in ``initial()``, before the request body is parsed, so an unauthorized caller never learns the body contract.
"""

from __future__ import annotations

import logging
from typing import Any

from django.http import Http404
from rest_framework import exceptions, status
from rest_framework.authentication import BaseAuthentication
from rest_framework.permissions import BasePermission
from rest_framework.request import Request
from rest_framework.response import Response

from pso.http import UpstreamError
from pso.observability import accept_correlation_id, current_correlation_id
from pso.problems import CONTENT_TYPE, FieldProblem, ProblemException, kind_for_status, problem_body
from pso.security import AuthenticationFailed, Principal, allowed

from .apps import service

log = logging.getLogger("pso.problems")


class PsoUser:
    """The authenticated caller as DRF sees it: no database user, only what the validated token says."""

    is_authenticated = True
    is_anonymous = False
    is_active = True

    def __init__(self, principal: Principal) -> None:
        self.principal = principal
        self.username = principal.subject
        self.pk = principal.subject

    def __str__(self) -> str:
        return self.principal.subject


class PsoJwtAuthentication(BaseAuthentication):
    def authenticate(self, request: Request) -> tuple[PsoUser, Principal] | None:
        header = request.META.get("HTTP_AUTHORIZATION")
        if not header:
            return None
        try:
            p = service().verifier.verify_header(header)
        except AuthenticationFailed as ex:
            raise exceptions.AuthenticationFailed(ex.reason) from None
        return PsoUser(p), p

    def authenticate_header(self, request: Request) -> str:
        return "Bearer"


def principal_of(request: Request) -> Principal | None:
    return request.auth if isinstance(request.auth, Principal) else None


class Authenticated(BasePermission):
    """Any caller with a valid token (the default of every view)."""

    def has_permission(self, request: Request, view: Any) -> bool:
        return principal_of(request) is not None


class Public(BasePermission):
    """Explicitly public: reachable without a token."""

    def has_permission(self, request: Request, view: Any) -> bool:
        return True


def require(*scopes: str, roles: tuple[str, ...] | list[str] = ()) -> type[BasePermission]:
    """All ``scopes`` and, when given, one of ``roles``: ``permission_classes = [require("products:write")]``."""
    need = tuple(roles)

    class Required(BasePermission):
        pso_scopes = list(scopes)
        pso_roles = list(need)

        def has_permission(self, request: Request, view: Any) -> bool:
            p = principal_of(request)
            if p is None:
                return False
            return allowed(p, scopes, need)
    Required.__name__ = f"Require_{'_'.join(s.replace(':', '_') for s in scopes) or 'authenticated'}"
    return Required


def _field_problems(detail: Any, prefix: str = "") -> list[FieldProblem]:
    out: list[FieldProblem] = []
    if isinstance(detail, dict):
        for k, v in detail.items():
            name = f"{prefix}.{k}" if prefix else str(k)
            out.extend(_field_problems(v, "" if k == "non_field_errors" else name))
    elif isinstance(detail, list):
        for i, v in enumerate(detail):
            if isinstance(v, (dict, list)) and not all(isinstance(x, str) for x in (v if isinstance(v, list) else [])):
                out.extend(_field_problems(v, f"{prefix}[{i}]" if prefix else f"[{i}]"))
            else:
                out.append(FieldProblem(str(v), prefix or None))
    else:
        out.append(FieldProblem(str(detail), prefix or None))
    return out


def problem(request: Any, kind: str, *, detail: str | None = None, errors: list[FieldProblem] | None = None, status_code: int | None = None,
            headers: dict[str, str] | None = None) -> Response:
    cid = current_correlation_id() or accept_correlation_id(None)
    path = getattr(request, "path", None) or getattr(getattr(request, "_request", None), "path", None)
    body = problem_body(kind, correlation_id=cid, instance=path, errors=errors, detail=detail, status_if_unknown=status_code or 500)
    r = Response(body, status=body["status"], content_type=CONTENT_TYPE, headers=headers)
    return r


def exception_handler(exc: Exception, context: dict[str, Any]) -> Response:
    request = context.get("request")
    if isinstance(exc, ProblemException):
        return problem(request, exc.kind, detail=exc.detail, errors=exc.errors, status_code=exc.status)
    if isinstance(exc, UpstreamError):
        log.warning("upstream call failed", extra={"pso": {"service": exc.service, "kind": exc.kind, "status": exc.status}})
        return problem(request, exc.kind)
    if isinstance(exc, Http404) or isinstance(exc, exceptions.NotFound):
        return problem(request, "not_found")
    if isinstance(exc, (exceptions.NotAuthenticated, exceptions.AuthenticationFailed)):
        reason = str(getattr(exc, "detail", ""))
        challenge = 'Bearer error="invalid_token"' if isinstance(exc, exceptions.AuthenticationFailed) and reason != "missing" else "Bearer"
        return problem(request, "unauthorized", headers={"WWW-Authenticate": challenge})
    if isinstance(exc, exceptions.PermissionDenied):
        return problem(request, "forbidden")
    if isinstance(exc, exceptions.ParseError):
        return problem(request, "invalid_json")
    if isinstance(exc, exceptions.ValidationError):
        return problem(request, "validation_failed", errors=_field_problems(exc.detail)[:50])
    if isinstance(exc, exceptions.Throttled):
        return problem(request, "too_many_requests", headers={"Retry-After": str(int(exc.wait or 1))})
    if isinstance(exc, exceptions.MethodNotAllowed):
        return problem(request, "method_not_allowed")
    if isinstance(exc, exceptions.UnsupportedMediaType):
        return problem(request, "unsupported_media_type")
    if isinstance(exc, exceptions.APIException):
        return problem(request, kind_for_status(exc.status_code), status_code=exc.status_code)
    log.error("unhandled error", exc_info=exc)
    return problem(request, "internal_error", status_code=status.HTTP_500_INTERNAL_SERVER_ERROR)
