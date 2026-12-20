"""The PSO service configuration, read from the environment the PSO infrastructure engine provides.

These are the same variables for every runtime (the Spring starter maps them onto ``pso.*`` properties):

==================================================  ============================================================================================
Variable                                            Meaning
==================================================  ============================================================================================
PSO_SERVICE_NAME                                    the service name (Dispatch source, default consumer group, logs)
PSO_ENV                                             ``development`` (default) or ``production``; production refuses unsafe settings
PORT / HOST                                         where the service listens
PSO_SERVICE_PREFIX                                  the endpoint prefix the service applies itself (``/billing``); ``/`` = none
PSO_TLS_CERT_FILE / _KEY_FILE                       inbound TLS (PEM); PSO_TLS_CLIENT_CA_FILE + PSO_TLS_CLIENT_AUTH=require for mutual TLS
PSO_JWT_ISSUER / _AUDIENCE                          required claims of every bearer token
PSO_JWT_JWKS_URI                                    where the signing keys come from (https, or http on loopback in development)
PSO_JWT_ALGORITHMS                                  asymmetric algorithms accepted (default ES256,RS256)
PSO_JWT_JWKS_CA_FILE                                private certificate authority of the identity provider
PSO_JWT_JWKS_PRIVATE_HOSTS                          host:port approvals for a JWKS endpoint on a private network
PSO_JWT_ROLES_CLAIM                                 dotted claim path of the roles (default ``roles``)
PSO_JWT_REVOCATION_FILE                             JSON revocation list (``jti`` / ``subjects`` + ``issuedBefore``); must be valid at start-up
PSO_JWT_REVOCATION_RELOAD_SECONDS                   how often the file is checked for changes (default 5; 1..300)
PSO_JWT_INTROSPECTION_URI                           RFC 7662 endpoint (https; http only on loopback outside production); enables introspection
PSO_JWT_INTROSPECTION_CLIENT_ID                     the client of the introspection request (required with the URI)
PSO_JWT_INTROSPECTION_CLIENT_SECRET                 its secret, or _CLIENT_SECRET_FILE (a file holding it); exactly one of the two
PSO_JWT_INTROSPECTION_TIMEOUT_MS                    whole request (default 2000; 100..10000)
PSO_JWT_INTROSPECTION_CACHE_*                       TTL_SECONDS (default 60; 0..3600), MAX_ENTRIES (default 10000; 1..100000); never beyond the token's exp
PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS    inactive answers (default 300; 0..3600)
PSO_JWT_INTROSPECTION_ON_FAILURE                    ``closed`` (default: no answer = 401) or ``open`` (accept the locally validated token)
PSO_JWT_INTROSPECTION_CA_FILE                       private certificate authority of the endpoint
PSO_JWT_INTROSPECTION_PRIVATE_HOSTS                 host:port approvals for an endpoint on a private network
PSO_DB_HOST/_PORT/_NAME/_USER                       PostgreSQL connection; the password comes from PSO_DB_PASSWORD (a mounted secret file)
PSO_DISPATCH_*                                      Dispatch: ENABLED, PROVIDER, REDIS_URL, RABBITMQ_URL, KAFKA_BROKERS, TRUST_MODE, SIGNING_KEY, ...
PSO_UPSTREAM_<NAME>                                 host:port of another service (+ _TLS, _TLS_CA_FILE, _TLS_CERT_FILE, _TLS_KEY_FILE, _PREFIX)
PSO_UPSTREAM_<NAME>_AUTH                            service credentials: ``none`` (default), ``client-credentials`` or ``token-exchange``
PSO_UPSTREAM_<NAME>_AUTH_SCOPE / _AUDIENCE          the token request's scope (space-separated) and audience (only with _AUTH)
PSO_UPSTREAM_<NAME>_AUTH_RESOURCE                   the token request's RFC 8707 resource (absolute URI, no fragment; only with _AUTH)
PSO_UPSTREAM_<NAME>_RETRY_*                         MAX_ATTEMPTS (default 2; 1..5), BACKOFF_MS (100; 1..60000), MAX_BACKOFF_MS (2000; >= BACKOFF_MS,
                                                    <= 60000), NON_IDEMPOTENT (false: POST/PATCH retried only with true + Idempotency-Key)
PSO_UPSTREAM_<NAME>_CIRCUIT_*                       BREAKER (default false), FAILURE_THRESHOLD (5; 1..1000), OPEN_MS (30000; 100..3600000),
                                                    HALF_OPEN_PROBES (1; 1..100): the circuit breaker of the upstream (pso.http)
PSO_OAUTH_TOKEN_URI                                 the token endpoint of the service credentials (https; http only on loopback outside production)
PSO_OAUTH_CLIENT_ID                                 the service's client at the identity provider (required with an _AUTH upstream)
PSO_OAUTH_CLIENT_SECRET                             its secret, or _CLIENT_SECRET_FILE (a file holding it); exactly one of the two
PSO_OAUTH_AUTH_METHOD                               ``client_secret_basic`` (default) or ``client_secret_post``
PSO_OAUTH_TIMEOUT_MS                                whole token request (default 3000; 100..30000)
PSO_OAUTH_REFRESH_SKEW_SECONDS                      a cached token is renewed this long before it expires (default 30; 0..300)
PSO_OAUTH_CACHE_MAX_ENTRIES                         cached tokens (default 1000; 1..100000)
PSO_OAUTH_CA_FILE / _PRIVATE_HOSTS                  private certificate authority; host:port approvals for an endpoint on a private network
PSO_SECRET_FILES                                    secret names (``DB_PASSWORD``): /run/secrets/<NAME> is read into the variable <NAME>
PSO_LOG_LEVEL / PSO_LOG_FORMAT                      ``info`` / ``json`` (``text`` for a terminal)
PSO_RATE_LIMIT_*                                    ENABLED, LIMIT, WINDOW_SECONDS, BURST, TRUSTED_PROXIES
==================================================  ============================================================================================

Secrets never come from a configuration file. Every problem is reported together when the service starts.
"""

from __future__ import annotations

