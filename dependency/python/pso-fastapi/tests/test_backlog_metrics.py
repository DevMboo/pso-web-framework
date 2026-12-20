"""``/metrics`` of a FastAPI service carries the consumer lag / dead-letter depth gauges of its consumer groups (the format
``pso dispatch:health`` parses); a value that could not be read has no series line."""

from __future__ import annotations

import time
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from pso.dispatch.memory import MemoryAdapter
from pso.errors import DispatchError
from pso.events import EventDecl
from pso.service import build_service
from pso_fastapi import Pso


class ProbeAdapter(MemoryAdapter):
    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        if group == "audit":
            raise DispatchError("PSO_DISPATCH_GROUP_MISSING", "no group")
        return 7, 2

    async def dead_letter_depth(self, dlq: str) -> int:
        return 1


def _app(tmp: Path, **env: str) -> tuple[FastAPI, Pso]:
    svc = build_service(project_dir=tmp, env={"PSO_SERVICE_NAME": "billing", "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "memory", **env},
                        configure_logs=False)
    assert svc.dispatch is not None
    svc.dispatch.adapter = ProbeAdapter()
    svc.dispatch.registry.add(EventDecl("orders.placed", 1, "orders", {"type": "object"}))
    pso = Pso(svc, database=False)
    pso.handler("orders.placed")(lambda p, c: None)
    pso.handler("orders.placed", group="audit")(lambda p, c: None)
    app = FastAPI(lifespan=pso.lifespan)
    pso.install(app)
    return app, pso


def test_metrics_carry_the_backlog_gauges(tmp_path: Path) -> None:
    app, pso = _app(tmp_path)
    with TestClient(app) as c:
        end = time.monotonic() + 5
        while pso.dispatch.backlog() is None and time.monotonic() < end:  # type: ignore[union-attr]
            time.sleep(0.02)
        text = c.get("/metrics").text
    assert "# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{channel=\"orders\",group=\"billing\"} 7\n" in text
    assert 'pso_dispatch_consumer_pending{channel="orders",group="billing"} 2\n' in text
    assert "# TYPE pso_dispatch_dead_letter_depth gauge\npso_dispatch_dead_letter_depth{channel=\"orders.dlq\"} 1\n" in text
    assert 'group="audit"' not in text, "a value that could not be read is no series (never 0)"
    assert "pso_dispatch_published_total" in text


def test_no_gauges_when_sampling_is_off(tmp_path: Path) -> None:
    app, _ = _app(tmp_path, PSO_DISPATCH_BACKLOG_INTERVAL="0s")
    with TestClient(app) as c:
        text = c.get("/metrics").text
    assert "pso_dispatch_consumer_lag" not in text and "pso_dispatch_dead_letter_depth" not in text and "pso_dispatch_published_total" in text
