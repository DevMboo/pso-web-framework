"""The PSO request pipeline for Django: correlation and trace context, limits, security headers, access log, metrics, problems.

Put it first in ``MIDDLEWARE`` (``"pso_django.middleware.PsoMiddleware"``). Errors raised outside DRF views (and Django's own 404
and 500) are answered as RFC 9457 problems as well, so every response of the service follows the PSO error standard.
"""

from __future__ import annotations

import io
import json
import logging
import time
from typing import Any, Callable

from django.http import Http404, HttpRequest, HttpResponse
from django.urls import Resolver404, resolve

from pso import canonical
from pso.cors import Cors
from pso.http import UpstreamError
from pso.observability import accept_correlation_id, correlation_id_var, current_traceparent, traceparent_var
from pso.tracing import finish_server_span, server_span
from pso.problems import CONTENT_TYPE, ProblemException, problem_body
from pso.ratelimit import client_address
from pso.security import AuthenticationFailed

from .apps import service

access = logging.getLogger("pso.access")
UNLIMITED = ("/health/live", "/health/ready", "/metrics")
SECURITY_HEADERS = {"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "Cache-Control": "no-store"}


def problem_response(request: HttpRequest, kind: str, *, headers: dict[str, str] | None = None, detail: str | None = None) -> HttpResponse:
    cid = correlation_id_var.get() or accept_correlation_id(None)
    body = problem_body(kind, correlation_id=cid, instance=request.path, detail=detail)
    r = HttpResponse(canonical.dumps(body), status=body["status"], content_type=CONTENT_TYPE)
    for k, v in (headers or {}).items():
        r[k] = v
    return r


class PsoMiddleware:
    def __init__(self, get_response: Callable[[HttpRequest], HttpResponse]) -> None:
        self.get_response = get_response

    def __call__(self, request: HttpRequest) -> HttpResponse:
        svc = service()
        s = svc.settings
        started = time.perf_counter()
        cid = accept_correlation_id(request.headers.get(s.correlation_header))
        span_cm = server_span(request.method or "GET", request.path, {k: v for k in ("traceparent", "tracestate") if (v := request.headers.get(k)) is not None})
        span = span_cm.__enter__()  # the request's span: closed in finally, after the response
        t1 = correlation_id_var.set(cid)
        t2 = traceparent_var.set(current_traceparent())
        response: HttpResponse | None = None
        try:
            try:
                _dechunk(request, s.max_body_bytes)
            except _TooLarge:
                response = problem_response(request, "payload_too_large")
            # PSO_CORS_ALLOWED_ORIGINS: only the listed origins (no list: none)
            cors = Cors(s.cors_origins, s.correlation_header)
            origin = request.headers.get("Origin")
            preflight = Cors.is_preflight(request.method or "GET", origin, request.headers.get("Access-Control-Request-Method"))
            if response is not None:
                pass
            elif preflight:
                # a preflight carries no token: answered before authentication; an unlisted origin gets no CORS headers
                response = HttpResponse(status=204)
                for k, v in cors.preflight(origin, request.headers.get("Access-Control-Request-Method") or "", request.headers.get("Access-Control-Request-Headers")).items():
                    response[k] = v
            elif svc.draining and request.path not in UNLIMITED:
                response = problem_response(request, "server_busy", headers={"Retry-After": "1", "Connection": "close"})
            elif (request.META.get("CONTENT_LENGTH") or "0").isdigit() and int(request.META.get("CONTENT_LENGTH") or 0) > s.max_body_bytes:
                response = problem_response(request, "payload_too_large")
            elif s.rate_limit.enabled and request.path not in UNLIMITED:
                xff = [request.META["HTTP_X_FORWARDED_FOR"]] if "HTTP_X_FORWARDED_FOR" in request.META else []
                ip = client_address(request.META.get("REMOTE_ADDR", "0.0.0.0"), xff, s.rate_limit.trusted_proxies)
                d = svc.buckets.check(f"ip:{ip}", svc.policy)
                if not d.allowed:
                    response = problem_response(request, "too_many_requests", headers={"Retry-After": str(max(1, d.retry_after)), "RateLimit-Limit": str(d.limit)})
            if response is None and request.path not in UNLIMITED and not _routable(request):
                # no URL matches: deny by default like the Spring filter chain (401 for an anonymous caller, the 404 otherwise)
                try:
                    svc.verifier.verify_header(request.META.get("HTTP_AUTHORIZATION"))
                except AuthenticationFailed as ex:
                    response = problem_response(request, "unauthorized", headers={"WWW-Authenticate": 'Bearer error="invalid_token"' if ex.reason != "missing" else "Bearer"})
            if response is None:
                response = self.get_response(request)
                if response.status_code in (404, 500) and not response.get("Content-Type", "").startswith(("application/problem+json", "application/json")):
                    # Django's own error pages (no matching URL, an error outside a DRF view) become problems too
                    response = problem_response(request, "not_found" if response.status_code == 404 else "internal_error")
            response[s.correlation_header] = cid
            if not preflight:
                # every answer to a listed origin carries it, problems included, so the browser lets the page read the problem
                for k, v in cors.actual(origin).items():
                    response[k] = v
            for k, v in SECURITY_HEADERS.items():
                if k not in response:
                    response[k] = v
            if "Server" in response:
                del response["Server"]
            return response
        finally:
            elapsed = time.perf_counter() - started
            st = response.status_code if response is not None else 500
            match = getattr(request, "resolver_match", None)
            route = ("/" + match.route) if match is not None and getattr(match, "route", None) else ("(unmatched)" if st == 404 else request.path)
            svc.metrics.inc("pso_http_requests_total", method=request.method or "GET", route=route, status=str(st))
            svc.metrics.observe("pso_http_request_duration_seconds", elapsed, method=request.method or "GET", route=route)
            if request.path not in UNLIMITED:
                access.info("request", extra={"pso": {"method": request.method, "path": request.path, "status": st, "durationMs": round(elapsed * 1000, 1)}})
            finish_server_span(span, st, route if route not in (request.path, "(unmatched)") else None, request.method or "GET")
            correlation_id_var.reset(t1)
            traceparent_var.reset(t2)
            span_cm.__exit__(None, None, None)

    def process_exception(self, request: HttpRequest, exc: Exception) -> HttpResponse | None:
        if isinstance(exc, ProblemException):
            return problem_response(request, exc.kind, detail=exc.detail)
        if isinstance(exc, UpstreamError):
            return problem_response(request, exc.kind)
        if isinstance(exc, Http404):
            return problem_response(request, "not_found")
        logging.getLogger("pso.problems").error("unhandled error", exc_info=exc)
        return problem_response(request, "internal_error")


def _dechunk(request: HttpRequest, limit: int) -> None:
    """A body sent with chunked transfer encoding has no Content-Length, and Django's WSGI request then reads nothing. The server
    (gunicorn) has already removed the chunk framing (wsgi.input_terminated), so the body is read here, bounded by the body limit, and
    handed to Django as an ordinary sized body: every PSO runtime accepts the same requests."""
    meta = request.META
    if meta.get("CONTENT_LENGTH") or "chunked" not in meta.get("HTTP_TRANSFER_ENCODING", "").lower() or not meta.get("wsgi.input_terminated"):
        return
    data = meta["wsgi.input"].read(limit + 1)
    if len(data) > limit:
        raise _TooLarge()
    meta["CONTENT_LENGTH"] = str(len(data))
    request._stream = io.BytesIO(data)  # type: ignore[attr-defined] - what WSGIRequest reads the body from
    request._read_started = False  # type: ignore[attr-defined]


class _TooLarge(Exception):
    pass


def _routable(request: HttpRequest) -> bool:
    try:
        resolve(request.path_info)
        return True
    except Resolver404:
        return False


def json_body(request: HttpRequest) -> Any:
    """For plain Django views: the JSON body, or a 400 invalid_json problem."""
    try:
        return json.loads(request.body or b"null")
    except ValueError:
        raise ProblemException("invalid_json") from None