import ipaddress
import os
import re
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Mapping
from urllib.parse import urlsplit

from .errors import ConfigurationError
from .token_checks import RevocationListError, read_revocation_file
from .trust import TRUST_MODES, DispatchTrust, TrustMode, load_trust_keys

ASYMMETRIC = ("RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512")
PROVIDERS = ("redis", "rabbitmq", "kafka", "memory")
_HOST_PORT = re.compile(r"^(\[[0-9a-f:]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\d{1,5}$")
_SECRET_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


@dataclass(frozen=True)
class TlsSettings:
    cert_file: str | None = None
    key_file: str | None = None
    client_ca_file: str | None = None
    require_client_certificate: bool = False

    @property
    def enabled(self) -> bool:
        return bool(self.cert_file and self.key_file)


@dataclass(frozen=True)
class IntrospectionSettings:
    uri: str
    client_id: str
    client_secret: str = field(default="", repr=False)
    timeout_ms: int = 2000
    cache_ttl_seconds: int = 60
    negative_cache_ttl_seconds: int = 300
    cache_max_entries: int = 10_000
    on_failure: str = "closed"
    ca_file: str | None = None
    private_hosts: tuple[str, ...] = ()


@dataclass(frozen=True)
class OAuthClientSettings:
    """PSO_OAUTH_*: the service's own client at the identity provider (outbound service credentials, pso.service_tokens)."""

    token_uri: str
    client_id: str
    client_secret: str = field(default="", repr=False)
    auth_method: str = "client_secret_basic"
    timeout_ms: int = 3000
    refresh_skew_seconds: int = 30
    cache_max_entries: int = 1000
    ca_file: str | None = None
    private_hosts: tuple[str, ...] = ()

    def diagnostics(self) -> dict[str, object]:
        """What may be shown: the endpoint host and path, the client id; the secret only as ``(set)``."""
        u = urlsplit(self.token_uri)
        return {"tokenEndpoint": f"{u.hostname}{u.path}", "clientId": self.client_id, "clientSecret": "(set)" if self.client_secret else "(missing)",
                "authMethod": self.auth_method}


@dataclass(frozen=True)
class JwtSettings:
    issuer: str = ""
    audience: str = ""
    jwks_uri: str = ""
    algorithms: tuple[str, ...] = ("ES256", "RS256")
    ca_file: str | None = None
    private_hosts: tuple[str, ...] = ()
    roles_claim: str = "roles"
    clock_skew_seconds: int = 30
    revocation_file: str | None = None
    revocation_reload_seconds: int = 5
    introspection: IntrospectionSettings | None = None

    @property
    def configured(self) -> bool:
        return bool(self.issuer or self.audience or self.jwks_uri)


@dataclass(frozen=True)
class DatabaseSettings:
    host: str = "localhost"
    port: int = 5432
    name: str = ""
    user: str = ""
    password: str = field(default="", repr=False)
    sslmode: str = "prefer"
    pool_size: int = 10


@dataclass(frozen=True)
class DispatchSettings:
    enabled: bool = False
    provider: str = "memory"
    redis_url: str = field(default="", repr=False)
    rabbitmq_url: str = field(default="", repr=False)
    kafka_brokers: tuple[str, ...] = ()
    kafka_ssl: bool = False
    exchange_prefix: str = "pso."
    concurrency: int = 1
    batch_size: int = 10
    max_attempts: int = 3
    initial_delay_ms: int = 1000
    max_delay_ms: int = 30_000
    multiplier: float = 2.0
    #: "inline" (in-process back-off, the default) or "delayed" (broker-side delayed redelivery); PSO_DISPATCH_RETRY_MODE
    retry_mode: str = "inline"
    #: explicit delays after attempt 1, 2, ... (durations "5s" or ints in ms; the last one repeats); empty = the back-off; PSO_DISPATCH_RETRY_DELAYS
    retry_delays: tuple[str | int, ...] = ()
    dead_letter: bool = True
    max_message_bytes: int = 1_048_576
    idempotency_store: str = "memory"
    idempotency_redis_url: str = field(default="", repr=False)
    idempotency_ttl_ms: int = 24 * 3600_000
    idempotency_lease_ms: int = 30_000
    shutdown_timeout_ms: int = 10_000
    outbox_enabled: bool = False
    outbox_batch_size: int = 50
    outbox_max_attempts: int = 20
    outbox_poll_ms: int = 1000
    #: background sampling of consumer lag and dead-letter depth (pso.dispatch.backlog); 0 = off. PSO_DISPATCH_BACKLOG_INTERVAL / _TIMEOUT
    backlog_interval_ms: int = 15_000
    backlog_timeout_ms: int = 2_000
    trust: DispatchTrust = field(default_factory=DispatchTrust, repr=False)


@dataclass(frozen=True)
class UpstreamResilience:
    """PSO_UPSTREAM_<NAME>_RETRY_* and _CIRCUIT_*: outbound retries and the circuit breaker of one upstream (pso.http)."""

    retry_max_attempts: int = 2  # total attempts including the first (1..5); 1 disables retries
    retry_backoff_ms: int = 100  # base of the exponential backoff with full jitter (1..60000)
    retry_max_backoff_ms: int = 2000  # cap of one backoff delay (>= retry_backoff_ms, <= 60000)
    retry_non_idempotent: bool = False  # POST / PATCH retried only with this AND an Idempotency-Key header
    circuit_breaker: bool = False  # opt-in
    circuit_failure_threshold: int = 5  # consecutive failures that open the circuit (1..1000)
    circuit_open_ms: int = 30_000  # open time before half-open (100..3600000)
    circuit_half_open_probes: int = 1  # concurrent trial calls in half-open; that many successes close it (1..100)


#: suffixes of PSO_UPSTREAM_<NAME>_* variables that configure an upstream (never an upstream name themselves)
RESILIENCE_SUFFIXES = ("_RETRY_MAX_ATTEMPTS", "_RETRY_BACKOFF_MS", "_RETRY_MAX_BACKOFF_MS", "_RETRY_NON_IDEMPOTENT", "_CIRCUIT_BREAKER",
                       "_CIRCUIT_FAILURE_THRESHOLD", "_CIRCUIT_OPEN_MS", "_CIRCUIT_HALF_OPEN_PROBES")


