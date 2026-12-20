"""Outbound calls to other services of the workspace, by name (service discovery through ``PSO_UPSTREAM_<NAME>``).

* TLS always, verified against the workspace authority (``_TLS_CA_FILE``); mutual TLS with the service's client certificate when
  configured; plain http is refused in production;
* the correlation id and the trace context of the current request are propagated; the caller's bearer token is forwarded only
  when asked (``forward_bearer``), never by default;
* an upstream with ``PSO_UPSTREAM_<NAME>_AUTH`` receives a service token instead (pso.service_tokens): ``client-credentials``
  refuses an explicit caller ``bearer``, ``token-exchange`` requires it as the subject token; no token = upstream_unavailable,
  nothing sent;
* bounded connect / read time and response size;
* retries and circuit breaker per upstream (``PSO_UPSTREAM_<NAME>_RETRY_*`` / ``_CIRCUIT_*``, :mod:`pso.resilience`): GET, HEAD,
  OPTIONS, PUT, DELETE are retried (default 2 attempts in all) on a connection failure, a timeout before an answer or a 502 / 503 / 504,
  with jittered exponential backoff and Retry-After honoured. POST / PATCH are retried ONLY with ``_RETRY_NON_IDEMPOTENT=true`` AND an
  ``Idempotency-Key`` header (previously an Idempotency-Key alone made them retried once: a behaviour change). An open circuit fails fast with
  ``upstream_unavailable`` and ``UpstreamError.circuit_open``; ``circuit_states()`` / ``retry_counts()`` expose the state;
* a failure becomes a :class:`UpstreamError` whose ``kind`` is a PSO problem kind (upstream_unavailable, upstream_timeout,
  upstream_tls, upstream_not_found, upstream_conflict, upstream_rejected, bad_gateway, upstream_response_too_large), so an
  application that lets it propagate answers with the right RFC 9457 problem.
"""

from __future__ import annotations

import asyncio
import logging
import ssl
import time
from typing import Any, Mapping

import httpx2

from . import resilience
from .observability import current_correlation_id, current_traceparent
from .resilience import TRANSIENT_STATUS, CircuitBreaker, Outcome, breaker_for, count_retry, next_wait, retry_eligible
from .service_tokens import ServiceTokens, TokenFailure
from .tracing import client_span
from .settings import PsoSettings, Upstream

log = logging.getLogger("pso.http")

IDEMPOTENT = {"GET", "HEAD", "OPTIONS", "PUT", "DELETE"}
MAX_RESPONSE_BYTES = 2 * 1024 * 1024


class UpstreamError(Exception):
    """``circuit_open`` is ``True`` when the call failed fast because the upstream's circuit is open (kind ``upstream_unavailable``,
    nothing was sent); ``retry_after`` is then the number of seconds until the circuit half-opens."""

    def __init__(self, kind: str, service: str, status: int | None = None, detail: str | None = None, *, circuit_open: bool = False,
                 retry_after: int | None = None) -> None:
        super().__init__(detail or f"{kind} ({service})")
        self.kind = kind
        self.service = service
        self.status = status
        self.detail = detail
        self.circuit_open = circuit_open
        self.retry_after = retry_after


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


def _tls_failure(ex: httpx2.ConnectError) -> bool:
    return isinstance(ex.__cause__, ssl.SSLError) or "SSL" in str(ex) or "certificate" in str(ex).lower()


def _outcome_of(service: str, out: httpx2.Response) -> Outcome:
    """An answer: a failure of the breaker when >= 500, retryable when 502 / 503 / 504 (with its Retry-After)."""
    try:
        _classify(service, out)
    except UpstreamError as ex:
        transient = out.status_code in TRANSIENT_STATUS
        return Outcome(response=out, error=ex, failure=out.status_code >= 500, transient=transient,
                       retry_after=out.headers.get("retry-after") if transient else None)
    return Outcome(response=out)


def _circuit_error(service: str, breaker: CircuitBreaker) -> UpstreamError:
    return UpstreamError("upstream_unavailable", service, detail=f"the circuit of {service} is open: the call was not sent", circuit_open=True,
                         retry_after=breaker.retry_after_seconds())


def _deadline(timeout: httpx2.Timeout, attempts: int) -> float:
    """One deadline for the whole call (attempts and waits): attempts * (connect + read timeout), the clients having no total timeout."""
    return time.monotonic() + attempts * ((timeout.connect or 0.0) + (timeout.read or 0.0))


def _service_tokens(settings: PsoSettings) -> ServiceTokens | None:
    oauth = getattr(settings, "oauth", None)
    return ServiceTokens(oauth) if oauth is not None else None


