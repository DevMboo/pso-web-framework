"""Outbound calls to other services of the workspace, by name (service discovery through ``PSO_UPSTREAM_<NAME>``).

* TLS always, verified against the workspace authority (``_TLS_CA_FILE``); mutual TLS with the service's client certificate when
  configured; plain http is refused in production;
* the correlation id and the trace context of the current request are propagated; the caller's bearer token is forwarded only
  when asked (``forward_bearer``), never by default;
* bounded connect / read time and response size; idempotent methods are retried once on a connection failure;
* a failure becomes a :class:`UpstreamError` whose ``kind`` is a PSO problem kind (upstream_unavailable, upstream_timeout,
  upstream_tls, upstream_not_found, upstream_conflict, upstream_rejected, bad_gateway, upstream_response_too_large), so an
  application that lets it propagate answers with the right RFC 9457 problem.
"""

from __future__ import annotations

import asyncio
import ssl
from typing import Any, Mapping

import httpx2

from .observability import current_correlation_id, current_traceparent
from .tracing import client_span
from .settings import PsoSettings, Upstream

IDEMPOTENT = {"GET", "HEAD", "OPTIONS", "PUT", "DELETE"}
MAX_RESPONSE_BYTES = 2 * 1024 * 1024


class UpstreamError(Exception):
    def __init__(self, kind: str, service: str, status: int | None = None, detail: str | None = None) -> None:
        super().__init__(detail or f"{kind} ({service})")
        self.kind = kind
        self.service = service
        self.status = status
        self.detail = detail


def _ssl_context(u: Upstream) -> ssl.SSLContext | bool:
    if not u.tls:
        return False
    ctx = ssl.create_default_context(cafile=u.ca_file) if u.ca_file else ssl.create_default_context()
    if u.cert_file and u.key_file:
        ctx.load_cert_chain(u.cert_file, u.key_file)
    return ctx


def _headers(extra: Mapping[str, str] | None, bearer: str | None) -> dict[str, str]:
    h = {"accept": "application/json"}
    cid = current_correlation_id()
    if cid:
        h["X-Correlation-ID"] = cid
    tp = current_traceparent()
    if tp:
        h["traceparent"] = tp
    if bearer:
        h["authorization"] = f"Bearer {bearer}"
    h.update(extra or {})
    return h


def _classify(service: str, res: httpx2.Response) -> None:
    if res.status_code < 400:
        return
    kind = {404: "upstream_not_found", 409: "upstream_conflict"}.get(res.status_code, "upstream_rejected" if res.status_code < 500 else "bad_gateway")
    if res.status_code in (502, 503, 504):
        kind = "upstream_unavailable" if res.status_code == 503 else ("upstream_timeout" if res.status_code == 504 else "bad_gateway")
    raise UpstreamError(kind, service, res.status_code)


