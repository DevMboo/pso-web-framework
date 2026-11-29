"""The PSO capabilities of one Python service, created once at start-up and shared by the framework integration.

FastAPI (``pso_fastapi``) and Django (``pso_django``) build one :class:`PsoService` from the environment and plug its parts into
their own lifecycles; application code reaches it through the framework's dependency mechanism, never through a global it imports.
"""

from __future__ import annotations

import os

import asyncio
import ssl
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Awaitable, Callable

from .dispatch import Dispatch, create_dispatch
from .tracing import configure_tracing, load_tracing
from .observability import Metrics, configure_logging
from .ratelimit import RatePolicy, TokenBuckets
from .security import JwtVerifier
from .settings import PsoSettings, load_settings

ReadinessCheck = Callable[[], Awaitable[tuple[bool, str]]]

SDK_VERSION = "0.3.0"


@dataclass
class PsoService:
    settings: PsoSettings
    verifier: JwtVerifier
    metrics: Metrics
    buckets: TokenBuckets
    dispatch: Dispatch | None = None
    checks: dict[str, ReadinessCheck] = field(default_factory=dict)
    started_at: float = field(default_factory=time.time)
    draining: bool = False

    @property
    def policy(self) -> RatePolicy:
        r = self.settings.rate_limit
        return RatePolicy(r.limit, r.window_seconds, r.burst)

    def add_check(self, name: str, check: ReadinessCheck) -> None:
        """A readiness dependency (database, broker): ``/health/ready`` answers 503 while one of them fails."""
        self.checks[name] = check

    async def readiness(self) -> tuple[bool, dict[str, dict[str, str]]]:
        out: dict[str, dict[str, str]] = {}
        ok = not self.draining
        for name, check in sorted(self.checks.items()):
            try:
                good, detail = await asyncio.wait_for(check(), 3)
            except Exception as ex:  # noqa: BLE001 - a check that cannot answer is down
                good, detail = False, type(ex).__name__
            out[name] = {"status": "UP" if good else "DOWN", "detail": detail}
            ok = ok and good
        return ok, out


def build_service(*, project_dir: str | Path, default_service: str | None = None, env: dict[str, str] | None = None, configure_logs: bool = True) -> PsoService:
    settings = load_settings(env, default_service=default_service)
    if configure_logs:
        configure_logging(settings.service, settings.log_level, settings.log_format)
    source = env if env is not None else dict(os.environ)
    configure_tracing(load_tracing(source, settings.service, production=(source.get("PSO_ENV") or "development") == "production"))
    svc = PsoService(settings=settings, verifier=JwtVerifier(settings.jwt), metrics=Metrics(settings.service), buckets=TokenBuckets())
    if settings.dispatch.enabled:
        svc.dispatch = create_dispatch(settings, Path(project_dir) / "dispatch")

        async def broker() -> tuple[bool, str]:
            h = await svc.dispatch.health()  # type: ignore[union-attr]
            return h["status"] == "up", f'{h["provider"]}: {h["detail"]}'
        svc.add_check("dispatch", broker)
    return svc


def server_ssl_context(settings: PsoSettings) -> ssl.SSLContext | None:
    """Inbound TLS (and mutual TLS) from the PSO certificate files; None when the service runs without TLS (local work)."""
    t = settings.tls
    if not t.enabled:
        return None
    ctx = ssl.create_default_context(ssl.Purpose.CLIENT_AUTH)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(t.cert_file, t.key_file)  # type: ignore[arg-type]
    if t.client_ca_file:
        ctx.load_verify_locations(t.client_ca_file)
        ctx.verify_mode = ssl.CERT_REQUIRED if t.require_client_certificate else ssl.CERT_OPTIONAL
    return ctx