def _strict_bool(e: Mapping[str, str], name: str, default: bool, p: list[str]) -> bool:
    raw = (e.get(name) or "").strip().lower()
    if not raw:
        return default
    if raw not in ("true", "false"):
        p.append(f"{name} must be true or false")
        return default
    return raw == "true"


def upstream_resilience(e: Mapping[str, str], key: str, p: list[str]) -> UpstreamResilience:
    """Reads PSO_UPSTREAM_<KEY>_RETRY_* / _CIRCUIT_*; an invalid value is a start-up problem naming the variable."""
    v = f"PSO_UPSTREAM_{key}_"
    backoff = _int_setting(e, v + "RETRY_BACKOFF_MS", 100, 1, 60_000, p)
    max_backoff = _int_setting(e, v + "RETRY_MAX_BACKOFF_MS", 2000, 1, 60_000, p)
    if max_backoff < backoff:
        p.append(f"{v}RETRY_MAX_BACKOFF_MS must be at least {v}RETRY_BACKOFF_MS ({backoff})")
    return UpstreamResilience(
        retry_max_attempts=_int_setting(e, v + "RETRY_MAX_ATTEMPTS", 2, 1, 5, p), retry_backoff_ms=backoff, retry_max_backoff_ms=max_backoff,
        retry_non_idempotent=_strict_bool(e, v + "RETRY_NON_IDEMPOTENT", False, p), circuit_breaker=_strict_bool(e, v + "CIRCUIT_BREAKER", False, p),
        circuit_failure_threshold=_int_setting(e, v + "CIRCUIT_FAILURE_THRESHOLD", 5, 1, 1000, p),
        circuit_open_ms=_int_setting(e, v + "CIRCUIT_OPEN_MS", 30_000, 100, 3_600_000, p),
        circuit_half_open_probes=_int_setting(e, v + "CIRCUIT_HALF_OPEN_PROBES", 1, 1, 100, p))


@dataclass(frozen=True)
class Upstream:
    name: str
    host: str
    port: int
    tls: bool = True
    ca_file: str | None = None
    cert_file: str | None = None
    key_file: str | None = None
    prefix: str = ""
    auth: str = "none"  # none | client-credentials | token-exchange (pso.service_tokens)
    auth_scope: str | None = None
    auth_audience: str | None = None
    auth_resource: str | None = None
    resilience: UpstreamResilience = field(default_factory=UpstreamResilience)  # PSO_UPSTREAM_<NAME>_RETRY_* / _CIRCUIT_*

    @property
    def base_url(self) -> str:
        return f"{'https' if self.tls else 'http'}://{self.host}:{self.port}{self.prefix}"


@dataclass(frozen=True)
class RateLimitSettings:
    enabled: bool = True
    limit: int = 600
    window_seconds: int = 60
    burst: int = 100
    trusted_proxies: tuple[str, ...] = ()


@dataclass(frozen=True)
class PsoSettings:
    service: str
    environment: str = "development"
    host: str = "0.0.0.0"
    port: int = 8080
    prefix: str = ""
    tls: TlsSettings = field(default_factory=TlsSettings)
    jwt: JwtSettings = field(default_factory=JwtSettings)
    database: DatabaseSettings = field(default_factory=DatabaseSettings)
    dispatch: DispatchSettings = field(default_factory=DispatchSettings)
    upstreams: Mapping[str, Upstream] = field(default_factory=dict)
    rate_limit: RateLimitSettings = field(default_factory=RateLimitSettings)
    log_level: str = "info"
    log_format: str = "json"
    correlation_header: str = "X-Correlation-ID"
    max_body_bytes: int = 1_048_576
    cors_origins: tuple[str, ...] = ()
    oauth: OAuthClientSettings | None = None  # the service credentials (PSO_OAUTH_*), when an upstream uses them

    @property
    def production(self) -> bool:
        return self.environment == "production"


def _list(v: str | None) -> tuple[str, ...]:
    return tuple(x.strip() for x in (v or "").split(",") if x.strip())


def _bool(v: str | None, default: bool) -> bool:
    if v is None or v == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def read_secret_files(env: Mapping[str, str], directory: str = "/run/secrets") -> dict[str, str]:
    """PSO_SECRET_FILES=DB_PASSWORD,REDIS_URL: the file /run/secrets/<NAME> becomes the variable <NAME> (the Node runtime's contract);
    values never appear in the compose file, the image or a log."""
    out: dict[str, str] = {}
    for name in _list(env.get("PSO_SECRET_FILES")):
        if not _SECRET_NAME.fullmatch(name):
            raise ConfigurationError([f"PSO_SECRET_FILES: {name!r} is not a secret name (letters, digits and _)"])
        f = Path(directory) / name
        try:
            out[name] = f.read_text(encoding="utf-8").strip()
        except OSError as ex:
            raise ConfigurationError([f"PSO_SECRET_FILES: {f} cannot be read ({type(ex).__name__})"]) from ex
    return out


def normalize_prefix(raw: str) -> str:
    p = re.sub(r"/+", "/", raw.strip())
    if p in ("", "/"):
        return ""
    if not p.startswith("/"):
        p = "/" + p
    p = p.rstrip("/")
    if not re.fullmatch(r"(/[a-z0-9][a-z0-9._~-]*)+", p) or any(s in (".", "..") for s in p.split("/")):
        raise ConfigurationError([f"PSO_SERVICE_PREFIX: invalid prefix {raw!r} (lower-case letters, digits and . _ ~ - separated by /)"])
    return p


def jwks_problem(raw: str) -> str | None:
    """https is required except for loopback (development); credentials in the URL are never allowed."""
    try:
        u = urlsplit(raw)
    except ValueError:
        return "not a valid URL"
    if not u.scheme or not u.hostname:
        return "must be an absolute URL"
    if u.username or u.password:
        return "credentials in the URL are not allowed"
    loopback = u.hostname in ("localhost", "127.0.0.1", "::1")
    if u.scheme == "https" or (u.scheme == "http" and loopback):
        return None
    return "must use https (plain http is accepted only for loopback in development)"


