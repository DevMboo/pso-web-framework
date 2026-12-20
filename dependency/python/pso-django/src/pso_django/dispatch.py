"""PSO Dispatch for Django: the transactional outbox (recommended), a synchronous publisher, and handler registration.

Views run synchronously, so the recommended way to publish is the outbox: the event is stored in the SAME transaction as the data and
the ``pso_worker`` process relays it, so it is never lost and never published for a rolled-back change::

    with transaction.atomic():
        order = Order.objects.create(...)
        outbox.publish("orders.placed", {"orderId": str(order.id), "total": str(order.total)})

Consumers are functions in an app's ``handlers.py`` registered with :func:`handler`; they run in ``manage.py pso_worker`` (a separate
process of the same image), never inside a web worker.
"""

from __future__ import annotations

import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Sequence

from django.db import transaction
from django.utils import timezone as dj_tz

from pso.dispatch.adapter import PublishResult
from pso.dispatch.runtime import Dispatch, Handler
from pso.errors import DispatchError
from pso.outbox import FailedOutboxRow, OutboxRow, ReplayResult, replay_result

from .apps import service
from .models import OutboxEvent

_handlers: list[tuple[str, Handler, dict[str, Any]]] = []


def handler(event: str, **options: Any) -> Callable[[Handler], Handler]:
    """``@handler("orders.placed")`` on ``def on_placed(payload, ctx)``: a Dispatch consumer run by ``pso_worker``."""
    def deco(fn: Handler) -> Handler:
        _handlers.append((event, fn, options))
        return fn
    return deco


def registered_handlers() -> list[tuple[str, Handler, dict[str, Any]]]:
    return list(_handlers)


def _runtime() -> Dispatch:
    d = service().dispatch
    if d is None:
        raise DispatchError("PSO_DISPATCH_DISABLED", "Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false)")
    return d


class _Outbox:
    def publish(self, type: str, payload: Any, *, key: str | None = None, causation_id: str | None = None) -> str:
        """Stores the event in the current transaction (call it inside ``transaction.atomic()``)."""
        conn = transaction.get_connection()
        if not conn.in_atomic_block:
            raise DispatchError("PSO_DISPATCH_OUTBOX_TRANSACTION", f'outbox.publish("{type}") must run inside transaction.atomic(): the event must commit with the data')
        p = _runtime().prepare(type, payload, key=key, causation_id=causation_id)
        now = dj_tz.now()
        OutboxEvent.objects.create(id=p.envelope.id, channel=p.channel, event_key=p.key, envelope=p.body.decode("utf-8"), created_at=now, attempts=0, next_attempt_at=now)
        return p.envelope.id

    def publish_channel(self, channel: str, type: str, payload: Any, *, id: str | None = None) -> str:
        """A durable PSO Channels event stored in the current transaction (inside ``transaction.atomic()``). Returns the channel event id."""
        from pso.channels import CHANNELS_EVENT
        m = _runtime().channel_message(channel, type, payload, id=id)
        self.publish(CHANNELS_EVENT, m, key=channel)
        return m["id"]

    def failed(self, limit: int = 100) -> list[FailedOutboxRow]:
        """The rows the relay gave up on, oldest first (never the envelope: it holds the payload)."""
        qs = OutboxEvent.objects.filter(failed_at__isnull=False, published_at__isnull=True).order_by("failed_at")[:limit]
        return [FailedOutboxRow(r.id, r.channel, r.attempts, r.last_error, r.created_at, r.failed_at)
                for r in qs.only("id", "channel", "attempts", "last_error", "created_at", "failed_at")]

    def replay_failed(self, ids: Sequence[str] | None = None) -> ReplayResult:
        """Makes failed rows pending again (``attempts`` 0, error and ``failed_at`` cleared, due now) so ``pso_worker`` publishes them
        with their original event id. ``ids=None`` replays every failed row; otherwise only those ids, and only if they are failed and
        unpublished (any other id is reported in ``skipped`` and left untouched). ``manage.py pso_outbox`` is the command."""
        requested = None if ids is None else list(dict.fromkeys(ids))
        failed_rows = OutboxEvent.objects.filter(failed_at__isnull=False, published_at__isnull=True)
        found: list[str] = []
        with transaction.atomic():
            if requested is None:
                found = list(failed_rows.select_for_update().values_list("id", flat=True))
            else:
                for i in range(0, len(requested), 500):
                    found += list(failed_rows.filter(id__in=requested[i : i + 500]).select_for_update().values_list("id", flat=True))
            for i in range(0, len(found), 500):
                failed_rows.filter(id__in=found[i : i + 500]).update(attempts=0, last_error=None, failed_at=None, next_attempt_at=dj_tz.now())
        return replay_result(found, requested)


