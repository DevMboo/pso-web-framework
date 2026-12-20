"""``/metrics`` of a Django web process carries no consumer lag / dead-letter depth gauges: a web process holds no broker connection
(it publishes through the outbox, relayed by ``pso_worker``), so scraping it never connects to the broker."""

from __future__ import annotations

from typing import Iterator

import pytest
from django.test import Client

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings
from pso_django import apps as pso_apps


class CountingAdapter(MemoryAdapter):
    asked = 0

    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        CountingAdapter.asked += 1
        return 3, None

    async def dead_letter_depth(self, dlq: str) -> int:
        CountingAdapter.asked += 1
        return 1


@pytest.fixture()
def dispatch_configured() -> Iterator[Dispatch]:
    svc = pso_apps.service()
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, "orders", {"type": "object"}))
    d = Dispatch(source="reports", settings=DispatchSettings(enabled=True, provider="memory"), adapter=CountingAdapter(), registry=reg)
    before = svc.dispatch
    svc.dispatch = d
    CountingAdapter.asked = 0
    yield d
    svc.dispatch = before


def test_web_metrics_never_ask_the_broker(dispatch_configured: Dispatch) -> None:
    c = Client()
    for _ in range(3):
        text = c.get("/metrics").content.decode()
    assert "pso_http_requests_total" in text
    assert "pso_dispatch_consumer_lag" not in text and "pso_dispatch_dead_letter_depth" not in text
    assert CountingAdapter.asked == 0, "the web process must not sample the broker"
    assert dispatch_configured.backlog_sampler is None