_LOOPBACK_NAMES = ("localhost",)
MAX_CLIENT_SECRET_BYTES = 4096


def _loopback(host: str) -> bool:
    if host.lower() in _LOOPBACK_NAMES:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _int_setting(e: Mapping[str, str], name: str, default: int, lo: int, hi: int, p: list[str]) -> int:
    raw = (e.get(name) or "").strip()
    if not raw:
        return default
    if not re.fullmatch(r"-?\d{1,9}", raw) or not lo <= int(raw) <= hi:
        p.append(f"{name} must be a whole number between {lo} and {hi}")
        return default
    return int(raw)


def introspection_uri_problem(raw: str, private_hosts: tuple[str, ...], production: bool) -> str | None:
    """https; plain http only for a loopback host outside production; no credentials; a literal private / link-local / metadata
    address only when its ``host:port`` is approved in PSO_JWT_INTROSPECTION_PRIVATE_HOSTS."""
    try:
        u = urlsplit(raw)
        port = u.port
    except ValueError:
        return "not a valid URL"
    if u.scheme not in ("http", "https") or not u.hostname:
        return "must be an absolute http(s) URL"
    if u.username or u.password:
        return "credentials in the URL are not allowed"
    host = u.hostname.lower()
    if u.scheme == "http":
        if not _loopback(host):
            return "must use https (plain http is accepted only for a loopback host outside production)"
        if production:
            return "plain http is refused in production (use https)"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and not ip.is_loopback:
        from .security import _blocked  # noqa: PLC0415 - the JWKS address policy; security imports this module

        if _blocked(str(ip)) and f"{host}:{port or 443}" not in private_hosts:
            return ("the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: "
                    "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS = host:port)")
    return None


def _token_checks(e: Mapping[str, str], jwt_configured: bool, production: bool, p: list[str]) -> tuple[str | None, int, IntrospectionSettings | None]:
    """PSO_JWT_REVOCATION_* and PSO_JWT_INTROSPECTION_*: both opt-in; problems name the variable, never a secret value."""
    rev_file = (e.get("PSO_JWT_REVOCATION_FILE") or "").strip() or None
    reload_s = _int_setting(e, "PSO_JWT_REVOCATION_RELOAD_SECONDS", 5, 1, 300, p)
    intro_vars = sorted(k for k, v in e.items() if k.startswith("PSO_JWT_INTROSPECTION_") and k != "PSO_JWT_INTROSPECTION_URI" and v)
    uri = (e.get("PSO_JWT_INTROSPECTION_URI") or "").strip()
    if (rev_file or uri) and not jwt_configured:
        p.append("PSO_JWT_REVOCATION_FILE / PSO_JWT_INTROSPECTION_URI need JWT validation (PSO_JWT_ISSUER, PSO_JWT_AUDIENCE, PSO_JWT_JWKS_URI)")
    if rev_file:
        try:
            read_revocation_file(rev_file)
        except OSError as ex:
            p.append(f"PSO_JWT_REVOCATION_FILE: {rev_file} cannot be read ({type(ex).__name__})")
        except RevocationListError as ex:
            p.append(f"PSO_JWT_REVOCATION_FILE: {rev_file} is not a valid revocation list ({ex})")
    if not uri:
        for k in intro_vars:
            p.append(f"{k} has no effect without PSO_JWT_INTROSPECTION_URI")
        return rev_file, reload_s, None
    hosts = tuple(x.lower() for x in _list(e.get("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS")))
    for h in hosts:
        if not _HOST_PORT.fullmatch(h):
            p.append(f'PSO_JWT_INTROSPECTION_PRIVATE_HOSTS: "{h[:80]}" is not host:port (the port is required; no wildcards, schemes or paths)')
    if why := introspection_uri_problem(uri, hosts, production):
        p.append(f"PSO_JWT_INTROSPECTION_URI: {why}")
    client_id = (e.get("PSO_JWT_INTROSPECTION_CLIENT_ID") or "").strip()
    if not client_id:
        p.append("PSO_JWT_INTROSPECTION_CLIENT_ID is required when PSO_JWT_INTROSPECTION_URI is set")
    inline = e.get("PSO_JWT_INTROSPECTION_CLIENT_SECRET") or ""
    secret_file = (e.get("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE") or "").strip()
    secret = ""
    if inline and secret_file:
        p.append("PSO_JWT_INTROSPECTION_CLIENT_SECRET and PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE are exclusive: set only one")
    elif secret_file:
        try:
            with open(secret_file, "rb") as f:
                data = f.read(MAX_CLIENT_SECRET_BYTES + 1)
            if len(data) > MAX_CLIENT_SECRET_BYTES:
                p.append(f"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secret_file} is larger than 4 KiB")
            else:
                secret = data.decode("utf-8").strip()
                if not secret:
                    p.append(f"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secret_file} is empty")
        except (OSError, UnicodeDecodeError) as ex:
            p.append(f"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secret_file} cannot be read ({type(ex).__name__})")
    elif inline.strip():
        secret = inline.strip()
    else:
        p.append("PSO_JWT_INTROSPECTION_CLIENT_SECRET or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE is required when PSO_JWT_INTROSPECTION_URI is set")
    on_failure = (e.get("PSO_JWT_INTROSPECTION_ON_FAILURE") or "closed").strip().lower()
    if on_failure not in ("closed", "open"):
        p.append("PSO_JWT_INTROSPECTION_ON_FAILURE must be closed or open")
        on_failure = "closed"
    ca_file = (e.get("PSO_JWT_INTROSPECTION_CA_FILE") or "").strip() or None
    if ca_file and not os.path.isfile(ca_file):
        p.append(f"PSO_JWT_INTROSPECTION_CA_FILE: {ca_file} does not exist")
    return rev_file, reload_s, IntrospectionSettings(
        uri=uri, client_id=client_id, client_secret=secret,
        timeout_ms=_int_setting(e, "PSO_JWT_INTROSPECTION_TIMEOUT_MS", 2000, 100, 10_000, p),
        cache_ttl_seconds=_int_setting(e, "PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", 60, 0, 3600, p),
        negative_cache_ttl_seconds=_int_setting(e, "PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", 300, 0, 3600, p),
        cache_max_entries=_int_setting(e, "PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", 10_000, 1, 100_000, p),
        on_failure=on_failure, ca_file=ca_file, private_hosts=hosts)