def _credentials_policy(service: str, u: Upstream, tokens: ServiceTokens | None, headers: Mapping[str, str] | None, bearer: str | None) -> None:
    """An upstream with service credentials (PSO_UPSTREAM_<NAME>_AUTH) never receives the caller's own token: refused before sending."""
    if tokens is None:
        raise UpstreamError("upstream_policy", service, detail=f"{service} uses service credentials but PSO_OAUTH_TOKEN_URI is not configured")
    if any(k.lower() == "authorization" for k in (headers or {})):
        raise UpstreamError("upstream_policy", service, detail=f"{service} uses service credentials: the Authorization header is set by them")
    if u.auth == "client-credentials" and bearer:
        raise UpstreamError("upstream_policy", service, detail=f"{service} uses client-credentials: the caller's token is never sent to it (do not pass bearer)")
    if u.auth == "token-exchange" and not bearer:
        raise UpstreamError("upstream_policy", service, detail=f"{service} uses token-exchange: the caller's token (bearer) is required")


def _token_unavailable(service: str, ex: TokenFailure) -> UpstreamError:
    """One warning per failed call: the upstream and the failure code (and the endpoint's error code), never a token or the secret."""
    log.warning("service token for %s could not be obtained (%s%s); nothing was sent", service, ex.code,
                f", oauthError={ex.oauth_error}" if ex.oauth_error else "",
                extra={"pso": {"service": service, "failure": ex.code, "oauthError": ex.oauth_error}})
    return UpstreamError("upstream_unavailable", service, detail=f"the service token for {service} could not be obtained ({ex.code})")


