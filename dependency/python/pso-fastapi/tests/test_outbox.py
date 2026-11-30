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