UPSTREAM_AUTH_MODES = ("none", "client-credentials", "token-exchange")
OAUTH_AUTH_METHODS = ("client_secret_basic", "client_secret_post")
_AUTH_SUFFIXES = ("_AUTH", "_AUTH_SCOPE", "_AUTH_AUDIENCE", "_AUTH_RESOURCE")  # upstream policy variables, never upstream definitions
_SCOPE_TOKEN = re.compile(r"[\x21\x23-\x5b\x5d-\x7e]+")  # RFC 6749 scope-token: 1*NQCHAR
_CONTROL = re.compile(r"[\x00-\x1f\x7f]")
_URI_SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*")
MAX_CA_FILE_BYTES = 1024 * 1024


def token_uri_problem(raw: str, private_hosts: tuple[str, ...], production: bool) -> str | None:
    """PSO_OAUTH_TOKEN_URI: absolute, no credentials, no fragment; https, or http to a loopback host outside production; a literal
    private / link-local / metadata / CGNAT / multicast / reserved address only with https and an approved ``host:port``."""
    try:
        u = urlsplit(raw)
        port = u.port
    except ValueError:
        return "not a valid URL"
    if u.scheme not in ("http", "https") or not u.hostname:
        return "must be an absolute http(s) URL"
    if "@" in u.netloc:
        return "credentials in the URL are not allowed (use the client id and the client secret)"
    if "#" in raw:
        return "a fragment is not allowed"
    host = u.hostname.lower()
    if u.scheme == "http":
        if not _loopback(host):
            return "the token endpoint must use https"
        if production:
            return "http to loopback is a development-only exception and is disabled in production"
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    if ip is not None and not ip.is_loopback:
        from .security import _blocked  # noqa: PLC0415 - the JWKS address policy; security imports this module

        approval = f"[{host}]:{port or 443}" if ":" in host else f"{host}:{port or 443}"
        if _blocked(str(ip)) and not (u.scheme == "https" and approval in private_hosts):
            return ("the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: "
                    "PSO_OAUTH_PRIVATE_HOSTS = host:port)")
    return None


def _upstream_auth(e: Mapping[str, str], key: str, host: str, tls_on: bool, p: list[str]) -> dict[str, str | None]:
    """PSO_UPSTREAM_<KEY>_AUTH[_SCOPE|_AUDIENCE|_RESOURCE]: the service credentials of one upstream (pso.service_tokens)."""
    var = f"PSO_UPSTREAM_{key}_AUTH"
    mode = (e.get(var) or "").strip().lower() or "none"
    valid = mode in UPSTREAM_AUTH_MODES
    if not valid:
        p.append(f"{var} must be none, client-credentials or token-exchange")
    scope = (e.get(f"{var}_SCOPE") or "").strip() or None
    audience = (e.get(f"{var}_AUDIENCE") or "").strip() or None
    resource = (e.get(f"{var}_RESOURCE") or "").strip() or None
    if scope and not all(_SCOPE_TOKEN.fullmatch(t) for t in scope.split(" ")):
        p.append(f'{var}_SCOPE must be space-separated scope tokens (visible ASCII, no " or \\)')
    if audience and (len(audience) > 256 or _CONTROL.search(audience)):
        p.append(f"{var}_AUDIENCE must be 1 to 256 characters without control characters")
    if resource:
        scheme = resource.split(":", 1)[0] if ":" in resource else ""
        if not _URI_SCHEME.fullmatch(scheme) or len(resource) <= len(scheme) + 1 or re.search(r"[\x00-\x20\x7f]", resource):
            p.append(f"{var}_RESOURCE must be an absolute URI (RFC 8707)")
        elif "#" in resource:
            p.append(f"{var}_RESOURCE must not contain a fragment (RFC 8707)")
    if valid and mode == "none":
        for suffix, value in (("_SCOPE", scope), ("_AUDIENCE", audience), ("_RESOURCE", resource)):
            if value:
                p.append(f"{var}{suffix} has no effect without {var}")
    if valid and mode != "none" and not tls_on and not _loopback(host):
        p.append(f"{var}={mode} needs TLS to {host}: a service token never travels in clear text between hosts "
                 f"(PSO_UPSTREAM_{key}_TLS=false is accepted with service credentials only for a loopback host)")
    return {"auth": mode if valid else "none", "auth_scope": scope, "auth_audience": audience, "auth_resource": resource}


def _ca_bundle_problem(path: str) -> str | None:
    """A PEM bundle holding at least one certificate and no private key."""
    if not os.path.isfile(path):
        return f"{path} does not exist"
    try:
        with open(path, "rb") as f:
            data = f.read(MAX_CA_FILE_BYTES + 1)
    except OSError as ex:
        return f"{path} cannot be read ({type(ex).__name__})"
    if len(data) > MAX_CA_FILE_BYTES:
        return f"{path} is larger than 1 MiB"
    if b"PRIVATE KEY-----" in data:
        return f"{path} contains a private key (it must hold only the certificate authority)"
    if b"-----BEGIN CERTIFICATE-----" not in data:
        return f"{path} holds no PEM certificate"
    import ssl  # noqa: PLC0415

    try:
        ssl.create_default_context(cafile=path)
    except (ssl.SSLError, ValueError, OSError):
        return f"{path} is not a valid PEM certificate bundle"
    return None


