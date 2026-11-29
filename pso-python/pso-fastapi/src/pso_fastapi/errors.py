"""Every error leaves the service as an RFC 9457 problem in the PSO format (``application/problem+json``)."""

from __future__ import annotations

import logging
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import Response
from starlette.exceptions import HTTPException as StarletteHTTPException

from pso import canonical
from pso.http import UpstreamError
from pso.observability import accept_correlation_id, current_correlation_id
from pso.problems import CONTENT_TYPE, FieldProblem, ProblemException, kind_for_status, problem_body

log = logging.getLogger("pso.problems")


class Unauthenticated(Exception):
    def __init__(self, reason: str = "missing") -> None:
        super().__init__(reason)
        self.reason = reason


class AccessDenied(Exception):
    pass


def problem_response(request: Request, kind: str, *, detail: str | None = None, errors: list[FieldProblem] | None = None, status: int | None = None,
                     headers: dict[str, str] | None = None) -> Response:
    cid = current_correlation_id() or accept_correlation_id(None)
    body = problem_body(kind, correlation_id=cid, instance=request.url.path, errors=errors, detail=detail, status_if_unknown=status or 500)
    return Response(canonical.dumps(body), status_code=body["status"], media_type=CONTENT_TYPE, headers=headers)


def _field(loc: tuple[Any, ...]) -> str | None:
    parts = [str(x) for x in loc if x not in ("body", "query", "path", "header", "cookie")]
    return ".".join(parts) or None


def install_problem_handlers(app: FastAPI) -> None:
    @app.exception_handler(ProblemException)
    async def _problem(request: Request, ex: ProblemException) -> Response:
        return problem_response(request, ex.kind, detail=ex.detail, errors=ex.errors, status=ex.status)

    @app.exception_handler(RequestValidationError)
    async def _validation(request: Request, ex: RequestValidationError) -> Response:
        errs = ex.errors()
        if any(e.get("type") == "json_invalid" for e in errs):
            return problem_response(request, "invalid_json")
        # field names and messages only: the rejected values are never echoed back
        return problem_response(request, "validation_failed", errors=[FieldProblem(str(e.get("msg", "invalid")), _field(tuple(e.get("loc", ())))) for e in errs][:50])

    @app.exception_handler(Unauthenticated)
    async def _unauth(request: Request, ex: Unauthenticated) -> Response:
        challenge = 'Bearer error="invalid_token"' if ex.reason in ("invalid", "expired", "malformed", "token_too_large") else "Bearer"
        return problem_response(request, "unauthorized", headers={"WWW-Authenticate": challenge})

    @app.exception_handler(AccessDenied)
    async def _denied(request: Request, ex: AccessDenied) -> Response:
        return problem_response(request, "forbidden")

    @app.exception_handler(UpstreamError)
    async def _upstream(request: Request, ex: UpstreamError) -> Response:
        log.warning("upstream call failed", extra={"pso": {"service": ex.service, "kind": ex.kind, "status": ex.status}})
        return problem_response(request, ex.kind)

    @app.exception_handler(StarletteHTTPException)
    async def _http(request: Request, ex: StarletteHTTPException) -> Response:
        kind = kind_for_status(ex.status_code)
        return problem_response(request, kind, status=ex.status_code, headers=getattr(ex, "headers", None))

    @app.exception_handler(Exception)
    async def _internal(request: Request, ex: Exception) -> Response:
        # the cause is logged (redacted, with the correlation id); the caller only ever sees the generic problem
        log.error("unhandled error", exc_info=ex)
        return problem_response(request, "internal_error")
