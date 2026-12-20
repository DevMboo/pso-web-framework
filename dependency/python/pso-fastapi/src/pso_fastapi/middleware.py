"""The PSO request pipeline for ASGI: correlation and trace context, security headers, body limit, rate limit, access log, metrics.

A pure ASGI middleware (no BaseHTTPMiddleware): streaming responses and background tasks keep working, and the context variables it
sets are visible to the whole request, including logs and Dispatch envelopes published while handling it.
"""

from __future__ import annotations

import logging
import time
from typing import Any, Awaitable, Callable

from pso import canonical
from pso.cors import Cors
from pso.observability import accept_correlation_id, correlation_id_var, current_traceparent, traceparent_var
from pso.tracing import finish_server_span, server_span
from pso.problems import CONTENT_TYPE, problem_body
from pso.ratelimit import client_address
from pso.service import PsoService

Scope = dict[str, Any]
Receive = Callable[[], Awaitable[dict[str, Any]]]
Send = Callable[[dict[str, Any]], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

access = logging.getLogger("pso.access")
SECURITY_HEADERS = [(b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"), (b"x-frame-options", b"DENY"),
                    (b"cache-control", b"no-store")]
UNLIMITED = ("/health/live", "/health/ready", "/metrics")


def _header(scope: Scope, name: bytes) -> str | None:
    for k, v in scope.get("headers", []):
        if k == name:
            return v.decode("latin-1")
    return None


def _headers(scope: Scope, name: bytes) -> list[str]:
    return [v.decode("latin-1") for k, v in scope.get("headers", []) if k == name]


async def send_problem(send: Send, kind: str, cid: str, path: str, extra: list[tuple[bytes, bytes]] | None = None, detail: str | None = None) -> None:
    body = canonical.dumps(problem_body(kind, correlation_id=cid, instance=path, detail=detail)).encode("utf-8")
    status = problem_body(kind, correlation_id=cid)["status"]
    await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", CONTENT_TYPE.encode()), (b"content-length", str(len(body)).encode()),
                                                                             (b"x-correlation-id", cid.encode()), *SECURITY_HEADERS, *(extra or [])]})
    await send({"type": "http.response.body", "body": body})