def _oauth_client(e: Mapping[str, str], auth_upstreams: list[tuple[str, str, str]], production: bool, p: list[str]) -> OAuthClientSettings | None:
    """PSO_OAUTH_*: read and validated only when an upstream uses service credentials or PSO_OAUTH_TOKEN_URI is set. Problems name the
    variable, never a secret value."""
    uri = (e.get("PSO_OAUTH_TOKEN_URI") or "").strip()
    if not uri and not auth_upstreams:
        return None
    if not uri:
        for key, name, mode in auth_upstreams:
            p.append(f"PSO_UPSTREAM_{key}_AUTH={mode}: {name} uses service credentials but PSO_OAUTH_TOKEN_URI is not configured")
    hosts = tuple(x.lower() for x in _list(e.get("PSO_OAUTH_PRIVATE_HOSTS")))
    for h in hosts:
        if not _HOST_PORT.fullmatch(h):
            p.append(f'PSO_OAUTH_PRIVATE_HOSTS: "{h[:80]}" is not host:port (the port is required; no wildcards, schemes or paths)')
    if uri and (why := token_uri_problem(uri, hosts, production)):
        p.append(f"PSO_OAUTH_TOKEN_URI: {why}")
    client_id = (e.get("PSO_OAUTH_CLIENT_ID") or "").strip()
    if not client_id:
        p.append("PSO_OAUTH_CLIENT_ID is required for service credentials")
    elif len(client_id) > 256 or _CONTROL.search(client_id):
        p.append("PSO_OAUTH_CLIENT_ID must be 1 to 256 characters without control characters")
    inline = e.get("PSO_OAUTH_CLIENT_SECRET") or ""
    secret_file = (e.get("PSO_OAUTH_CLIENT_SECRET_FILE") or "").strip()
    secret = ""
    if inline and secret_file:
        p.append("PSO_OAUTH_CLIENT_SECRET and PSO_OAUTH_CLIENT_SECRET_FILE are exclusive: set only one")
    elif secret_file:
        if not os.path.exists(secret_file):
            p.append(f"PSO_OAUTH_CLIENT_SECRET_FILE: {secret_file} does not exist")
        elif not os.path.isfile(secret_file):
            p.append(f"PSO_OAUTH_CLIENT_SECRET_FILE: {secret_file} is not a regular file")
        else:
            try:
                with open(secret_file, "rb") as f:
                    data = f.read(MAX_CLIENT_SECRET_BYTES + 1)
                if len(data) > MAX_CLIENT_SECRET_BYTES:
                    p.append(f"PSO_OAUTH_CLIENT_SECRET_FILE: {secret_file} is larger than 4 KiB")
                else:
                    secret = data.decode("utf-8").strip()
                    if not secret:
                        p.append(f"PSO_OAUTH_CLIENT_SECRET_FILE: {secret_file} is empty")
            except (OSError, UnicodeDecodeError) as ex:
                p.append(f"PSO_OAUTH_CLIENT_SECRET_FILE: {secret_file} cannot be read ({type(ex).__name__})")
    elif inline.strip():
        secret = inline.strip()
    else:
        p.append("PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required for service credentials")
    method = (e.get("PSO_OAUTH_AUTH_METHOD") or "client_secret_basic").strip().lower()
    if method not in OAUTH_AUTH_METHODS:
        p.append("PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post")
        method = "client_secret_basic"
    ca_file = (e.get("PSO_OAUTH_CA_FILE") or "").strip() or None
    if ca_file and (why := _ca_bundle_problem(ca_file)):
        p.append(f"PSO_OAUTH_CA_FILE: {why}")
    timeout_ms = _int_setting(e, "PSO_OAUTH_TIMEOUT_MS", 3000, 100, 30_000, p)
    skew = _int_setting(e, "PSO_OAUTH_REFRESH_SKEW_SECONDS", 30, 0, 300, p)
    max_entries = _int_setting(e, "PSO_OAUTH_CACHE_MAX_ENTRIES", 1000, 1, 100_000, p)
    if not uri:
        return None
    return OAuthClientSettings(token_uri=uri, client_id=client_id, client_secret=secret, auth_method=method, timeout_ms=timeout_ms,
                               refresh_skew_seconds=skew, cache_max_entries=max_entries, ca_file=ca_file, private_hosts=hosts)


