"""The transactional outbox of pso-django: outbox.publish() stores the event in the current transaction.atomic(), a rolled-back transaction leaves
nothing, and the relay of pso_worker (DjangoOutboxStore + OutboxRelay) publishes what was committed, once."""

from __future__ import annotations

import asyncio
import json

import pytest
from django.core.management import call_command
from django.db import transaction

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.errors import DispatchError
from pso.events import EventDecl, EventRegistry
from pso.outbox import OutboxRelay
from pso.settings import DispatchSettings
from pso_django import apps as pso_apps
from pso_django.dispatch import DjangoOutboxStore, outbox
from pso_django.models import OutboxEvent


@pytest.fixture()
def memory_dispatch():  # type: ignore[no-untyped-def]
    call_command("migrate", "pso", verbosity=0)  # the pso_outbox table comes from pso_django's own migration
    reg = EventRegistry()
    reg.add(EventDecl("reports.generated", 1, "reports", {"type": "object", "required": ["reportId"], "properties": {"reportId": {"type": "string"}}}, key="reportId"))
    reg.add(EventDecl("channels.publish", 1, "channels-events", {"type": "object", "required": ["channel", "payload"]}, key="channel"))
    a = MemoryAdapter()
    svc = pso_apps.service()
    before = svc.dispatch
    svc.dispatch = Dispatch(source="reports", settings=DispatchSettings(enabled=True, provider="memory"), adapter=a, registry=reg)
    yield svc.dispatch, a
    svc.dispatch = before
    OutboxEvent.objects.all().delete()


def test_outbox_commits_with_the_transaction_and_is_relayed(memory_dispatch) -> None:  # type: ignore[no-untyped-def]
    d, a = memory_dispatch
    with pytest.raises(DispatchError, match="transaction.atomic"):
        outbox.publish("reports.generated", {"reportId": "r-0"})  # outside a transaction: refused, the event could outlive the data
    with transaction.atomic():
        eid = outbox.publish("reports.generated", {"reportId": "r-1"})
    try:
        with transaction.atomic():
            outbox.publish("reports.generated", {"reportId": "r-2"})
            raise RuntimeError("the business operation failed")
    except RuntimeError:
        pass
    assert list(OutboxEvent.objects.values_list("id", flat=True)) == [eid]
    assert a.published == []

    async def relay() -> tuple[int, int]:
        await d.start(consume=False)
        r = OutboxRelay(d, DjangoOutboxStore())
        first = await r.relay_once()
        second = await r.relay_once()
        await d.stop()
        return first, second
    # the relay runs in its own thread with its own connection, like pso_worker
    assert asyncio.run(relay()) == (1, 0)
    env = json.loads(a.published[0][1])
    assert a.published[0][0] == "reports" and env["id"] == eid and env["payload"] == {"reportId": "r-1"}
    assert OutboxEvent.objects.get(id=eid).published_at is not None


def test_a_durable_channel_event_needs_the_transaction_and_carries_this_service(memory_dispatch) -> None:  # type: ignore[no-untyped-def]
    with pytest.raises(DispatchError, match="transaction.atomic"):
        outbox.publish_channel("reports", "report.ready", {"reportId": "r-0"})
    with transaction.atomic():
        cid = outbox.publish_channel("reports", "report.ready", {"reportId": "r-1"})
    row = OutboxEvent.objects.get()
    env = json.loads(row.envelope)
    assert row.channel == "channels-events" and env["type"] == "channels.publish" and env["source"] == "reports"
    assert env["payload"]["id"] == cid and env["payload"]["channel"] == "reports" and env["payload"]["payload"] == {"reportId": "r-1"}
