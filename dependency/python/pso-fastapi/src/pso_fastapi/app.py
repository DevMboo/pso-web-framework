"""PSO for FastAPI: one object that plugs the PSO capabilities into the application's own lifespan, middleware and dependencies.

    pso = Pso.from_environment(project_dir=Path(__file__).parents[1])
    app = FastAPI(lifespan=pso.lifespan, docs_url=None, redoc_url=None)
    pso.install(app)
    app.include_router(products.router, prefix=pso.prefix)

What it adds: the request pipeline (correlation, trace context, security headers, body and rate limits, access log, metrics), RFC
9457 problems for every error, ``/health/live``, ``/health/ready`` and ``/metrics``, the database engine (when PSO_DB_* is set),
PSO Dispatch (publisher, the consumers registered with :meth:`Pso.handler`, the outbox relay) started and stopped with the
application, a refusal to start when a route declares no access rule, and graceful shutdown (draining, then stopping consumers).
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Callable

from fastapi import Depends, FastAPI, Request
from fastapi.responses import JSONResponse, PlainTextResponse
from sqlalchemy.ext.asyncio import async_sessionmaker

from pso.dispatch.backlog import render_prometheus
from pso.dispatch.runtime import Dispatch, Handler
from pso.errors import ConfigurationError
from pso.http import ServiceClient
from pso.outbox import OutboxRelay
from pso.service import PsoService, build_service

from .database import Outbox, SqlAlchemyOutboxStore, create_engine, ping
from .errors import install_problem_handlers
from .middleware import PsoMiddleware
from .security import access_resolver, public, unsecured_routes

log = logging.getLogger("pso")


class Pso:
    def __init__(self, service: PsoService, *, database: bool | None = None) -> None:
        self.service = service
        self.settings = service.settings
        self._database = database if database is not None else bool(service.settings.database.user)
        self.engine: Any = None
        self.sessions: Any = None
        self.client = ServiceClient(service.settings)
        self._relay: OutboxRelay | None = None
        self._pending_handlers: list[tuple[str, Handler, dict[str, Any]]] = []

    @classmethod
    def from_environment(cls, *, project_dir: str | Path, service: str | None = None, database: bool | None = None) -> "Pso":
        return cls(build_service(project_dir=project_dir, default_service=service), database=database)

    @property
    def prefix(self) -> str:
        """The endpoint prefix the service applies itself (PSO_SERVICE_PREFIX): ``app.include_router(router, prefix=pso.prefix)``."""
        return self.settings.prefix

    @property
    def dispatch(self) -> Dispatch | None:
        return self.service.dispatch

    def handler(self, event: str, **options: Any) -> Callable[[Handler], Handler]:
        """``@pso.handler("orders.placed")`` registers a Dispatch consumer (started with the application)."""
        def deco(fn: Handler) -> Handler:
            self._pending_handlers.append((event, fn, options))
            return fn
        return deco

    # dependencies ------------------------------------------------------------------------------------------------------------
    def get_dispatch(self) -> Dispatch:
        if self.service.dispatch is None:
            raise ConfigurationError(["Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false)"], "PSO_DISPATCH_DISABLED")
        return self.service.dispatch

    def get_client(self) -> ServiceClient:
        return self.client

    def outbox(self, session: Any) -> Outbox:
        return Outbox(session, self.service.dispatch)

    def outbox_store(self) -> SqlAlchemyOutboxStore:
        """The operator side of the outbox while the application runs: ``failed()`` and ``replay_failed(ids)`` (see
        ``python -m pso_fastapi.outbox`` for the command). Needs the database (started by the lifespan)."""
        if self.sessions is None:
            raise ConfigurationError(["the outbox needs the database (PSO_DB_*), started by the application's lifespan"], "PSO_DATABASE_DISABLED")
        return SqlAlchemyOutboxStore(self.sessions)

    # wiring ------------------------------------------------------------------------------------------------------------------
    def install(self, app: FastAPI) -> None:
        app.state.pso = self.service
        app.add_middleware(PsoMiddleware, pso=self.service, access=access_resolver(app, self.service))
        install_problem_handlers(app)

        async def live() -> dict[str, str]:
            return {"status": "UP"}

        async def ready(request: Request) -> JSONResponse:
            ok, checks = await self.service.readiness()
            return JSONResponse({"status": "UP" if ok else "DOWN", "checks": checks}, status_code=200 if ok else 503)

        async def metrics() -> PlainTextResponse:
            extra: dict[str, float] = {}
            d = self.service.dispatch
            if d is not None:
                m = d.metrics
                extra = {"pso_dispatch_published_total": m.published, "pso_dispatch_consumed_total": m.consumed, "pso_dispatch_failed_total": m.failed,
                         "pso_dispatch_dead_lettered_total": m.dead_lettered, "pso_dispatch_duplicates_total": m.duplicates, "pso_dispatch_untrusted_total": m.untrusted}
            if self._relay is not None:
                extra["pso_outbox_relayed_total"] = self._relay.relayed
                extra["pso_outbox_gave_up_total"] = self._relay.gave_up
            # consumer lag / dead-letter depth: the last broker sample (no series for a value that could not be read)
            backlog = render_prometheus(d.backlog()) if d is not None else ""
            return PlainTextResponse(self.service.metrics.render(extra) + backlog, media_type="text/plain; version=0.0.4")

        for path, fn in (("/health/live", live), ("/health/ready", ready), ("/metrics", metrics)):
            app.add_api_route(path, fn, methods=["GET"], include_in_schema=False, dependencies=[Depends(public)])

    @asynccontextmanager
    async def lifespan(self, app: FastAPI) -> AsyncIterator[None]:
        self.service.draining = False  # an application started again in the same process (tests) serves again
        bad = unsecured_routes(app.routes, self.prefix)
        if bad:
            raise ConfigurationError([f"route {r} declares no access rule: add Depends(require(...)), Depends(principal) or Depends(public)" for r in bad], "PSO_ROUTE_UNSECURED")
        if self._database:
            self.engine = create_engine(self.settings)
            self.sessions = async_sessionmaker(self.engine, expire_on_commit=False)
            app.state.pso_sessions = self.sessions
            self.service.add_check("database", lambda: ping(self.engine))
        d = self.service.dispatch
        if d is not None:
            for event, fn, options in self._pending_handlers:
                d.register(event, fn, **options)
            await d.start()
            if self.settings.dispatch.outbox_enabled and self.sessions is not None:
                self._relay = OutboxRelay(d, SqlAlchemyOutboxStore(self.sessions), batch_size=self.settings.dispatch.outbox_batch_size,
                                          max_attempts=self.settings.dispatch.outbox_max_attempts, poll_ms=self.settings.dispatch.outbox_poll_ms)
                self._relay.start()
        elif self._pending_handlers:
            log.warning("Dispatch consumers are registered but dispatch is disabled (PSO_DISPATCH_ENABLED=false): they do not run")
        log.info("service started", extra={"pso": {"prefix": self.prefix or "/", "tls": self.settings.tls.enabled, "dispatch": d.adapter.provider if d else "disabled"}})
        try:
            yield
        finally:
            # graceful shutdown: refuse new work, let the server finish requests in flight, then stop consumers and close resources
            self.service.draining = True
            if self._relay is not None:
                await self._relay.stop()
            if d is not None:
                await d.stop()
            await self.client.aclose()
            if self.engine is not None:
                await self.engine.dispose()
            log.info("service stopped")

