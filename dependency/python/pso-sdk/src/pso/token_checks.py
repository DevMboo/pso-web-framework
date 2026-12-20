"""Opt-in checks of a bearer token that already passed local JWT validation: a revocation list and RFC 7662 introspection.

Both run only after the signature, issuer, audience, expiry and subject were accepted, in this order: revocation list, then
introspection. A rejection is the ordinary invalid-token 401 (:class:`pso.security.AuthenticationFailed` with reason ``invalid``):
the caller never learns why. The reason (``revoked``, ``inactive``, ``introspection_unavailable``) goes to the log only. Tokens and
the client secret are never logged; the introspection cache is keyed by the SHA-256 of the token, never the token itself.

Revocation file (``PSO_JWT_REVOCATION_FILE``), the shared contract ``support/fixtures/contracts/revocation/cases.json``::

    {"jti": ["id", ...], "subjects": [{"sub": "user-1", "issuedBefore": 1766188800 | "2025-12-20T00:00:00Z"}]}

A token is revoked when its ``jti`` is listed (exact comparison), or when its ``sub`` is listed and it has no numeric ``iat`` or
was issued strictly before ``issuedBefore``. The file is re-read when its modification time or size changes (checked at most every
``PSO_JWT_REVOCATION_RELOAD_SECONDS``); an invalid or unreadable replacement is ignored and the last good list keeps applying.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import logging
import os
import ssl
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any, Callable, Mapping
from urllib.parse import quote_plus, urlencode, urlsplit

if TYPE_CHECKING:  # pragma: no cover
    from .settings import IntrospectionSettings, JwtSettings

log = logging.getLogger("pso.security")

MAX_REVOCATION_FILE_BYTES = 4 * 1024 * 1024
MAX_JTI = 100_000
MAX_SUBJECTS = 10_000
MAX_ID_CHARS = 512
MAX_INTROSPECTION_BODY = 64 * 1024


class RevocationListError(ValueError):
    """The revocation document is not valid. The message describes the structure only, never the content."""


class TokenRejected(Exception):
    """Internal: the token is refused. ``reason`` (revoked / inactive / introspection_unavailable) is for logs, not for the caller."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


# ------------------------------------------------------------------------------------------------------------------ revocation list

def _epoch(v: Any, where: str) -> int:
    if isinstance(v, bool):
        raise RevocationListError(f"{where}: issuedBefore must be integer epoch seconds or an RFC 3339 date-time with a zone")
    if isinstance(v, int):
        return v
    if isinstance(v, str):
        try:
            dt = datetime.fromisoformat(v)
        except ValueError:
            dt = None
        if dt is not None and dt.tzinfo is not None:
            return int(dt.timestamp())
    raise RevocationListError(f"{where}: issuedBefore must be integer epoch seconds or an RFC 3339 date-time with a zone")


def _id(v: Any, where: str) -> str:
    if not isinstance(v, str) or not v or len(v) > MAX_ID_CHARS:
        raise RevocationListError(f"{where} must be a non-empty string of at most {MAX_ID_CHARS} characters")
    return v


@dataclass(frozen=True)
class RevocationList:
    jti: frozenset[str] = frozenset()
    subjects: Mapping[str, int] = field(default_factory=dict)  # sub -> issuedBefore (epoch seconds)

    def revoked(self, claims: Mapping[str, Any]) -> bool:
        jti = claims.get("jti")
        if isinstance(jti, str) and jti in self.jti:
            return True
        sub = claims.get("sub")
        cut = self.subjects.get(sub) if isinstance(sub, str) else None
        if cut is None:
            return False
        iat = claims.get("iat")
        if isinstance(iat, bool) or not isinstance(iat, (int, float)):
            return True
        return iat < cut