def load_settings(env: Mapping[str, str] | None = None, *, default_service: str | None = None) -> PsoSettings:
    """Reads and validates the whole configuration. Raises :class:`ConfigurationError` listing every problem."""
    e: dict[str, str] = dict(os.environ if env is None else env)
    e.update({k: v for k, v in read_secret_files(e).items() if k not in e or not e[k]})
    p: list[str] = []
    service = e.get("PSO_SERVICE_NAME") or default_service or ""
    if not re.fullmatch(r"[a-z][a-z0-9]*(-[a-z0-9]+)*", service):
        p.append("PSO_SERVICE_NAME must be the kebab-case service name")
    environment = e.get("PSO_ENV") or "development"
    production = environment == "production"
    port_raw = e.get("PORT") or "8080"
    port = int(port_raw) if port_raw.isdigit() else 0
    if not 1 <= port <= 65535:
        p.append("PORT must be a port number")
    prefix = ""
    try:
        prefix = normalize_prefix(e.get("PSO_SERVICE_PREFIX", ""))
    except ConfigurationError as ex:
        p.extend(ex.problems)

    tls = TlsSettings(e.get("PSO_TLS_CERT_FILE") or None, e.get("PSO_TLS_KEY_FILE") or None, e.get("PSO_TLS_CLIENT_CA_FILE") or None,
                      (e.get("PSO_TLS_CLIENT_AUTH") or "").lower() in ("require", "need", "required"))
    if bool(tls.cert_file) != bool(tls.key_file):
        p.append("PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together")
    if tls.require_client_certificate and not tls.client_ca_file:
        p.append("PSO_TLS_CLIENT_AUTH=require needs PSO_TLS_CLIENT_CA_FILE (the authority of the accepted client certificates)")

    jwt = JwtSettings(issuer=e.get("PSO_JWT_ISSUER", ""), audience=e.get("PSO_JWT_AUDIENCE", ""), jwks_uri=e.get("PSO_JWT_JWKS_URI", ""),
                      algorithms=_list(e.get("PSO_JWT_ALGORITHMS")) or ("ES256", "RS256"), ca_file=e.get("PSO_JWT_JWKS_CA_FILE") or None,
                      private_hosts=tuple(x.lower() for x in _list(e.get("PSO_JWT_JWKS_PRIVATE_HOSTS"))), roles_claim=e.get("PSO_JWT_ROLES_CLAIM") or "roles",
                      clock_skew_seconds=int(e.get("PSO_JWT_CLOCK_SKEW_SECONDS") or 30))
    if jwt.configured:
        for k, v in (("PSO_JWT_ISSUER", jwt.issuer), ("PSO_JWT_AUDIENCE", jwt.audience), ("PSO_JWT_JWKS_URI", jwt.jwks_uri)):
            if not v:
                p.append(f"{k} is required when JWT validation is configured")
        for a in jwt.algorithms:
            if a not in ASYMMETRIC:
                p.append(f'PSO_JWT_ALGORITHMS: "{a}" is not allowed (asymmetric only: {", ".join(sorted(ASYMMETRIC))})')
        if jwt.jwks_uri and (why := jwks_problem(jwt.jwks_uri)):
            p.append(f"PSO_JWT_JWKS_URI: {why}")
        for h in jwt.private_hosts:
            if not _HOST_PORT.fullmatch(h):
                p.append(f'PSO_JWT_JWKS_PRIVATE_HOSTS: "{h[:80]}" is not host:port (the port is required; no wildcards, schemes or paths)')
        if not 0 <= jwt.clock_skew_seconds <= 300:
            p.append("PSO_JWT_CLOCK_SKEW_SECONDS must be between 0 and 300")
    elif production:
        p.append("PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production")
    rev_file, reload_s, introspection = _token_checks(e, jwt.configured, production, p)
    jwt = replace(jwt, revocation_file=rev_file, revocation_reload_seconds=reload_s, introspection=introspection)

    db = DatabaseSettings(host=e.get("PSO_DB_HOST") or "localhost", port=int(e.get("PSO_DB_PORT") or 5432), name=e.get("PSO_DB_NAME") or service.replace("-", "_"),
                          user=e.get("PSO_DB_USER") or "", password=e.get("PSO_DB_PASSWORD") or e.get("DB_PASSWORD") or "", sslmode=e.get("PSO_DB_SSLMODE") or "prefer",
                          pool_size=int(e.get("PSO_DB_POOL_SIZE") or 10))

    mode = (e.get("PSO_DISPATCH_TRUST_MODE") or "off").lower()
    if mode not in TRUST_MODES:
        p.append(f"PSO_DISPATCH_TRUST_MODE must be one of {', '.join(TRUST_MODES)}")
        mode = "off"
    trust_problems: list[str] = []
    trust = load_trust_keys(e, service or "service", mode, trust_problems)  # type: ignore[arg-type]
    p.extend(trust_problems)
    dispatch_enabled = _bool(e.get("PSO_DISPATCH_ENABLED"), False)
    provider = (e.get("PSO_DISPATCH_PROVIDER") or ("memory" if not dispatch_enabled else "")).lower()
    dispatch = DispatchSettings(
        enabled=dispatch_enabled, provider=provider, redis_url=e.get("PSO_DISPATCH_REDIS_URL") or e.get("REDIS_URL") or "",
        rabbitmq_url=e.get("PSO_DISPATCH_RABBITMQ_URL") or e.get("RABBITMQ_URL") or "", kafka_brokers=_list(e.get("PSO_DISPATCH_KAFKA_BROKERS") or e.get("KAFKA_BROKERS")),
        kafka_ssl=_bool(e.get("PSO_DISPATCH_KAFKA_SSL"), False), concurrency=int(e.get("PSO_DISPATCH_CONCURRENCY") or 1),
        max_attempts=int(e.get("PSO_DISPATCH_RETRY_MAX_ATTEMPTS") or 3), initial_delay_ms=int(e.get("PSO_DISPATCH_RETRY_INITIAL_DELAY_MS") or 1000),
        retry_mode=(e.get("PSO_DISPATCH_RETRY_MODE") or "inline").strip().lower(), retry_delays=_list(e.get("PSO_DISPATCH_RETRY_DELAYS")),
        idempotency_store=(e.get("PSO_DISPATCH_IDEMPOTENCY_STORE") or ("redis" if provider == "redis" else "memory")).lower(),
        idempotency_redis_url=e.get("PSO_DISPATCH_IDEMPOTENCY_REDIS_URL") or e.get("PSO_DISPATCH_REDIS_URL") or e.get("REDIS_URL") or "",
        outbox_enabled=_bool(e.get("PSO_DISPATCH_OUTBOX_ENABLED"), False), trust=trust)  # type: ignore[arg-type]
    from .dispatch.backlog import parse_backlog_settings  # consumer lag / dead-letter depth sampling (PSO_DISPATCH_BACKLOG)
    backlog_problems: list[str] = []
    backlog_interval, backlog_timeout = parse_backlog_settings(e.get("PSO_DISPATCH_BACKLOG_INTERVAL"), e.get("PSO_DISPATCH_BACKLOG_TIMEOUT"), backlog_problems)
    dispatch = replace(dispatch, backlog_interval_ms=backlog_interval, backlog_timeout_ms=backlog_timeout)
    if dispatch.enabled:
        p.extend(backlog_problems)
        # the rule of the Node and Spring runtimes: in production an unauthenticated Dispatch is refused unless it is declared
        if production and mode == "off" and e.get("PSO_DISPATCH_ALLOW_UNAUTHENTICATED") != "true":
            p.append('production requires publisher authentication: set PSO_DISPATCH_TRUST_MODE to "required" (or "permissive" while migrating) with PSO_DISPATCH_SIGNING_KEY on publishers and PSO_DISPATCH_TRUST_KEY_<SERVICE> on consumers. To keep a legacy installation running unauthenticated, set PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true (insecure)')
        if dispatch.provider not in PROVIDERS:
            p.append(f"PSO_DISPATCH_PROVIDER must be one of {', '.join(PROVIDERS)} when PSO_DISPATCH_ENABLED=true")
        if dispatch.provider == "memory" and production:
            p.append("PSO_DISPATCH_PROVIDER=memory is a test transport: it is refused in production")
        if dispatch.provider == "redis" and not dispatch.redis_url:
            p.append("PSO_DISPATCH_REDIS_URL (or REDIS_URL) is required for the redis provider")
        if dispatch.provider == "rabbitmq" and not dispatch.rabbitmq_url:
            p.append("PSO_DISPATCH_RABBITMQ_URL (or RABBITMQ_URL) is required for the rabbitmq provider")
        if dispatch.provider == "kafka" and not dispatch.kafka_brokers:
            p.append("PSO_DISPATCH_KAFKA_BROKERS (or KAFKA_BROKERS) is required for the kafka provider")
        from .dispatch.retry import policy_of  # the retry schedule rules are shared with the runtime (PSO_DISPATCH_RETRY)
        try:
            policy_of(dispatch)
        except Exception as ex:  # noqa: BLE001 - a DispatchError naming the bad value
            p.append(f"PSO_DISPATCH_RETRY_MODE / PSO_DISPATCH_RETRY_DELAYS: {ex}")
        if dispatch.idempotency_store not in ("memory", "redis", "database"):
            p.append("PSO_DISPATCH_IDEMPOTENCY_STORE must be memory, redis or database")
        if dispatch.idempotency_store == "memory" and production:
            p.append("PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis or database in production")

    upstreams: dict[str, Upstream] = {}
    for k, v in e.items():
        m = re.fullmatch(r"PSO_UPSTREAM_([A-Z0-9_]+)", k)
        if not m or m.group(1).endswith(("_TLS", "_PREFIX", "_TLS_CA_FILE", "_TLS_CERT_FILE", "_TLS_KEY_FILE", *_AUTH_SUFFIXES, *RESILIENCE_SUFFIXES)) or not v:
            continue
        key = m.group(1)
        name = key.lower().replace("_", "-")
        hp = re.fullmatch(r"([A-Za-z0-9.-]+):(\d{1,5})", v.strip())
        if not hp:
            p.append(f"{k} must be host:port")
            continue
        tls_on = _bool(e.get(f"PSO_UPSTREAM_{key}_TLS"), True)
        if not tls_on and production:
            p.append(f"PSO_UPSTREAM_{key}_TLS=false is refused in production (service traffic is always TLS)")
        try:
            up_prefix = normalize_prefix(e.get(f"PSO_UPSTREAM_{key}_PREFIX", ""))
        except ConfigurationError as ex:
            p.extend(x.replace("PSO_SERVICE_PREFIX", f"PSO_UPSTREAM_{key}_PREFIX") for x in ex.problems)
            up_prefix = ""
        upstreams[name] = Upstream(name, hp.group(1), int(hp.group(2)), tls_on, e.get(f"PSO_UPSTREAM_{key}_TLS_CA_FILE") or None,
                                   e.get(f"PSO_UPSTREAM_{key}_TLS_CERT_FILE") or None, e.get(f"PSO_UPSTREAM_{key}_TLS_KEY_FILE") or None, up_prefix,
                                   **_upstream_auth(e, key, hp.group(1), tls_on, p),  # type: ignore[arg-type]
                                   resilience=upstream_resilience(e, key, p))
    for k, v in e.items():  # retry / circuit variables of an upstream that is not declared
        m = re.fullmatch(r"PSO_UPSTREAM_([A-Z0-9_]+?)(" + "|".join(RESILIENCE_SUFFIXES) + ")", k)
        if m and v and not e.get(f"PSO_UPSTREAM_{m.group(1)}"):
            p.append(f"{k} applies to PSO_UPSTREAM_{m.group(1)}, which is not configured (the _RETRY_* and _CIRCUIT_* suffixes are upstream "
                     "policy variables, not upstream names)")
    for k, v in e.items():  # service-credential variables of an upstream that is not declared
        m = re.fullmatch(r"PSO_UPSTREAM_([A-Z0-9_]+?)(_AUTH|_AUTH_SCOPE|_AUTH_AUDIENCE|_AUTH_RESOURCE)", k)
        if m and v and not e.get(f"PSO_UPSTREAM_{m.group(1)}"):
            p.append(f"{k} applies to PSO_UPSTREAM_{m.group(1)}, which is not configured (the suffixes _AUTH, _AUTH_SCOPE, _AUTH_AUDIENCE and "
                     "_AUTH_RESOURCE are upstream policy variables, not upstream names)")
    oauth = _oauth_client(e, [(n.upper().replace("-", "_"), n, u.auth) for n, u in sorted(upstreams.items()) if u.auth != "none"], production, p)

    rl = RateLimitSettings(enabled=_bool(e.get("PSO_RATE_LIMIT_ENABLED"), True), limit=int(e.get("PSO_RATE_LIMIT_LIMIT") or 600),
                           window_seconds=int(e.get("PSO_RATE_LIMIT_WINDOW_SECONDS") or 60), burst=int(e.get("PSO_RATE_LIMIT_BURST") or 100),
                           trusted_proxies=_list(e.get("PSO_RATE_LIMIT_TRUSTED_PROXIES")))
    log_format = (e.get("PSO_LOG_FORMAT") or "json").lower()
    if log_format not in ("json", "text"):
        p.append("PSO_LOG_FORMAT must be json or text")
    cors = _list(e.get("PSO_CORS_ALLOWED_ORIGINS"))
    if "*" in cors:
        p.append("PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted; list the origins")
    if p:
        raise ConfigurationError(p)
    return PsoSettings(service=service, environment=environment, host=e.get("HOST") or "0.0.0.0", port=port, prefix=prefix, tls=tls, jwt=jwt, database=db,
                       dispatch=dispatch, upstreams=upstreams, rate_limit=rl, log_level=(e.get("PSO_LOG_LEVEL") or "info").lower(), log_format=log_format,
                       correlation_header=e.get("PSO_CORRELATION_HEADER") or "X-Correlation-ID", max_body_bytes=int(e.get("PSO_HTTP_MAX_BODY_BYTES") or 1_048_576),
                       cors_origins=cors, oauth=oauth)
