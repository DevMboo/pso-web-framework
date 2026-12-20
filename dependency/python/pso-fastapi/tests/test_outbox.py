"""The transactional outbox of pso-fastapi (SQLAlchemy): the event commits with the data, a rolled-back transaction leaves nothing, and the relay
publishes committed events exactly as the TypeScript, Java, .NET and PHP runtimes do."""

from __future__ import annotations

import asyncio
import json

from sqlalchemy import String, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.orm import Mapped, mapped_column

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.events import EventDecl, EventRegistry
from pso.outbox import OutboxRelay
from pso.settings import DispatchSettings
from pso_fastapi.database import Outbox, OutboxRecord, PsoBase, SqlAlchemyOutboxStore


class Product(PsoBase):
    __tablename__ = "products"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    name: Mapped[str] = mapped_column(String(80))


def dispatch() -> tuple[Dispatch, MemoryAdapter]:
    reg = EventRegistry()
    reg.add(EventDecl("catalog.product-created", 1, "catalog", {"type": "object", "required": ["productId"], "properties": {"productId": {"type": "string"}}}, key="productId"))
    a = MemoryAdapter()
    return Dispatch(source="catalog", settings=DispatchSettings(enabled=True, provider="memory"), adapter=a, registry=reg), a


def test_the_event_commits_with_the_data_and_is_relayed() -> None:
    async def main() -> None:
        engine = create_async_engine("sqlite+aiosqlite://")
        async with engine.begin() as c:
            await c.run_sync(PsoBase.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        d, a = dispatch()
        await d.start(consume=False)
        # committed: data and event together
        async with sessions() as s, s.begin():
            s.add(Product(id="p-1", name="Desk"))
            eid = await Outbox(s, d).publish("catalog.product-created", {"productId": "p-1"})
        # rolled back: neither the data nor the event exist
        try:
            async with sessions() as s, s.begin():
                s.add(Product(id="p-2", name="Lamp"))
                await Outbox(s, d).publish("catalog.product-created", {"productId": "p-2"})
                raise RuntimeError("the business operation failed")
        except RuntimeError:
            pass
        async with sessions() as s:
            rows = (await s.execute(select(OutboxRecord))).scalars().all()
            assert [r.id for r in rows] == [eid] and rows[0].published_at is None
            assert (await s.execute(select(Product.id))).scalars().all() == ["p-1"]
        assert a.published == [], "nothing reaches the broker before the relay runs"
        relay = OutboxRelay(d, SqlAlchemyOutboxStore(sessions))
        assert await relay.relay_once() == 1
        assert len(a.published) == 1 and a.published[0][0] == "catalog"
        env = json.loads(a.published[0][1])
        assert env["id"] == eid and env["source"] == "catalog" and env["payload"] == {"productId": "p-1"}
        async with sessions() as s:
            assert (await s.execute(select(OutboxRecord))).scalars().one().published_at is not None
        assert await relay.relay_once() == 0, "a relayed event is not published again"
        await d.stop()
        await engine.dispose()
    asyncio.run(main())


def test_a_durable_channel_event_is_stored_with_the_data_and_relayed_as_channels_publish() -> None:
    from pso.channels import CHANNELS_EVENT

    async def main() -> None:
        engine = create_async_engine("sqlite+aiosqlite://")
        async with engine.begin() as c:
            await c.run_sync(PsoBase.metadata.create_all)
        sessions = async_sessionmaker(engine, expire_on_commit=False)
        reg = EventRegistry()
        reg.add(EventDecl(CHANNELS_EVENT, 1, "channels-events", {"type": "object", "required": ["channel", "payload"]}, key="channel"))
        a = MemoryAdapter()
        d = Dispatch(source="intelligence", settings=DispatchSettings(enabled=True, provider="memory"), adapter=a, registry=reg)
        await d.start(consume=False)
        async with sessions() as s, s.begin():
            s.add(Product(id="p-9", name="Desk"))
            cid = await Outbox(s, d).publish_channel("products", "product.scored", {"productId": "p-9"})
        assert a.published == []
        assert await OutboxRelay(d, SqlAlchemyOutboxStore(sessions)).relay_once() == 1
        channel, body, _ = a.published[0]
        env = json.loads(body)
        assert channel == "channels-events" and env["type"] == CHANNELS_EVENT
        assert env["payload"]["id"] == cid and env["payload"]["channel"] == "products" and env["payload"]["source"] == "intelligence"
        await d.stop()
    asyncio.run(main())


async def _with_failed_rows(n: int):  # type: ignore[no-untyped-def]
    """n committed events the relay gave up on (the broker refused every attempt), plus one published and one pending row."""
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as c:
        await c.run_sync(PsoBase.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    d, a = dispatch()
    await d.start(consume=False)
    ok = a.publish_raw

    async def down(*args, **kw):  # type: ignore[no-untyped-def]
        raise ConnectionError("broker down")
    failed: list[str] = []
    async with sessions() as s, s.begin():
        for i in range(n):
            failed.append(await Outbox(s, d).publish("catalog.product-created", {"productId": f"f-{i}"}))
    a.publish_raw = down  # type: ignore[method-assign]
    relay = OutboxRelay(d, SqlAlchemyOutboxStore(sessions), max_attempts=1)
    assert await relay.relay_once() == 0 and relay.gave_up == n
    a.publish_raw = ok  # type: ignore[method-assign]
    async with sessions() as s, s.begin():
        published = await Outbox(s, d).publish("catalog.product-created", {"productId": "ok"})
    assert await relay.relay_once() == 1
    async with sessions() as s, s.begin():
        pending = await Outbox(s, d).publish("catalog.product-created", {"productId": "later"})
    a.published.clear()
    return engine, sessions, d, a, relay, failed, published, pending


async def _snapshot(sessions) -> dict[str, tuple]:  # type: ignore[no-untyped-def]
    async with sessions() as s:
        rows = (await s.execute(select(OutboxRecord))).scalars().all()
        return {r.id: (r.envelope, r.attempts, r.last_error, r.published_at, r.failed_at, r.created_at, r.next_attempt_at) for r in rows}


def test_a_failed_row_is_replayed_and_published_once_with_its_original_id() -> None:
    async def main() -> None:
        engine, sessions, d, a, relay, failed, published, pending = await _with_failed_rows(1)
        store = SqlAlchemyOutboxStore(sessions)
        listed = await store.failed()
        assert [(r.id, r.attempts, r.last_error) for r in listed] == [(failed[0], 1, "ConnectionError")]
        before = await _snapshot(sessions)
        result = await store.replay_failed()
        assert result.replayed == failed and result.skipped == []
        after = await _snapshot(sessions)
        envelope, attempts, error, published_at, failed_at, created_at, _ = after[failed[0]]
        assert (attempts, error, published_at, failed_at) == (0, None, None, None)
        assert envelope == before[failed[0]][0] and created_at == before[failed[0]][5], "the stored event is not changed"
        assert {k: v for k, v in after.items() if k != failed[0]} == {k: v for k, v in before.items() if k != failed[0]}, "no other row changes"
        assert await relay.relay_once() == 2  # the replayed row and the pending one
        assert sorted(json.loads(b)["id"] for _, b, _ in a.published) == sorted([failed[0], pending])
        assert await relay.relay_once() == 0 and len(a.published) == 2, "published once"
        assert await store.failed() == []
        await d.stop()
        await engine.dispose()
    asyncio.run(main())


def test_replay_by_id_touches_only_that_row_and_refuses_rows_that_are_not_failed() -> None:
    async def main() -> None:
        engine, sessions, d, a, relay, failed, published, pending = await _with_failed_rows(2)
        store = SqlAlchemyOutboxStore(sessions)
        before = await _snapshot(sessions)
        result = await store.replay_failed([failed[1], published, pending, "no-such-id"])
        assert result.replayed == [failed[1]] and result.skipped == sorted([published, pending, "no-such-id"])
        after = await _snapshot(sessions)
        assert after[failed[1]][1:5] == (0, None, None, None)
        assert {k: v for k, v in after.items() if k != failed[1]} == {k: v for k, v in before.items() if k != failed[1]}, \
            "the other failed row, the published row and the pending row are untouched"
        assert (await store.replay_failed([published])).replayed == [], "a published row is never replayed"
        assert await _snapshot(sessions) == after
        await d.stop()
        await engine.dispose()
    asyncio.run(main())


def test_the_operator_command_lists_and_replays_without_printing_payloads() -> None:
    import io

    from pso_fastapi.outbox import run

    async def main() -> None:
        engine, sessions, d, a, relay, failed, published, pending = await _with_failed_rows(2)
        store = SqlAlchemyOutboxStore(sessions)
        out = io.StringIO()
        assert await run(["failed"], store, out) == 0
        text = out.getvalue()
        assert failed[0] in text and failed[1] in text and "2 failed outbox event(s)" in text and "f-0" not in text, "ids, never payloads"
        out = io.StringIO()
        assert await run(["replay", "--id", failed[0], "--id", published], store, out) == 1, "a requested id that is not failed is reported"
        assert f"replayed 1 failed outbox event(s): {failed[0]}" in out.getvalue() and published in out.getvalue()
        out = io.StringIO()
        assert await run(["replay", "--all"], store, out) == 0
        assert f"replayed 1 failed outbox event(s): {failed[1]}" in out.getvalue()
        assert await relay.relay_once() == 3 and len(a.published) == 3
        await d.stop()
        await engine.dispose()
    asyncio.run(main())


def test_the_operator_command_requires_an_explicit_scope() -> None:
    import pytest

    from pso_fastapi.outbox import main

    with pytest.raises(SystemExit) as e:
        main(["replay"])  # neither --all nor --id: refused before anything is read
    assert e.value.code == 2
