"""Bearer token validation and the authorization decision, with the rules of the TypeScript orchestrator and the Spring starter.

* asymmetric algorithms only, from an explicit allow-list (``none`` and HMAC tokens never pass);
* issuer (exact, a trailing slash is a different issuer), audience (a string or a list that contains ours), expiry and not-before
  with a bounded clock skew; ``exp`` and a non-empty ``sub`` are required; tokens over 8 KiB are refused unparsed;
* scopes are the union of ``scope`` and ``scp`` (space separated or lists); roles come from the claim ``roles_claim`` names
  (a dotted path such as ``realm_access.roles``);
* keys come from the JWKS endpoint only: https (http on loopback in development), no redirects, bounded time, a private
  certificate authority when configured, and an endpoint on a private network only when approved by exact ``host:port``;
* then, when configured, the revocation list and RFC 7662 introspection (:mod:`pso.token_checks`); a rejection is the same
  ``invalid`` failure (401) as any other bad token.

Cryptography is PyJWT / ``cryptography``; nothing here implements a primitive.
"""

from __future__ import annotations

import ipaddress
import json
import re
import socket
import ssl
import threading
import time
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping
from urllib.parse import urlsplit

import jwt as pyjwt
from jwt import PyJWK

from .settings import JwtSettings
from .token_checks import TokenChecks, TokenRejected

MAX_TOKEN_BYTES = 8192
_NAME_OK = re.compile(r"^[A-Za-z0-9:._/-]{1,100}$")


@dataclass(frozen=True)
class Principal:
    subject: str
    issuer: str
    audiences: tuple[str, ...]
    scopes: frozenset[str]
    roles: frozenset[str]
    expires_at: float
    claims: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    def has_scope(self, s: str) -> bool:
        return s in self.scopes

    def has_role(self, r: str) -> bool:
        return r in self.roles


