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
    trust: DispatchTrust = field(default_factory=DispatchTrust, repr=False)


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
        idempotency_store=(e.get("PSO_DISPATCH_IDEMPOTENCY_STORE") or ("redis" if provider == "redis" else "memory")).lower(),
        idempotency_redis_url=e.get("PSO_DISPATCH_IDEMPOTENCY_REDIS_URL") or e.get("PSO_DISPATCH_REDIS_URL") or e.get("REDIS_URL") or "",
        outbox_enabled=_bool(e.get("PSO_DISPATCH_OUTBOX_ENABLED"), False), trust=trust)  # type: ignore[arg-type]
    if dispatch.enabled:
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
        if dispatch.idempotency_store not in ("memory", "redis", "database"):
            p.append("PSO_DISPATCH_IDEMPOTENCY_STORE must be memory, redis or database")
        if dispatch.idempotency_store == "memory" and production:
            p.append("PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis or database in production")

    upstreams: dict[str, Upstream] = {}
    for k, v in e.items():
        m = re.fullmatch(r"PSO_UPSTREAM_([A-Z0-9_]+)", k)
        if not m or m.group(1).endswith(("_TLS", "_PREFIX", "_TLS_CA_FILE", "_TLS_CERT_FILE", "_TLS_KEY_FILE")) or not v:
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
                                   e.get(f"PSO_UPSTREAM_{key}_TLS_CERT_FILE") or None, e.get(f"PSO_UPSTREAM_{key}_TLS_KEY_FILE") or None, up_prefix)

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
                       cors_origins=cors)
