"""Service credentials for outbound calls: OAuth 2.0 client credentials (RFC 6749 4.4) and token exchange (RFC 8693).

An upstream with ``PSO_UPSTREAM_<NAME>_AUTH=client-credentials`` receives ``Authorization: Bearer <service token>`` on every call; one
with ``token-exchange`` receives the token the identity provider issued in exchange for the caller's token (the caller's own token is
never sent to either). The token endpoint is ``PSO_OAUTH_TOKEN_URI`` with the service's own client (``PSO_OAUTH_CLIENT_*``).

* the request: ``POST`` form-urlencoded, ``Accept: application/json``, redirects never followed, the whole exchange bounded by
  ``PSO_OAUTH_TIMEOUT_MS``, the response read up to 64 KiB, the endpoint address checked with the JWKS / introspection policy;
* tokens are cached under the SHA-256 of (grant, scope, audience, resource[, subject token]) until ``expires_in`` minus
  ``PSO_OAUTH_REFRESH_SKEW_SECONDS`` (an exchanged token never beyond the subject token's ``exp``); an expired token is never served;
  concurrent calls for the same key share one request (a thread "flight" for the synchronous path, a task for the asynchronous one);
  failures are not cached;
* a failure is a :class:`TokenFailure` with a stable ``code`` (timeout, network, tls, redirect, status_<n>, invalid_response,
  token_type, too_large, blocked_address, dns) and, when the endpoint answered one, its ``oauth_error``. Neither the secret, the
  Basic header nor any token is ever logged or put in an exception.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import http.client
import json
import math
import re
import socket
import ssl
import threading
import time
from collections import OrderedDict
from typing import TYPE_CHECKING, Any, Callable
from urllib.parse import urlencode, urlsplit

from .token_checks import basic_credentials

if TYPE_CHECKING:  # pragma: no cover
    from .settings import OAuthClientSettings, Upstream

CLIENT_CREDENTIALS = "client_credentials"
TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange"
ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token"
MAX_TOKEN_RESPONSE = 64 * 1024
MAX_ACCESS_TOKEN_CHARS = 16_384
DEFAULT_LIFETIME_SECONDS = 60
_OAUTH_ERROR = re.compile(r"[A-Za-z0-9_.-]{1,64}")
_TOKEN_CHARS = re.compile(r"[\x21-\x7e]+")  # visible ASCII: no whitespace, no control characters


class TokenFailure(Exception):
    """No usable token. ``code`` is stable (logs, metrics); ``oauth_error`` is the endpoint's ``error`` when it is a safe code."""

    def __init__(self, code: str, oauth_error: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.oauth_error = oauth_error


def _subject_exp(token: str) -> float | None:
    """The ``exp`` of a JWT subject token, decoded without verification (the inbound authentication verified it)."""
    parts = token.split(".")
    if len(parts) != 3:
        return None
    try:
        payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except (ValueError, UnicodeDecodeError):
        return None
    exp = payload.get("exp") if isinstance(payload, dict) else None
    return float(exp) if isinstance(exp, (int, float)) and not isinstance(exp, bool) else None


class _Flight:
    """One in-flight synchronous token request shared by every thread that needs the same key."""

    def __init__(self) -> None:
        self.done = threading.Event()
        self.token: str | None = None
        self.error: BaseException | None = None


class ServiceTokens:
    """The service's token client. ``clock`` is epoch seconds (compared with the subject token's ``exp``)."""

    def __init__(self, cfg: OAuthClientSettings, *, clock: Callable[[], float] = time.time) -> None:
        self.cfg = cfg
        self._clock = clock
        self._cache: OrderedDict[str, tuple[float, str]] = OrderedDict()  # key -> (served until, token)
        self._lock = threading.Lock()
        self._flights: dict[str, _Flight] = {}
        self._tasks: dict[str, asyncio.Task[str]] = {}
        self.requests = 0  # token requests sent (diagnostics, tests)
        u = urlsplit(cfg.token_uri)
        self._https = u.scheme == "https"
        self._host = u.hostname or ""
        self._port = u.port or (443 if self._https else 80)
        self._path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        self._ssl = (ssl.create_default_context(cafile=cfg.ca_file) if cfg.ca_file else ssl.create_default_context()) if self._https else None
        # address_refused compares "host:port" with the URL's bare host; an approved IPv6 literal is written "[addr]:port"
        self._approved = tuple(cfg.private_hosts) + tuple(re.sub(r"^\[(.*)\](:\d+)$", r"\1\2", h) for h in cfg.private_hosts if h.startswith("["))

    # public ------------------------------------------------------------------------------------------------------------------------
    def token_for(self, upstream: Upstream, subject_token: str | None = None) -> str:
        """The token to send to ``upstream`` (synchronous). Raises :class:`TokenFailure`."""
        key, form, cap = self._request_for(upstream, subject_token)
        hit = self._cached(key)
        if hit is not None:
            return hit
        with self._lock:
            flight = self._flights.get(key)
            leader = flight is None
            if leader:
                flight = self._flights[key] = _Flight()
        assert flight is not None
        if not leader:
            if not flight.done.wait(self.cfg.timeout_ms / 1000 + 1):
                raise TokenFailure("timeout")
            if flight.error is not None:
                raise flight.error
            assert flight.token is not None
            return flight.token
        try:
            hit = self._cached(key)  # a flight that finished between the first look and becoming the leader
            flight.token = hit if hit is not None else self._obtain(key, form, cap)
            return flight.token
        except BaseException as ex:
            flight.error = ex
            raise
        finally:
            with self._lock:
                self._flights.pop(key, None)
            flight.done.set()

    async def atoken_for(self, upstream: Upstream, subject_token: str | None = None) -> str:
        """The token to send to ``upstream`` (asynchronous; the request runs in a worker thread). Raises :class:`TokenFailure`."""
        key, form, cap = self._request_for(upstream, subject_token)
        hit = self._cached(key)
        if hit is not None:
            return hit
        loop = asyncio.get_running_loop()
        task = self._tasks.get(key)
        if task is None or task.get_loop() is not loop:
            task = loop.create_task(asyncio.to_thread(self._obtain, key, form, cap))
            self._tasks[key] = task

            def finished(t: asyncio.Task[str], key: str = key) -> None:
                if self._tasks.get(key) is t:
                    del self._tasks[key]
                if not t.cancelled():
                    t.exception()  # retrieved: every waiter may have been cancelled

            task.add_done_callback(finished)
        return await asyncio.shield(task)

    @property
    def cache_size(self) -> int:
        return len(self._cache)

    # request shape -----------------------------------------------------------------------------------------------------------------
    def _request_for(self, u: Upstream, subject: str | None) -> tuple[str, dict[str, str], float | None]:
        exchange = u.auth == "token-exchange"
        if exchange and not subject:
            raise ValueError("token exchange needs the caller's token")
        grant = TOKEN_EXCHANGE if exchange else CLIENT_CREDENTIALS
        form: dict[str, str] = {"grant_type": grant}
        if exchange:
            form["subject_token"] = subject or ""
            form["subject_token_type"] = ACCESS_TOKEN_TYPE
        for name, value in (("audience", u.auth_audience), ("resource", u.auth_resource), ("scope", u.auth_scope)):
            if value:
                form[name] = value
        canonical = json.dumps([grant, u.auth_scope or "", u.auth_audience or "", u.auth_resource or "", subject if exchange else ""],
                               separators=(",", ":"))
        key = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        return key, form, _subject_exp(subject or "") if exchange else None

    # cache -------------------------------------------------------------------------------------------------------------------------
    def _cached(self, key: str) -> str | None:
        now = self._clock()
        with self._lock:
            hit = self._cache.get(key)
            if hit is None:
                return None
            if now >= hit[0]:
                del self._cache[key]  # never served stale
                return None
            return hit[1]

    def _store(self, key: str, token: str, lifetime: float, now: float) -> None:
        skew = self.cfg.refresh_skew_seconds
        if lifetime <= skew:
            return  # used for this call only
        with self._lock:
            self._cache.pop(key, None)
            if len(self._cache) >= self.cfg.cache_max_entries:
                for k in [k for k, (until, _) in self._cache.items() if until <= now]:
                    del self._cache[k]
                while len(self._cache) >= self.cfg.cache_max_entries:
                    self._cache.popitem(last=False)
            self._cache[key] = (now + lifetime - skew, token)

    def _obtain(self, key: str, form: dict[str, str], cap: float | None) -> str:
        now = self._clock()
        token, expires_in = self._call(form)
        lifetime = float(expires_in)
        if cap is not None:
            lifetime = min(lifetime, cap - now)
        self._store(key, token, lifetime, now)
        return token

    # endpoint ----------------------------------------------------------------------------------------------------------------------
    def _exchange(self, form: dict[str, str], timeout: float) -> tuple[int, bytes]:
        from .security import address_refused  # the JWKS / introspection address policy (security imports settings)

        if address_refused(self.cfg.token_uri, self._approved):
            raise TokenFailure("blocked_address")
        body = dict(form)
        headers = {"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"}
        if self.cfg.auth_method == "client_secret_post":
            body["client_id"] = self.cfg.client_id
            body["client_secret"] = self.cfg.client_secret
        else:
            headers["Authorization"] = basic_credentials(self.cfg.client_id, self.cfg.client_secret)
        conn: http.client.HTTPConnection = (http.client.HTTPSConnection(self._host, self._port, timeout=timeout, context=self._ssl) if self._https
                                            else http.client.HTTPConnection(self._host, self._port, timeout=timeout))
        try:
            try:
                conn.request("POST", self._path, body=urlencode(body), headers=headers)  # urlencode: quote_plus, space as +
                res = conn.getresponse()  # http.client never follows a redirect
                return res.status, res.read(MAX_TOKEN_RESPONSE + 1)
            except socket.gaierror:
                raise TokenFailure("dns") from None
            except (ssl.SSLError, ssl.CertificateError):
                raise TokenFailure("tls") from None
            except (TimeoutError, socket.timeout):
                raise TokenFailure("timeout") from None
            except (OSError, http.client.HTTPException):
                raise TokenFailure("network") from None
        finally:
            conn.close()

    def _bounded(self, form: dict[str, str]) -> tuple[int, bytes]:
        """The whole exchange (connect, request, response) is bounded by PSO_OAUTH_TIMEOUT_MS."""
        timeout = self.cfg.timeout_ms / 1000
        out: dict[str, Any] = {}

        def run() -> None:
            try:
                out["result"] = self._exchange(form, timeout)
            except BaseException as ex:  # noqa: BLE001 - reported to the waiting caller
                out["error"] = ex

        t = threading.Thread(target=run, name="pso-service-token", daemon=True)
        t.start()
        t.join(timeout)
        if t.is_alive() or ("result" not in out and "error" not in out):
            raise TokenFailure("timeout")
        if "error" in out:
            ex = out["error"]
            raise ex if isinstance(ex, TokenFailure) else TokenFailure("network")
        return out["result"]  # type: ignore[no-any-return]

    def _call(self, form: dict[str, str]) -> tuple[str, float]:
        """(access token, expires_in seconds). Raises :class:`TokenFailure`."""
        self.requests += 1
        status, data = self._bounded(form)
        if status != 200:
            if 300 <= status < 400:
                raise TokenFailure("redirect")
            oauth_error = None
            try:
                doc = json.loads(data[:MAX_TOKEN_RESPONSE].decode("utf-8"))
                err = doc.get("error") if isinstance(doc, dict) else None
                if isinstance(err, str) and _OAUTH_ERROR.fullmatch(err):
                    oauth_error = err
            except (UnicodeDecodeError, ValueError):
                pass
            raise TokenFailure(f"status_{status}", oauth_error)
        if len(data) > MAX_TOKEN_RESPONSE:
            raise TokenFailure("too_large")
        try:
            doc = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise TokenFailure("invalid_response") from None
        if not isinstance(doc, dict):
            raise TokenFailure("invalid_response")
        token = doc.get("access_token")
        if not isinstance(token, str) or not token or len(token) > MAX_ACCESS_TOKEN_CHARS or not _TOKEN_CHARS.fullmatch(token):
            raise TokenFailure("invalid_response")
        token_type = doc.get("token_type")
        if not isinstance(token_type, str) or token_type.lower() != "bearer":
            raise TokenFailure("token_type")
        expires_in = doc.get("expires_in", DEFAULT_LIFETIME_SECONDS)
        if expires_in is None:
            expires_in = DEFAULT_LIFETIME_SECONDS
        if isinstance(expires_in, bool) or not isinstance(expires_in, (int, float)) or not math.isfinite(expires_in) or expires_in <= 0:
            raise TokenFailure("invalid_response")
        return token, float(expires_in)