class ServiceClient:
    """``await client.call("inventory").get("/products/1")``-style access to the declared upstreams (async, for ASGI apps)."""

    def __init__(self, settings: PsoSettings, *, connect_timeout: float = 2.0, read_timeout: float = 5.0) -> None:
        self._settings = settings
        self._timeout = httpx2.Timeout(read_timeout, connect=connect_timeout)
        self._clients: dict[str, httpx2.AsyncClient] = {}

    def upstream(self, service: str) -> Upstream:
        u = self._settings.upstreams.get(service)
        if u is None:
            raise UpstreamError("unknown_service", service, detail=f'service "{service}" is not configured (PSO_UPSTREAM_{service.upper().replace("-", "_")})')
        return u

    def _client(self, service: str) -> httpx2.AsyncClient:
        c = self._clients.get(service)
        if c is None:
            u = self.upstream(service)
            c = httpx2.AsyncClient(base_url=u.base_url, verify=_ssl_context(u), timeout=self._timeout, follow_redirects=False, trust_env=False)
            self._clients[service] = c
        return c

    async def request(self, service: str, method: str, path: str, *, json: Any = None, params: Mapping[str, Any] | None = None,
                      headers: Mapping[str, str] | None = None, bearer: str | None = None) -> httpx2.Response:
        if not path.startswith("/") or "://" in path:
            raise UpstreamError("upstream_policy", service, detail="the path must be relative to the service")
        m = method.upper()
        # POST / PATCH are repeated only when the caller made them idempotent with an Idempotency-Key (the PSO client rule)
        attempts = 2 if m in IDEMPOTENT or any(k.lower() == "idempotency-key" for k in (headers or {})) else 1
        with client_span(service, m, path) as span:  # the outgoing traceparent (see _headers) is this span's
            out = await self._send(service, m, path, attempts, json=json, params=params, headers=headers, bearer=bearer)
            span.set_attribute("http.response.status_code", out.status_code)
            return out

    async def _send(self, service: str, m: str, path: str, attempts: int, *, json: Any, params: Mapping[str, Any] | None, headers: Mapping[str, str] | None,
                    bearer: str | None) -> httpx2.Response:
        for n in range(attempts):
            try:
                async with self._client(service).stream(m, path, json=json, params=params, headers=_headers(headers, bearer)) as res:
                    body = b""
                    async for chunk in res.aiter_bytes():
                        body += chunk
                        if len(body) > MAX_RESPONSE_BYTES:
                            raise UpstreamError("upstream_response_too_large", service)
                    out = httpx2.Response(res.status_code, headers=res.headers, content=body, request=res.request)
                _classify(service, out)
                return out
            except httpx2.TimeoutException:
                if n + 1 >= attempts:
                    raise UpstreamError("upstream_timeout", service) from None
            except httpx2.ConnectError as ex:
                if isinstance(ex.__cause__, ssl.SSLError) or "SSL" in str(ex) or "certificate" in str(ex).lower():
                    raise UpstreamError("upstream_tls", service) from None
                if n + 1 >= attempts:
                    raise UpstreamError("upstream_unavailable", service) from None
            await asyncio.sleep(0.1)
        raise UpstreamError("upstream_unavailable", service)

    async def get(self, service: str, path: str, **kw: Any) -> Any:
        return (await self.request(service, "GET", path, **kw)).json()

    async def post(self, service: str, path: str, json: Any = None, **kw: Any) -> Any:
        r = await self.request(service, "POST", path, json=json, **kw)
        return r.json() if r.content else None

    async def aclose(self) -> None:
        for c in self._clients.values():
            await c.aclose()
        self._clients.clear()


class SyncServiceClient:
    """The same contract for synchronous applications (Django views)."""

    def __init__(self, settings: PsoSettings, *, connect_timeout: float = 2.0, read_timeout: float = 5.0) -> None:
        self._settings = settings
        self._timeout = httpx2.Timeout(read_timeout, connect=connect_timeout)
        self._clients: dict[str, httpx2.Client] = {}

    def _client(self, service: str) -> httpx2.Client:
        c = self._clients.get(service)
        if c is None:
            u = self._settings.upstreams.get(service)
            if u is None:
                raise UpstreamError("unknown_service", service)
            c = httpx2.Client(base_url=u.base_url, verify=_ssl_context(u), timeout=self._timeout, follow_redirects=False, trust_env=False)
            self._clients[service] = c
        return c

    def request(self, service: str, method: str, path: str, *, json: Any = None, params: Mapping[str, Any] | None = None,
                headers: Mapping[str, str] | None = None, bearer: str | None = None) -> httpx2.Response:
        if not path.startswith("/") or "://" in path:
            raise UpstreamError("upstream_policy", service, detail="the path must be relative to the service")
        m = method.upper()
        # POST / PATCH are repeated only when the caller made them idempotent with an Idempotency-Key (the PSO client rule)
        attempts = 2 if m in IDEMPOTENT or any(k.lower() == "idempotency-key" for k in (headers or {})) else 1
        for n in range(attempts):
            try:
                res = self._client(service).request(m, path, json=json, params=params, headers=_headers(headers, bearer))
                if len(res.content) > MAX_RESPONSE_BYTES:
                    raise UpstreamError("upstream_response_too_large", service)
                _classify(service, res)
                return res
            except httpx2.TimeoutException:
                if n + 1 >= attempts:
                    raise UpstreamError("upstream_timeout", service) from None
            except httpx2.ConnectError as ex:
                if "SSL" in str(ex) or "certificate" in str(ex).lower():
                    raise UpstreamError("upstream_tls", service) from None
                if n + 1 >= attempts:
                    raise UpstreamError("upstream_unavailable", service) from None
        raise UpstreamError("upstream_unavailable", service)

    def close(self) -> None:
        for c in self._clients.values():
            c.close()
        self._clients.clear()