class ServiceClient:
    """``await client.call("inventory").get("/products/1")``-style access to the declared upstreams (async, for ASGI apps)."""

    def __init__(self, settings: PsoSettings, *, connect_timeout: float = 2.0, read_timeout: float = 5.0) -> None:
        self._settings = settings
        self._timeout = httpx2.Timeout(read_timeout, connect=connect_timeout)
        self._clients: dict[str, httpx2.AsyncClient] = {}
        self.service_tokens = _service_tokens(settings)  # PSO_OAUTH_*: client credentials / token exchange (pso.service_tokens)

    async def _bearer(self, service: str, headers: Mapping[str, str] | None, bearer: str | None) -> str | None:
        """The token the call carries: the caller's (as before) or, with PSO_UPSTREAM_<NAME>_AUTH, the service token."""
        u = self.upstream(service)
        if u.auth == "none":
            return bearer
        _credentials_policy(service, u, self.service_tokens, headers, bearer)
        assert self.service_tokens is not None
        try:
            return await self.service_tokens.atoken_for(u, bearer)
        except TokenFailure as ex:
            raise _token_unavailable(service, ex) from None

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
        bearer = await self._bearer(service, headers, bearer)
        m = method.upper()
        with client_span(service, m, path) as span:  # the outgoing traceparent (see _headers) is this span's
            out = await self._send(service, m, path, json=json, params=params, headers=headers, bearer=bearer)
            span.set_attribute("http.response.status_code", out.status_code)
            return out

    async def _send(self, service: str, m: str, path: str, *, json: Any, params: Mapping[str, Any] | None, headers: Mapping[str, str] | None,
                    bearer: str | None) -> httpx2.Response:
        """The retry loop and the circuit breaker (:mod:`pso.resilience`); the request body (json) is in memory, so it can be re-sent."""
        cfg = self.upstream(service).resilience
        breaker = breaker_for(service, cfg)
        attempts = cfg.retry_max_attempts if retry_eligible(m, headers, cfg) else 1
        deadline = _deadline(self._timeout, attempts)
        last: Outcome | None = None
        for n in range(1, attempts + 1):
            permit = breaker.acquire() if breaker is not None else None
            if breaker is not None and permit is None:
                if last is not None:
                    break  # the circuit opened during this call: no further attempt, the last failure is the answer
                raise _circuit_error(service, breaker)
            try:
                last = await self._attempt(service, m, path, json=json, params=params, headers=headers, bearer=bearer)
            except BaseException:
                if breaker is not None and permit is not None:
                    breaker.release(permit)  # cancelled: not recorded
                raise
            if breaker is not None and permit is not None:
                breaker.record(permit, last.failure)
            wait = next_wait(n, attempts, last, cfg, deadline)
            if wait is None:
                break
            count_retry(service, n, wait)
            await asyncio.sleep(wait)
        assert last is not None
        if last.error is not None:
            raise last.error from None
        return last.response  # type: ignore[return-value]

    async def _attempt(self, service: str, m: str, path: str, *, json: Any, params: Mapping[str, Any] | None, headers: Mapping[str, str] | None,
                       bearer: str | None) -> Outcome:
        answered = False
        try:
            async with self._client(service).stream(m, path, json=json, params=params, headers=_headers(headers, bearer)) as res:
                answered = True
                body = b""
                async for chunk in res.aiter_bytes():
                    body += chunk
                    if len(body) > MAX_RESPONSE_BYTES:
                        return Outcome(error=UpstreamError("upstream_response_too_large", service), failure=res.status_code >= 500)
                out = httpx2.Response(res.status_code, headers=res.headers, content=body, request=res.request)
        except httpx2.TimeoutException:
            return Outcome(error=UpstreamError("upstream_timeout", service), failure=True, transient=not answered)
        except httpx2.ConnectError as ex:
            if _tls_failure(ex):
                return Outcome(error=UpstreamError("upstream_tls", service), failure=True)
            return Outcome(error=UpstreamError("upstream_unavailable", service), failure=True, transient=True)
        except (httpx2.NetworkError, httpx2.RemoteProtocolError):  # reset / closed: retryable only before an answer
            return Outcome(error=UpstreamError("upstream_unavailable", service), failure=True, transient=not answered)
        return _outcome_of(service, out)

    def circuit_states(self) -> dict[str, dict[str, object]]:
        """The circuit breaker state of this client's upstreams (process-wide, see :func:`pso.resilience.circuit_states`)."""
        return {k: v for k, v in resilience.circuit_states().items() if k in self._settings.upstreams}

    def retry_counts(self) -> dict[str, int]:
        """Retries started per upstream of this client (process-wide counter)."""
        return {k: v for k, v in resilience.retry_counts().items() if k in self._settings.upstreams}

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
        self.service_tokens = _service_tokens(settings)  # PSO_OAUTH_*: client credentials / token exchange (pso.service_tokens)

    def _bearer(self, service: str, headers: Mapping[str, str] | None, bearer: str | None) -> str | None:
        """The token the call carries: the caller's (as before) or, with PSO_UPSTREAM_<NAME>_AUTH, the service token."""
        u = self._settings.upstreams.get(service)
        if u is None or u.auth == "none":
            return bearer  # an unknown service fails as before (unknown_service)
        _credentials_policy(service, u, self.service_tokens, headers, bearer)
        assert self.service_tokens is not None
        try:
            return self.service_tokens.token_for(u, bearer)
        except TokenFailure as ex:
            raise _token_unavailable(service, ex) from None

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
        bearer = self._bearer(service, headers, bearer)
        m = method.upper()
        u = self._settings.upstreams.get(service)
        if u is None:
            raise UpstreamError("unknown_service", service)
        cfg = u.resilience
        breaker = breaker_for(service, cfg)  # shared with the async client: one breaker per upstream name and process
        attempts = cfg.retry_max_attempts if retry_eligible(m, headers, cfg) else 1
        deadline = _deadline(self._timeout, attempts)
        last: Outcome | None = None
        for n in range(1, attempts + 1):
            permit = breaker.acquire() if breaker is not None else None
            if breaker is not None and permit is None:
                if last is not None:
                    break  # the circuit opened during this call: no further attempt, the last failure is the answer
                raise _circuit_error(service, breaker)
            try:
                last = self._attempt(service, m, path, json=json, params=params, headers=headers, bearer=bearer)
            except BaseException:
                if breaker is not None and permit is not None:
                    breaker.release(permit)  # interrupted: not recorded
                raise
            if breaker is not None and permit is not None:
                breaker.record(permit, last.failure)
            wait = next_wait(n, attempts, last, cfg, deadline)
            if wait is None:
                break
            count_retry(service, n, wait)
            time.sleep(wait)
        assert last is not None
        if last.error is not None:
            raise last.error from None
        return last.response  # type: ignore[return-value]

    def _attempt(self, service: str, m: str, path: str, *, json: Any, params: Mapping[str, Any] | None, headers: Mapping[str, str] | None,
                 bearer: str | None) -> Outcome:
        answered = False
        try:
            with self._client(service).stream(m, path, json=json, params=params, headers=_headers(headers, bearer)) as res:
                answered = True
                body = b""
                for chunk in res.iter_bytes():
                    body += chunk
                    if len(body) > MAX_RESPONSE_BYTES:
                        return Outcome(error=UpstreamError("upstream_response_too_large", service), failure=res.status_code >= 500)
                out = httpx2.Response(res.status_code, headers=res.headers, content=body, request=res.request)
        except httpx2.TimeoutException:
            return Outcome(error=UpstreamError("upstream_timeout", service), failure=True, transient=not answered)
        except httpx2.ConnectError as ex:
            if _tls_failure(ex):
                return Outcome(error=UpstreamError("upstream_tls", service), failure=True)
            return Outcome(error=UpstreamError("upstream_unavailable", service), failure=True, transient=True)
        except (httpx2.NetworkError, httpx2.RemoteProtocolError):  # reset / closed: retryable only before an answer
            return Outcome(error=UpstreamError("upstream_unavailable", service), failure=True, transient=not answered)
        return _outcome_of(service, out)

    def circuit_states(self) -> dict[str, dict[str, object]]:
        """The circuit breaker state of this client's upstreams (process-wide, see :func:`pso.resilience.circuit_states`)."""
        return {k: v for k, v in resilience.circuit_states().items() if k in self._settings.upstreams}

    def retry_counts(self) -> dict[str, int]:
        """Retries started per upstream of this client (process-wide counter)."""
        return {k: v for k, v in resilience.retry_counts().items() if k in self._settings.upstreams}

    def close(self) -> None:
        for c in self._clients.values():
            c.close()
        self._clients.clear()