class PsoMiddleware:
    def __init__(self, app: ASGIApp, *, pso: PsoService, access: Callable[[Scope], Any] | None = None) -> None:
        self.app = app
        self.pso = pso
        self.cid_header = pso.settings.correlation_header.lower().encode()
        # PSO_CORS_ALLOWED_ORIGINS: only the listed origins (no list: none); the preflight is answered here, before the access decision
        self.cors = Cors(pso.settings.cors_origins, pso.settings.correlation_header)
        # the access rule of the route a request matches (see security.access_of): decided here, before the body is read
        self.access = access

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.perf_counter()
        cid = accept_correlation_id(_header(scope, self.cid_header))
        path: str = scope.get("path", "/")
        method: str = scope.get("method", "GET")
        span_cm = server_span(method, path, {k: v for k in ("traceparent", "tracestate") if (v := _header(scope, k.encode())) is not None})
        span = span_cm.__enter__()  # the request's span: closed in finally, after the response
        t1 = correlation_id_var.set(cid)
        t2 = traceparent_var.set(current_traceparent())
        status_holder = {"status": 500}
        origin = _header(scope, b"origin")
        cors_headers = [(k.lower().encode(), v.encode()) for k, v in self.cors.actual(origin).items()]
        raw_send = send
        if cors_headers:
            # every answer to a listed origin carries it, problems included, so the browser lets the page read the problem
            async def send(msg: dict[str, Any]) -> None:  # noqa: F811 - the same send, with the CORS headers of a listed origin
                if msg["type"] == "http.response.start":
                    msg = {**msg, "headers": [*msg.get("headers", []), *cors_headers]}
                await raw_send(msg)
        try:
            settings = self.pso.settings
            if Cors.is_preflight(method, origin, _header(scope, b"access-control-request-method")):
                # a preflight carries no token: answered before authentication; an unlisted origin gets no CORS headers
                allowed = self.cors.preflight(origin, _header(scope, b"access-control-request-method") or "", _header(scope, b"access-control-request-headers"))
                await raw_send({"type": "http.response.start", "status": 204, "headers": [(b"x-correlation-id", cid.encode()), *SECURITY_HEADERS,
                                                                                          *((k.lower().encode(), v.encode()) for k, v in allowed.items())]})
                await raw_send({"type": "http.response.body", "body": b""})
                status_holder["status"] = 204
                return
            if self.pso.draining and path not in UNLIMITED:
                await send_problem(send, "server_busy", cid, path, [(b"retry-after", b"1"), (b"connection", b"close")])
                status_holder["status"] = 503
                return
            declared = _header(scope, b"content-length")
            if declared is not None and declared.isdigit() and int(declared) > settings.max_body_bytes:
                await send_problem(send, "payload_too_large", cid, path)
                status_holder["status"] = 413
                return
            if settings.rate_limit.enabled and path not in UNLIMITED:
                peer = (scope.get("client") or ("0.0.0.0", 0))[0]
                ip = client_address(peer, _headers(scope, b"x-forwarded-for"), settings.rate_limit.trusted_proxies)
                d = self.pso.buckets.check(f"ip:{ip}", self.pso.policy)
                if not d.allowed:
                    await send_problem(send, "too_many_requests", cid, path, [(b"retry-after", str(max(1, d.retry_after)).encode()), (b"ratelimit-limit", str(d.limit).encode())])
                    status_holder["status"] = 429
                    return
            if self.access is not None:
                denied = await self.access(scope)
                if denied is not None:
                    kind, challenge = denied
                    await send_problem(send, kind, cid, path, [(b"www-authenticate", challenge.encode())] if challenge else None)
                    status_holder["status"] = 401 if kind == "unauthorized" else 403
                    return

            received = {"n": 0}

            async def limited_receive() -> dict[str, Any]:
                msg = await receive()
                if msg["type"] == "http.request":
                    received["n"] += len(msg.get("body", b""))
                    if received["n"] > settings.max_body_bytes:
                        raise _BodyTooLarge()
                return msg

            async def send_wrapper(msg: dict[str, Any]) -> None:
                if msg["type"] == "http.response.start":
                    status_holder["status"] = msg["status"]
                    hs = [(k, v) for k, v in msg.get("headers", []) if k.lower() != b"server"]
                    present = {k.lower() for k, _ in hs}
                    hs.append((b"x-correlation-id", cid.encode()))
                    hs.extend((k, v) for k, v in SECURITY_HEADERS if k not in present)
                    msg = {**msg, "headers": hs}
                await send(msg)

            started_response = {"yes": False}

            async def tracking_send(msg: dict[str, Any]) -> None:
                if msg["type"] == "http.response.start":
                    started_response["yes"] = True
                await send_wrapper(msg)

            try:
                await self.app(scope, limited_receive, tracking_send)
            except _BodyTooLarge:
                if not started_response["yes"]:
                    await send_problem(send, "payload_too_large", cid, path)
                status_holder["status"] = 413
            except Exception as ex:  # noqa: BLE001 - answered here, inside the request context, so the problem carries its correlation id
                logging.getLogger("pso.problems").error("unhandled error", exc_info=ex)
                status_holder["status"] = 500
                if not started_response["yes"]:
                    await send_problem(send, "internal_error", cid, path)
        finally:
            elapsed = time.perf_counter() - started
            route = scope.get("route")
            template = getattr(route, "path", None) or ("(unmatched)" if status_holder["status"] == 404 else path)
            self.pso.metrics.inc("pso_http_requests_total", method=method, route=template, status=str(status_holder["status"]))
            self.pso.metrics.observe("pso_http_request_duration_seconds", elapsed, method=method, route=template)
            if path not in UNLIMITED:
                access.info("request", extra={"pso": {"method": method, "path": path, "status": status_holder["status"], "durationMs": round(elapsed * 1000, 1)}})
            finish_server_span(span, status_holder["status"], template if template not in (path, "(unmatched)") else None, method)
            correlation_id_var.reset(t1)
            traceparent_var.reset(t2)
            span_cm.__exit__(None, None, None)


class _BodyTooLarge(Exception):
    pass
