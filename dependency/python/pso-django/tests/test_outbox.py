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


def _failed_rows(d, a, n: int) -> tuple[list[str], str, str]:  # type: ignore[no-untyped-def]
    """n committed events the relay gave up on (the broker refused every attempt), plus one published and one pending row."""
    with transaction.atomic():
        failed = [outbox.publish("reports.generated", {"reportId": f"f-{i}"}) for i in range(n)]
    ok = a.publish_raw

    async def down(*args, **kw):  # type: ignore[no-untyped-def]
        raise ConnectionError("broker down")

    async def give_up() -> int:
        await d.start(consume=False)
        r = OutboxRelay(d, DjangoOutboxStore(), max_attempts=1)
        n = await r.relay_once()
        await d.stop()
        return n
    a.publish_raw = down
    assert asyncio.run(give_up()) == 0
    a.publish_raw = ok
    with transaction.atomic():
        published = outbox.publish("reports.generated", {"reportId": "ok"})
    assert asyncio.run(_relay(d)) == 1
    with transaction.atomic():
        pending = outbox.publish("reports.generated", {"reportId": "later"})
    a.published.clear()
    return failed, published, pending


async def _relay(d) -> int:  # type: ignore[no-untyped-def]
    await d.start(consume=False)
    n = await OutboxRelay(d, DjangoOutboxStore()).relay_once()
    await d.stop()
    return n


def _snapshot() -> dict[str, tuple]:  # type: ignore[type-arg]
    return {r.id: (r.envelope, r.attempts, r.last_error, r.published_at, r.failed_at, r.created_at, r.next_attempt_at) for r in OutboxEvent.objects.all()}


def test_a_failed_row_is_replayed_and_published_once_with_its_original_id(memory_dispatch) -> None:  # type: ignore[no-untyped-def]
    d, a = memory_dispatch
    failed, published, pending = _failed_rows(d, a, 1)
    assert [(r.id, r.attempts, r.last_error) for r in outbox.failed()] == [(failed[0], 1, "ConnectionError")]
    before = _snapshot()
    result = outbox.replay_failed()
    assert result.replayed == failed and result.skipped == []
    after = _snapshot()
    assert after[failed[0]][1:5] == (0, None, None, None)
    assert after[failed[0]][0] == before[failed[0]][0] and after[failed[0]][5] == before[failed[0]][5], "the stored event is not changed"
    assert {k: v for k, v in after.items() if k != failed[0]} == {k: v for k, v in before.items() if k != failed[0]}, "no other row changes"
    assert asyncio.run(_relay(d)) == 2  # the replayed row and the pending one
    assert sorted(json.loads(b)["id"] for _, b, _ in a.published) == sorted([failed[0], pending])
    assert asyncio.run(_relay(d)) == 0 and len(a.published) == 2, "published once"
    assert outbox.failed() == []


def test_replay_by_id_touches_only_that_row_and_refuses_rows_that_are_not_failed(memory_dispatch) -> None:  # type: ignore[no-untyped-def]
    d, a = memory_dispatch
    failed, published, pending = _failed_rows(d, a, 2)
    before = _snapshot()
    result = outbox.replay_failed([failed[1], published, pending, "no-such-id"])
    assert result.replayed == [failed[1]] and result.skipped == sorted([published, pending, "no-such-id"])
    after = _snapshot()
    assert after[failed[1]][1:5] == (0, None, None, None)
    assert {k: v for k, v in after.items() if k != failed[1]} == {k: v for k, v in before.items() if k != failed[1]}, \
        "the other failed row, the published row and the pending row are untouched"
    assert outbox.replay_failed([published]).replayed == [], "a published row is never replayed"
    assert _snapshot() == after


def test_the_management_command_lists_and_replays_without_printing_payloads(memory_dispatch) -> None:  # type: ignore[no-untyped-def]
    import io

    from django.core.management.base import CommandError

    d, a = memory_dispatch
    failed, published, pending = _failed_rows(d, a, 2)
    out = io.StringIO()
    call_command("pso_outbox", "failed", stdout=out)
    assert failed[0] in out.getvalue() and failed[1] in out.getvalue() and "2 failed outbox event(s)" in out.getvalue() and "f-0" not in out.getvalue()
    out = io.StringIO()
    with pytest.raises(CommandError, match=published):
        call_command("pso_outbox", "replay", "--id", failed[0], "--id", published, stdout=out)
    assert f"replayed 1 failed outbox event(s): {failed[0]}" in out.getvalue()
    out = io.StringIO()
    call_command("pso_outbox", "replay", "--all", stdout=out)
    assert f"replayed 1 failed outbox event(s): {failed[1]}" in out.getvalue()
    with pytest.raises(CommandError):
        call_command("pso_outbox", "replay")  # neither --all nor --id: refused
    assert asyncio.run(_relay(d)) == 3 and len(a.published) == 3