class AuthenticationFailed(Exception):
    """``reason`` is one of: missing, malformed, token_too_large, expired, invalid (never more detail to the caller)."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def allowed(principal: Principal | None, scopes: Iterable[str] = (), roles: Iterable[str] = ()) -> bool:
    """All listed scopes AND, when roles are listed, at least one of them. An empty requirement allows any authenticated caller."""
    if principal is None:
        return False
    rs = list(roles)
    return all(principal.has_scope(s) for s in scopes) and (not rs or any(principal.has_role(r) for r in rs))


def _words(v: Any) -> list[str]:
    if isinstance(v, str):
        return [x for x in v.replace(",", " ").split() if x]
    if isinstance(v, list):
        return [x for x in v if isinstance(x, str)]
    return []


def roles_of(claims: Mapping[str, Any], path: str) -> list[str]:
    cur: Any = claims
    for part in path.split("."):
        if not isinstance(cur, Mapping):
            return []
        cur = cur.get(part)
    return [r for r in _words(cur) if _NAME_OK.fullmatch(r)]


def _blocked(addr: str) -> bool:
    """Private, link-local (incl. the cloud metadata address), shared, reserved, multicast, unspecified. Loopback is allowed."""
    ip = ipaddress.ip_address(addr)
    if ip.is_loopback:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        return _blocked(str(ip.ipv4_mapped))
    if isinstance(ip, ipaddress.IPv6Address) and ip in ipaddress.ip_network("64:ff9b::/96"):
        return _blocked(str(ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)))
    return ip.is_private or ip.is_link_local or ip.is_multicast or ip.is_reserved or ip.is_unspecified or ip in ipaddress.ip_network("100.64.0.0/10") \
        or (isinstance(ip, ipaddress.IPv4Address) and (ip in ipaddress.ip_network("198.18.0.0/15") or ip in ipaddress.ip_network("192.0.0.0/24") or int(ip) >> 24 == 0 or int(ip) >> 28 >= 14))


def address_refused(uri: str, private_hosts: Iterable[str]) -> bool:
    """True when the endpoint's host is, or resolves to, a blocked address and its https ``host:port`` is not approved. A name that does
    not resolve is not a refusal (the connection fails on its own). Shared by the JWKS client and token introspection."""
    u = urlsplit(uri)
    port = u.port or (443 if u.scheme == "https" else 80)
    if u.scheme == "https" and f"{(u.hostname or '').lower()}:{port}" in set(private_hosts):
        return False
    try:
        infos = socket.getaddrinfo(u.hostname, port, proto=socket.IPPROTO_TCP)
    except socket.gaierror:
        return False
    return any(_blocked(str(info[4][0])) for info in infos)


def jwks_refusal(uri: str, private_hosts: Iterable[str]) -> str | None:
    """Why the JWKS endpoint may not be contacted (None = it may). A name that does not resolve is not a refusal."""
    if address_refused(uri, private_hosts):
        return ("the JWKS host is, or resolves to, a private, link-local, metadata or otherwise blocked address (an identity provider on a "
                "private network must be approved explicitly: PSO_JWT_JWKS_PRIVATE_HOSTS = host:port of the JWKS URI)")
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:  # noqa: D102
        return None


class JwksCache:
    """The keys of the identity provider: fetched on first use, refreshed on an unknown key id (at most every 30 s) and every hour."""

    def __init__(self, cfg: JwtSettings, *, fetch: Any = None) -> None:
        self._cfg = cfg
        self._keys: dict[str, PyJWK] = {}
        self._loaded_at = 0.0
        self._last_try = 0.0
        self._lock = threading.Lock()
        self._fetch = fetch or self._http_fetch

    def _http_fetch(self) -> dict[str, Any]:
        why = jwks_refusal(self._cfg.jwks_uri, self._cfg.private_hosts)
        if why:
            raise OSError(f"the JWKS request was refused: {why}")
        ctx = ssl.create_default_context(cafile=self._cfg.ca_file) if self._cfg.ca_file else ssl.create_default_context()
        opener = urllib.request.build_opener(_NoRedirect(), urllib.request.HTTPSHandler(context=ctx))
        req = urllib.request.Request(self._cfg.jwks_uri, headers={"Accept": "application/json"})
        with opener.open(req, timeout=5) as res:  # noqa: S310 - the scheme is validated by the settings (https / loopback http)
            if res.status != 200:
                raise OSError(f"JWKS answered HTTP {res.status}")
            data = res.read(512 * 1024 + 1)
            if len(data) > 512 * 1024:
                raise OSError("JWKS document is unreasonably large")
            return json.loads(data)

    def load(self, doc: Mapping[str, Any]) -> None:
        keys: dict[str, PyJWK] = {}
        for k in doc.get("keys", []):
            if not isinstance(k, dict) or k.get("use", "sig") != "sig" or "kid" not in k:
                continue
            try:
                keys[str(k["kid"])] = PyJWK(k)
            except (pyjwt.PyJWKError, pyjwt.InvalidKeyError, ValueError, TypeError):
                continue  # an algorithm or key type this service does not accept is simply not usable
        self._keys = keys
        self._loaded_at = time.monotonic()

    def key(self, kid: str) -> PyJWK | None:
        k = self._keys.get(kid)
        stale = time.monotonic() - self._loaded_at > 3600
        if k is not None and not stale:
            return k
        with self._lock:
            now = time.monotonic()
            if now - self._last_try >= 30 or not self._keys:
                self._last_try = now
                try:
                    self.load(self._fetch())
                except (OSError, ValueError):
                    pass  # the token fails as "invalid"; the next unknown key id retries after the back-off
        return self._keys.get(kid)


class JwtVerifier:
    """Validates bearer tokens. Without configuration every token is rejected (the fail-closed default for local work)."""

    def __init__(self, cfg: JwtSettings, jwks: JwksCache | None = None, *, checks: TokenChecks | None = None) -> None:
        self.cfg = cfg
        self.jwks = jwks or (JwksCache(cfg) if cfg.configured else None)
        # the opt-in revocation list and introspection (PSO_JWT_REVOCATION_* / PSO_JWT_INTROSPECTION_*), after local validation
        self.checks = checks if checks is not None else TokenChecks.from_settings(cfg)

    def verify_header(self, authorization: str | None) -> Principal:
        if not authorization:
            raise AuthenticationFailed("missing")
        if len(authorization.encode("utf-8")) > MAX_TOKEN_BYTES + 7:
            raise AuthenticationFailed("token_too_large")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token or " " in token.strip():
            raise AuthenticationFailed("malformed")
        return self.verify(token.strip())

    def verify(self, token: str) -> Principal:
        if self.jwks is None:
            raise AuthenticationFailed("invalid")
        try:
            header = pyjwt.get_unverified_header(token)
        except pyjwt.PyJWTError:
            raise AuthenticationFailed("malformed") from None
        alg, kid = header.get("alg"), header.get("kid")
        if alg not in self.cfg.algorithms or not isinstance(kid, str):
            raise AuthenticationFailed("invalid")
        key = self.jwks.key(kid)
        if key is None:
            raise AuthenticationFailed("invalid")
        try:
            claims = pyjwt.decode(token, key=key.key, algorithms=[alg], audience=self.cfg.audience, issuer=self.cfg.issuer, leeway=self.cfg.clock_skew_seconds,
                                  options={"require": ["exp", "iss", "aud", "sub"], "verify_signature": True, "verify_exp": True, "verify_nbf": True,
                                           "verify_iat": False, "verify_aud": True, "verify_iss": True, "verify_sub": True, "strict_aud": False})
        except pyjwt.ExpiredSignatureError:
            raise AuthenticationFailed("expired") from None
        except pyjwt.PyJWTError:
            raise AuthenticationFailed("invalid") from None
        sub = claims.get("sub")
        if not isinstance(sub, str) or not sub.strip():
            raise AuthenticationFailed("invalid")
        if self.checks.enabled:
            try:
                self.checks.check(token, claims)
            except TokenRejected:
                raise AuthenticationFailed("invalid") from None  # the same 401 as any invalid token: the reason is only logged
        aud = claims.get("aud")
        auds = tuple(aud) if isinstance(aud, list) else (str(aud),)
        scopes = frozenset(_words(claims.get("scope")) + _words(claims.get("scp")))
        return Principal(subject=sub, issuer=str(claims.get("iss")), audiences=auds, scopes=scopes, roles=frozenset(roles_of(claims, self.cfg.roles_claim)),
                         expires_at=float(claims.get("exp", 0)), claims=claims)
