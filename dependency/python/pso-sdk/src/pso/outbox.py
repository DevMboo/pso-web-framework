"""The transactional outbox, with the table and guarantees of the Spring starter (``pso_outbox``).

The application stores the event in the SAME database transaction that changes its data; a relay publishes pending rows afterwards
and marks them published only after the broker acknowledged them. An event is never lost once its transaction committed; it may be
published more than once (a crash between the acknowledgement and the update), always with the same event id, so consumers
deduplicate on it. Several relays may run at once: rows are locked with ``FOR UPDATE SKIP LOCKED``, never shared.

A row the relay gave up on (``failed_at`` set after the maximum number of attempts) is kept. Once the cause is fixed an operator REPLAYS
it: the row becomes pending again (``attempts`` 0, ``last_error`` and ``failed_at`` cleared, due now) and the relay publishes it as usual,
with the same event id. Only failed, unpublished rows are replayed; anything else is left untouched. Each framework store implements it
(``replay_failed``) and its admin command calls it.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Protocol

from .dispatch.runtime import Dispatch

log = logging.getLogger("pso.outbox")

TABLE_SQL = """CREATE TABLE IF NOT EXISTS pso_outbox (
    id              VARCHAR(128) PRIMARY KEY,
    channel         VARCHAR(100)  NOT NULL,
    event_key       VARCHAR(256),
    envelope        TEXT          NOT NULL,
    created_at      TIMESTAMP     NOT NULL,
    attempts        INTEGER       NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP     NOT NULL,
    last_error      VARCHAR(200),
    published_at    TIMESTAMP,
    failed_at       TIMESTAMP
);
CREATE INDEX IF NOT EXISTS pso_outbox_pending ON pso_outbox (next_attempt_at) WHERE published_at IS NULL AND failed_at IS NULL;"""


@dataclass(frozen=True)
class OutboxRow:
    id: str
    channel: str
    event_key: str | None
    envelope: str
    attempts: int


@dataclass(frozen=True)
class FailedOutboxRow:
    """A row the relay gave up on (``failed_at`` set), as an operator sees it: never the envelope (it holds the payload)."""
    id: str
    channel: str
    attempts: int
    last_error: str | None
    created_at: datetime | None
    failed_at: datetime | None


@dataclass(frozen=True)
class ReplayResult:
    """What an outbox replay did: ``replayed`` rows are pending again; ``skipped`` are requested ids that were not failed (unknown, still
    pending or already published) and were left untouched."""
    replayed: list[str]
    skipped: list[str]


def replay_result(found: list[str], requested: list[str] | None) -> ReplayResult:
    """Builds the result of a replay and writes its audit line (ids and counts only: never a payload)."""
    replayed = sorted(found)
    skipped = sorted(set(requested) - set(found)) if requested is not None else []
    log.warning("outbox events replayed by an operator", extra={"pso": {"replayed": replayed, "count": len(replayed), "skipped": skipped,
                                                                         "scope": "all failed" if requested is None else "ids"}})
    return ReplayResult(replayed, skipped)


class OutboxStore(Protocol):
    """The database side, implemented with the framework's own data access (SQLAlchemy session, Django ORM)."""

    async def pending(self, limit: int) -> "PendingBatch": ...


class PendingBatch(Protocol):
    rows: list[OutboxRow]

    async def published(self, row_id: str, at: datetime) -> None: ...
    async def failed(self, row_id: str, attempts: int, error: str, next_attempt_at: datetime | None, gave_up_at: datetime | None) -> None: ...
    async def commit(self) -> None: ...
    async def rollback(self) -> None: ...


def utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)  # the column is TIMESTAMP (UTC by convention), like the Spring table


class OutboxRelay:
    def __init__(self, dispatch: Dispatch, store: OutboxStore, *, batch_size: int = 50, max_attempts: int = 20, poll_ms: int = 1000, backoff_ms: int = 2000) -> None:
        self.dispatch = dispatch
        self.store = store
        self.batch_size = batch_size
        self.max_attempts = max_attempts
        self.poll_ms = poll_ms
        self.backoff_ms = backoff_ms
        self.relayed = 0
        self.failures = 0
        self.gave_up = 0
        self._task: asyncio.Task[None] | None = None
        self._running = False

    async def relay_once(self) -> int:
        batch = await self.store.pending(self.batch_size)
        done = 0
        try:
            for r in batch.rows:
                body = r.envelope.encode("utf-8")
                try:
                    # signed at relay time over the exact bytes sent, like a direct publish
                    await self.dispatch.adapter.publish_raw(r.channel, body, key=r.event_key, headers=self.dispatch.signature_headers(r.channel, body), timeout_ms=15_000,
                                                            id=r.id, routing_key=_type_of(r.envelope))
                    await batch.published(r.id, utcnow())
                    self.relayed += 1
                    done += 1
                except Exception as ex:  # noqa: BLE001 - the row is retried later; nothing is lost
                    attempts = r.attempts + 1
                    self.failures += 1
                    give_up = attempts >= self.max_attempts
                    if give_up:
                        self.gave_up += 1
                        log.error("outbox event given up after the maximum number of attempts", extra={"pso": {"id": r.id, "channel": r.channel, "attempts": attempts}})
                    delay = min(300_000, self.backoff_ms * 2 ** min(attempts, 8))
                    await batch.failed(r.id, attempts, type(ex).__name__[:200], None if give_up else utcnow() + timedelta(milliseconds=delay), utcnow() if give_up else None)
            await batch.commit()
        except Exception:
            await batch.rollback()
            raise
        return done

    async def run(self) -> None:
        self._running = True
        while self._running:
            try:
                n = await self.relay_once()
            except asyncio.CancelledError:
                raise
            except Exception as ex:  # noqa: BLE001 - database unavailable: try again at the next poll
                log.warning("outbox relay pass failed", extra={"pso": {"error": type(ex).__name__}})
                n = 0
            if n < self.batch_size:
                await asyncio.sleep(self.poll_ms / 1000)

    def start(self) -> None:
        self._task = asyncio.get_running_loop().create_task(self.run())

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
            self._task = None


def _type_of(envelope_text: str) -> str:
    """The event type of a stored envelope (the RabbitMQ routing key), read without re-serializing the stored bytes."""
    marker = '"type":"'
    i = envelope_text.find(marker)
    if i < 0:
        return "dead"
    j = envelope_text.find('"', i + len(marker))
    return envelope_text[i + len(marker) : j]
