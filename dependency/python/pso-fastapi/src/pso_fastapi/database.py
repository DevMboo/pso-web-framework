"""PostgreSQL through SQLAlchemy 2 (asyncio + asyncpg), configured from the PSO environment, plus the transactional outbox.

The engine is created once per application and disposed at shutdown; a request gets an ``AsyncSession`` through the
:func:`session` dependency. Schema changes are Alembic migrations (``pso make:migration``), never ``create_all``.
"""

from __future__ import annotations

import ssl
from datetime import datetime
from typing import Any, AsyncIterator, Sequence

from fastapi import Request
from sqlalchemy import DateTime, Integer, String, Text, select, text, update
from sqlalchemy.engine import URL
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from pso.dispatch.runtime import Dispatch
from pso.errors import DispatchError
from pso.outbox import FailedOutboxRow, OutboxRow, ReplayResult, replay_result, utcnow
from pso.settings import PsoSettings


class PsoBase(DeclarativeBase):
    """Declarative base of PSO's own tables (the application keeps its own base for its models)."""


class OutboxRecord(PsoBase):
    __tablename__ = "pso_outbox"
    id: Mapped[str] = mapped_column(String(128), primary_key=True)
    channel: Mapped[str] = mapped_column(String(100))
    event_key: Mapped[str | None] = mapped_column(String(256), nullable=True)
    envelope: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime] = mapped_column(DateTime)
    last_error: Mapped[str | None] = mapped_column(String(200), nullable=True)
    published_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    failed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


def database_url(s: PsoSettings, driver: str = "postgresql+asyncpg") -> URL:
    d = s.database
    return URL.create(driver, username=d.user or None, password=d.password or None, host=d.host, port=d.port, database=d.name)


def create_engine(s: PsoSettings) -> AsyncEngine:
    d = s.database
    connect_args: dict[str, Any] = {}
    if d.sslmode in ("require", "verify-ca", "verify-full"):
        ctx = ssl.create_default_context()
        if d.sslmode == "require":
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        connect_args["ssl"] = ctx
    connect_args["server_settings"] = {"timezone": "UTC", "application_name": s.service}
    return create_async_engine(database_url(s), pool_size=d.pool_size, pool_pre_ping=True, connect_args=connect_args)


async def session(request: Request) -> AsyncIterator[AsyncSession]:
    """``session: AsyncSession = Depends(session)``. Commit is explicit (``async with session.begin():``)."""
    maker: async_sessionmaker[AsyncSession] = request.app.state.pso_sessions
    async with maker() as s:
        yield s


class Outbox:
    """Stores events in the caller's transaction: ``await Outbox(session, dispatch).publish("orders.placed", {...})``."""

    def __init__(self, s: AsyncSession, dispatch: Dispatch | None) -> None:
        self._s = s
        self._d = dispatch

    async def publish(self, type: str, payload: Any, *, key: str | None = None, causation_id: str | None = None) -> str:
        if self._d is None:
            raise DispatchError("PSO_DISPATCH_DISABLED", f'cannot store "{type}" in the outbox: dispatch is disabled (PSO_DISPATCH_ENABLED=false); the transaction was not completed')
        p = self._d.prepare(type, payload, key=key, causation_id=causation_id)
        now = utcnow()
        self._s.add(OutboxRecord(id=p.envelope.id, channel=p.channel, event_key=p.key, envelope=p.body.decode("utf-8"), created_at=now, attempts=0, next_attempt_at=now))
        return p.envelope.id

    async def publish_channel(self, channel: str, type: str, payload: Any, *, id: str | None = None) -> str:
        """A durable PSO Channels event stored in the caller's transaction (relayed at least once). Returns the channel event id."""
        if self._d is None:
            raise DispatchError("PSO_DISPATCH_DISABLED", "cannot store a channel event: dispatch is disabled (PSO_DISPATCH_ENABLED=false)")
        from pso.channels import CHANNELS_EVENT
        m = self._d.channel_message(channel, type, payload, id=id)
        await self.publish(CHANNELS_EVENT, m, key=channel)
        return m["id"]