def parse_revocation(data: bytes | str) -> RevocationList:
    """Validates a revocation document (raises :class:`RevocationListError`)."""
    if isinstance(data, str):
        data = data.encode("utf-8")
    if len(data) > MAX_REVOCATION_FILE_BYTES:
        raise RevocationListError(f"the file is larger than {MAX_REVOCATION_FILE_BYTES // (1024 * 1024)} MiB")
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise RevocationListError("not a JSON document") from None
    if not isinstance(doc, dict):
        raise RevocationListError("must be a JSON object")
    unknown = set(doc) - {"jti", "subjects"}
    if unknown:
        raise RevocationListError('only the keys "jti" and "subjects" are allowed')
    jti_raw = doc.get("jti", [])
    if not isinstance(jti_raw, list):
        raise RevocationListError('"jti" must be a list of strings')
    if len(jti_raw) > MAX_JTI:
        raise RevocationListError(f'"jti" has more than {MAX_JTI} entries')
    jti = frozenset(_id(v, f'"jti"[{i}]') for i, v in enumerate(jti_raw))
    subs_raw = doc.get("subjects", [])
    if not isinstance(subs_raw, list):
        raise RevocationListError('"subjects" must be a list of objects')
    if len(subs_raw) > MAX_SUBJECTS:
        raise RevocationListError(f'"subjects" has more than {MAX_SUBJECTS} entries')
    subjects: dict[str, int] = {}
    for i, s in enumerate(subs_raw):
        where = f'"subjects"[{i}]'
        if not isinstance(s, dict) or set(s) != {"sub", "issuedBefore"}:
            raise RevocationListError(f'{where} must be an object with exactly the keys "sub" and "issuedBefore"')
        sub = _id(s["sub"], f"{where}.sub")
        cut = _epoch(s["issuedBefore"], where)
        subjects[sub] = max(cut, subjects.get(sub, cut))  # the same subject twice: the later cut-off revokes more
    return RevocationList(jti=jti, subjects=subjects)


def read_revocation_file(path: str) -> RevocationList:
    """Reads and validates the file (raises OSError or :class:`RevocationListError`)."""
    with open(path, "rb") as f:
        data = f.read(MAX_REVOCATION_FILE_BYTES + 1)
    return parse_revocation(data)


class RevocationWatcher:
    """The revocation list of a file, reloaded when the file changes. Never fails open and never clears a good list."""

    def __init__(self, path: str, reload_seconds: int = 5, *, clock: Callable[[], float] = time.monotonic) -> None:
        self.path = path
        self.reload_seconds = reload_seconds
        self._clock = clock
        self._lock = threading.Lock()
        self._sig = self._signature()
        self._list = read_revocation_file(path)  # start-up: a missing or invalid file is an error
        self._checked = clock()
        self._warned: tuple[int, int] | None = None

    def _signature(self) -> tuple[int, int] | None:
        try:
            st = os.stat(self.path)
        except OSError:
            return None
        return (st.st_mtime_ns, st.st_size)

    def _maybe_reload(self) -> None:
        now = self._clock()
        if now - self._checked < self.reload_seconds:
            return
        with self._lock:
            if now - self._checked < self.reload_seconds:
                return
            self._checked = now
            sig = self._signature()
            if sig == self._sig:
                return
            try:
                fresh = read_revocation_file(self.path)
            except (OSError, RevocationListError) as ex:
                if sig != self._warned:  # once per version of the broken file
                    self._warned = sig
                    log.warning("the revocation list %s could not be reloaded (%s); the last good list keeps applying", self.path,
                                ex if isinstance(ex, RevocationListError) else type(ex).__name__)
                return
            self._list, self._sig, self._warned = fresh, sig, None
            log.info("the revocation list %s was reloaded (%d jti, %d subjects)", self.path, len(fresh.jti), len(fresh.subjects))

    @property
    def current(self) -> RevocationList:
        self._maybe_reload()
        return self._list

    def check(self, claims: Mapping[str, Any]) -> None:
        if self.current.revoked(claims):
            raise TokenRejected("revoked")


# ------------------------------------------------------------------------------------------------------------------ introspection