outbox = _Outbox()


class _Bridge:
    """One event loop thread per process for direct (non-transactional) publishing from synchronous code."""

    def __init__(self) -> None:
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock = threading.Lock()

    def _ensure(self) -> asyncio.AbstractEventLoop:
        with self._lock:
            if self._loop is None:
                loop = asyncio.new_event_loop()
                threading.Thread(target=loop.run_forever, name="pso-dispatch", daemon=True).start()
                asyncio.run_coroutine_threadsafe(_runtime().start(consume=False), loop).result(30)
                self._loop = loop
            return self._loop

    def publish(self, type: str, payload: Any, **kw: Any) -> PublishResult:
        return asyncio.run_coroutine_threadsafe(_runtime().publish(type, payload, **kw), self._ensure()).result(30)


_bridge = _Bridge()


def publish(type: str, payload: Any, **kw: Any) -> PublishResult:
    """Publishes now, outside any transaction (the broker acknowledged when this returns). Prefer :data:`outbox` for data changes."""
    return _bridge.publish(type, payload, **kw)


def publish_channel(channel: str, type: str, payload: Any, *, id: str | None = None) -> str:
    """Best effort: a PSO Channels event sent now (lost if the broker is down). Prefer ``outbox.publish_channel`` for data changes."""
    from pso.channels import CHANNELS_EVENT
    m = _runtime().channel_message(channel, type, payload, id=id)
    _bridge.publish(CHANNELS_EVENT, m, key=channel)
    return m["id"]


class _Batch:
    """One relay pass in ONE database transaction on ONE thread (the ORM's transaction belongs to the thread that opened it)."""

    def __init__(self, pool: ThreadPoolExecutor, atomic: Any, rows: list[OutboxRow]) -> None:
        self._pool = pool
        self._atomic = atomic
        self.rows = rows

    async def _run(self, fn: Callable[[], Any]) -> Any:
        return await asyncio.get_running_loop().run_in_executor(self._pool, fn)

    async def published(self, row_id: str, at: datetime) -> None:
        await self._run(lambda: OutboxEvent.objects.filter(id=row_id).update(published_at=at.replace(tzinfo=timezone.utc), last_error=None))

    async def failed(self, row_id: str, attempts: int, error: str, next_attempt_at: datetime | None, gave_up_at: datetime | None) -> None:
        values: dict[str, Any] = {"attempts": attempts, "last_error": error}
        if next_attempt_at is not None:
            values["next_attempt_at"] = next_attempt_at.replace(tzinfo=timezone.utc)
        if gave_up_at is not None:
            values["failed_at"] = gave_up_at.replace(tzinfo=timezone.utc)
        await self._run(lambda: OutboxEvent.objects.filter(id=row_id).update(**values))

    async def commit(self) -> None:
        await self._run(lambda: self._atomic.__exit__(None, None, None))

    async def rollback(self) -> None:
        err = RuntimeError("relay pass failed")
        await self._run(lambda: self._atomic.__exit__(RuntimeError, err, None))


class DjangoOutboxStore:
    def __init__(self) -> None:
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pso-outbox")

    async def pending(self, limit: int) -> _Batch:
        def load() -> tuple[Any, list[OutboxRow]]:
            atomic = transaction.atomic()
            atomic.__enter__()
            try:
                qs = (OutboxEvent.objects.select_for_update(skip_locked=True)
                      .filter(published_at__isnull=True, failed_at__isnull=True, next_attempt_at__lte=dj_tz.now()).order_by("created_at")[:limit])
                return atomic, [OutboxRow(r.id, r.channel, r.event_key, r.envelope, r.attempts) for r in qs]
            except BaseException as ex:
                atomic.__exit__(type(ex), ex, None)
                raise
        atomic, rows = await asyncio.get_running_loop().run_in_executor(self._pool, load)
        return _Batch(self._pool, atomic, rows)

    def close(self) -> None:
        self._pool.shutdown(wait=True)


def outbox_backlog() -> int:
    return OutboxEvent.objects.filter(published_at__isnull=True, failed_at__isnull=True, created_at__lte=dj_tz.now() - timedelta(seconds=0)).count()