class _Batch:
    def __init__(self, s: AsyncSession, rows: list[OutboxRow]) -> None:
        self._s = s
        self.rows = rows

    async def published(self, row_id: str, at: datetime) -> None:
        await self._s.execute(update(OutboxRecord).where(OutboxRecord.id == row_id).values(published_at=at, last_error=None))

    async def failed(self, row_id: str, attempts: int, error: str, next_attempt_at: datetime | None, gave_up_at: datetime | None) -> None:
        values: dict[str, Any] = {"attempts": attempts, "last_error": error}
        if next_attempt_at is not None:
            values["next_attempt_at"] = next_attempt_at
        if gave_up_at is not None:
            values["failed_at"] = gave_up_at
        await self._s.execute(update(OutboxRecord).where(OutboxRecord.id == row_id).values(**values))

    async def commit(self) -> None:
        await self._s.commit()
        await self._s.close()

    async def rollback(self) -> None:
        await self._s.rollback()
        await self._s.close()


class SqlAlchemyOutboxStore:
    def __init__(self, maker: async_sessionmaker[AsyncSession]) -> None:
        self._maker = maker

    async def pending(self, limit: int) -> _Batch:
        s = self._maker()
        q = (select(OutboxRecord.id, OutboxRecord.channel, OutboxRecord.event_key, OutboxRecord.envelope, OutboxRecord.attempts)
             .where(OutboxRecord.published_at.is_(None), OutboxRecord.failed_at.is_(None), OutboxRecord.next_attempt_at <= utcnow())
             .order_by(OutboxRecord.created_at).limit(limit).with_for_update(skip_locked=True))
        rows = [OutboxRow(r.id, r.channel, r.event_key, r.envelope, r.attempts) for r in (await s.execute(q)).all()]
        return _Batch(s, rows)

    async def failed(self, limit: int = 100) -> list[FailedOutboxRow]:
        """The rows the relay gave up on, oldest first (never the envelope: it holds the payload)."""
        async with self._maker() as s:
            q = (select(OutboxRecord.id, OutboxRecord.channel, OutboxRecord.attempts, OutboxRecord.last_error, OutboxRecord.created_at, OutboxRecord.failed_at)
                 .where(OutboxRecord.failed_at.is_not(None), OutboxRecord.published_at.is_(None)).order_by(OutboxRecord.failed_at).limit(limit))
            return [FailedOutboxRow(r.id, r.channel, r.attempts, r.last_error, r.created_at, r.failed_at) for r in (await s.execute(q)).all()]

    async def replay_failed(self, ids: Sequence[str] | None = None) -> ReplayResult:
        """Makes failed rows pending again (``attempts`` 0, error and ``failed_at`` cleared, due now) so the relay publishes them with
        their original event id. ``ids=None`` replays every failed row; otherwise only those ids, and only if they are failed and
        unpublished (any other id is reported in ``skipped`` and left untouched)."""
        requested = None if ids is None else list(dict.fromkeys(ids))
        failed_rows = (OutboxRecord.failed_at.is_not(None), OutboxRecord.published_at.is_(None))
        found: list[str] = []
        async with self._maker() as s, s.begin():
            if requested is None:
                found = list((await s.execute(select(OutboxRecord.id).where(*failed_rows).with_for_update())).scalars())
            else:
                for i in range(0, len(requested), 500):
                    chunk = requested[i : i + 500]
                    found += list((await s.execute(select(OutboxRecord.id).where(OutboxRecord.id.in_(chunk), *failed_rows).with_for_update())).scalars())
            for i in range(0, len(found), 500):
                await s.execute(update(OutboxRecord).where(OutboxRecord.id.in_(found[i : i + 500]), *failed_rows)
                                .values(attempts=0, last_error=None, failed_at=None, next_attempt_at=utcnow()))
        return replay_result(found, requested)


async def ping(engine: AsyncEngine) -> tuple[bool, str]:
    async with engine.connect() as c:
        await c.execute(text("SELECT 1"))
    return True, "postgresql"