class IntrospectionFailure(Exception):
    """The endpoint gave no usable answer (timeout, connection, TLS, redirect, status, body). Never cached."""


def basic_credentials(client_id: str, client_secret: str) -> str:
    """RFC 6749 2.3.1: both parts form-urlencoded before the Basic encoding."""
    raw = f"{quote_plus(client_id, safe='')}:{quote_plus(client_secret, safe='')}"
    return "Basic " + base64.b64encode(raw.encode("utf-8")).decode("ascii")


def _number(v: Any) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


class Introspector:
    """RFC 7662 token introspection with a bounded cache. ``clock`` is wall-clock epoch seconds (it is compared with ``exp``)."""

    def __init__(self, cfg: IntrospectionSettings, *, clock: Callable[[], float] = time.time) -> None:
        self.cfg = cfg
        self._clock = clock
        self._cache: OrderedDict[str, tuple[float, bool]] = OrderedDict()
        self._lock = threading.Lock()
        self._auth = basic_credentials(cfg.client_id, cfg.client_secret)
        u = urlsplit(cfg.uri)
        self._https = u.scheme == "https"
        self._host = u.hostname or ""
        self._port = u.port or (443 if self._https else 80)
        self._path = (u.path or "/") + (f"?{u.query}" if u.query else "")
        self._ssl = (ssl.create_default_context(cafile=cfg.ca_file) if cfg.ca_file else ssl.create_default_context()) if self._https else None

    # cache -------------------------------------------------------------------------------------------------------------------------
    def cache_ttl(self, active: bool, token_exp: Any, response_exp: Any = None, now: float | None = None) -> float:
        """How long a result may be served: never beyond the token's own ``exp`` (nor the response's ``exp`` for an active one)."""
        now = self._clock() if now is None else now
        ttl = float(self.cfg.cache_ttl_seconds if active else self.cfg.negative_cache_ttl_seconds)
        exp = _number(token_exp)
        ttl = min(ttl, exp - now) if exp is not None else min(ttl, 0.0)  # no usable exp: nothing is cached
        rexp = _number(response_exp)
        if active and rexp is not None:
            ttl = min(ttl, rexp - now)
        return ttl

    def _cached(self, key: str, now: float) -> bool | None:
        with self._lock:
            hit = self._cache.get(key)
            if hit is None:
                return None
            if hit[0] <= now:
                del self._cache[key]
                return None
            return hit[1]

    def _store(self, key: str, active: bool, ttl: float, now: float) -> None:
        if ttl <= 0:
            return
        with self._lock:
            self._cache.pop(key, None)
            if len(self._cache) >= self.cfg.cache_max_entries:
                for k in [k for k, (until, _) in self._cache.items() if until <= now]:
                    del self._cache[k]
                while len(self._cache) >= self.cfg.cache_max_entries:
                    self._cache.popitem(last=False)
            self._cache[key] = (now + ttl, active)

    @property
    def cache_size(self) -> int:
        return len(self._cache)

    # request -----------------------------------------------------------------------------------------------------------------------
    def _exchange(self, token: str, timeout: float) -> tuple[int, bytes]:
        from .security import address_refused  # the JWKS address policy (security imports settings, which imports this module)

        if address_refused(self.cfg.uri, self.cfg.private_hosts):
            raise IntrospectionFailure("the endpoint is, or resolves to, a private, link-local, metadata or otherwise blocked address")
        conn: http.client.HTTPConnection = (http.client.HTTPSConnection(self._host, self._port, timeout=timeout, context=self._ssl) if self._https
                                            else http.client.HTTPConnection(self._host, self._port, timeout=timeout))
        try:
            body = urlencode({"token": token, "token_type_hint": "access_token"})
            conn.request("POST", self._path, body=body, headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json",
                                                                  "Authorization": self._auth})
            res = conn.getresponse()  # http.client never follows a redirect: a 3xx is a non-200 status, i.e. a failure
            data = res.read(MAX_INTROSPECTION_BODY + 1)
            return res.status, data
        finally:
            conn.close()

    def _call(self, token: str) -> tuple[int, bytes]:
        """The whole exchange (connect, request, response) is bounded by the configured timeout."""
        timeout = self.cfg.timeout_ms / 1000
        out: dict[str, Any] = {}

        def run() -> None:
            try:
                out["result"] = self._exchange(token, timeout)
            except BaseException as ex:  # noqa: BLE001 - reported to the waiting caller
                out["error"] = ex

        t = threading.Thread(target=run, name="pso-introspection", daemon=True)
        t.start()
        t.join(timeout)
        if t.is_alive() or ("result" not in out and "error" not in out):
            raise IntrospectionFailure("timeout")
        if "error" in out:
            ex = out["error"]
            raise IntrospectionFailure(ex.args[0] if isinstance(ex, IntrospectionFailure) else type(ex).__name__)
        return out["result"]  # type: ignore[no-any-return]

    def introspect(self, token: str, claims: Mapping[str, Any]) -> tuple[bool, Any]:
        """(active, response exp). Raises :class:`IntrospectionFailure` when there is no valid answer."""
        status, data = self._call(token)
        if status != 200:
            raise IntrospectionFailure(f"HTTP {status}")
        if len(data) > MAX_INTROSPECTION_BODY:
            raise IntrospectionFailure("the response is larger than 64 KiB")
        try:
            doc = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            raise IntrospectionFailure("the response is not JSON") from None
        if not isinstance(doc, dict) or not isinstance(doc.get("active"), bool):
            raise IntrospectionFailure('the response has no boolean "active"')
        active: bool = doc["active"]
        sub = doc.get("sub")
        if active and isinstance(sub, str) and sub != claims.get("sub"):
            log.warning("token introspection answered for another subject: the token is treated as inactive")
            active = False
        return active, doc.get("exp")

    def check(self, token: str, claims: Mapping[str, Any]) -> None:
        key = hashlib.sha256(token.encode("utf-8")).hexdigest()
        now = self._clock()
        hit = self._cached(key, now)
        if hit is True:
            return
        if hit is False:
            raise TokenRejected("inactive")
        try:
            active, response_exp = self.introspect(token, claims)
        except IntrospectionFailure as ex:
            if self.cfg.on_failure == "open":
                log.warning("token introspection failed (%s); PSO_JWT_INTROSPECTION_ON_FAILURE=open accepts the locally validated token", ex)
                return
            log.warning("token introspection failed (%s); the token is refused (PSO_JWT_INTROSPECTION_ON_FAILURE=closed)", ex)
            raise TokenRejected("introspection_unavailable") from None
        now = self._clock()
        self._store(key, active, self.cache_ttl(active, claims.get("exp"), response_exp, now), now)
        if not active:
            raise TokenRejected("inactive")


class TokenChecks:
    """The configured checks, in order. Empty when neither is configured."""

    def __init__(self, revocation: RevocationWatcher | None = None, introspection: Introspector | None = None) -> None:
        self.revocation = revocation
        self.introspection = introspection

    @classmethod
    def from_settings(cls, cfg: JwtSettings) -> TokenChecks:
        rev = RevocationWatcher(cfg.revocation_file, cfg.revocation_reload_seconds) if cfg.revocation_file else None
        intro = Introspector(cfg.introspection) if cfg.introspection is not None else None
        return cls(rev, intro)

    @property
    def enabled(self) -> bool:
        return self.revocation is not None or self.introspection is not None

    def check(self, token: str, claims: Mapping[str, Any]) -> None:
        """Raises :class:`TokenRejected`. The reason is logged here (without the token); the caller answers a plain 401."""
        try:
            if self.revocation is not None:
                self.revocation.check(claims)
            if self.introspection is not None:
                self.introspection.check(token, claims)
        except TokenRejected as ex:
            log.info("bearer token refused: %s", ex.reason, extra={"pso_auth_reason": ex.reason})
            raise
