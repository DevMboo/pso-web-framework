"""Kafka (and Redpanda) transport, identical in behaviour to the TypeScript and Java implementations.

Topic = channel, message key = the event key (ordering per key / partition, never global), producer ``acks=all`` with idempotence,
consumer groups reading from the earliest offset, offsets committed only AFTER the handler succeeded or the message was
dead-lettered (``<channel>.dlq`` topic). A message being retried blocks the later messages of its partition.
"""

from __future__ import annotations

import asyncio
import time

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer, TopicPartition
from aiokafka.admin import AIOKafkaAdminClient, NewTopic
from aiokafka.errors import TopicAlreadyExistsError

from ..errors import DispatchError
from .adapter import Delivery, Health, PublishResult, Subscription
from .retry import DUE_HEADER, kafka_retry_group, kafka_retry_topic

ACK = "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)"


class _Handle:
    def __init__(self, consumer: AIOKafkaConsumer) -> None:
        self.consumer = consumer
        self.task: asyncio.Task[None] | None = None
        self.running = True
        self.in_flight = 0
        #: delayed redelivery: the consumer of the group's retry-tier topics (group id "<group>.retry") and its loop
        self.retry_consumer: AIOKafkaConsumer | None = None
        self.retry_task: asyncio.Task[None] | None = None

    async def stop(self, timeout_ms: int) -> None:
        self.running = False
        end = asyncio.get_running_loop().time() + timeout_ms / 1000
        while self.in_flight > 0 and asyncio.get_running_loop().time() < end:
            await asyncio.sleep(0.02)
        for t in (self.task, self.retry_task):
            if t:
                t.cancel()
                try:
                    await t
                except (asyncio.CancelledError, Exception):  # noqa: BLE001
                    pass
        for c in (self.consumer, self.retry_consumer):
            if c is None:
                continue
            try:
                await c.stop()
            except Exception:  # noqa: BLE001
                pass


class KafkaAdapter:
    provider = "kafka"
    publish_ack = ACK
    delayed_retry = True

    def __init__(self, brokers: list[str] | tuple[str, ...], *, client_id: str, topic_creation: str = "auto", partitions: int = 1, replication_factor: int = 1,
                 ssl_context: object | None = None) -> None:
        self._brokers = ",".join(brokers)
        self._client_id = client_id
        self._creation = topic_creation
        self._partitions = partitions
        self._rf = replication_factor
        self._ssl = ssl_context
        self._producer: AIOKafkaProducer | None = None
        self._admin: AIOKafkaAdminClient | None = None
        self._topics: set[str] = set()
        self._handles: list[_Handle] = []

    def _kw(self) -> dict[str, object]:
        return {"bootstrap_servers": self._brokers, "client_id": self._client_id, **({"security_protocol": "SSL", "ssl_context": self._ssl} if self._ssl else {})}

    async def connect(self) -> None:
        try:
            self._producer = AIOKafkaProducer(acks="all", enable_idempotence=True, **self._kw())  # type: ignore[arg-type]
            await asyncio.wait_for(self._producer.start(), 30)
            self._admin = AIOKafkaAdminClient(**self._kw())  # type: ignore[arg-type]
            await self._admin.start()
        except Exception as ex:  # noqa: BLE001
            await self.close()
            raise DispatchError("PSO_DISPATCH_CONNECT", f"cannot connect to Kafka ({type(ex).__name__})") from ex

    async def _ensure_topic(self, topic: str) -> None:
        if topic in self._topics or self._admin is None:
            return
        existing = await self._admin.list_topics()
        if topic not in existing:
            if self._creation == "require":
                raise DispatchError("PSO_DISPATCH_TOPOLOGY_MISSING", f'topic "{topic}" does not exist and topic creation is "require"')
            try:
                await self._admin.create_topics([NewTopic(topic, self._partitions, self._rf)])
            except TopicAlreadyExistsError:
                pass
        self._topics.add(topic)

    async def _send(self, topic: str, body: bytes, key: bytes | None, headers: dict[str, str]) -> None:
        """A scheduled retry: same key and body, acks=all (the producer's setting)."""
        if self._producer is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected")
        await self._ensure_topic(topic)
        await asyncio.wait_for(self._producer.send_and_wait(topic, body, key=key, headers=[(k, v.encode("utf-8")) for k, v in headers.items()]), 30)

    async def publish_raw(self, channel: str, body: bytes, *, key: str | None = None, headers: dict[str, str] | None = None, timeout_ms: int | None = None,
                          id: str | None = None, routing_key: str | None = None) -> PublishResult:
        if self._producer is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected")
        await self._ensure_topic(channel)
        hdrs = [(k, v.encode("utf-8")) for k, v in (headers or {}).items()]
        last: Exception | None = None
        for attempt in range(7):  # metadata is briefly inconsistent while a topic is created
            try:
                op = self._producer.send_and_wait(channel, body, key=key.encode("utf-8") if key else None, headers=hdrs)
                md = await (asyncio.wait_for(op, timeout_ms / 1000) if timeout_ms else op)
                return PublishResult(id or f"{md.partition}:{md.offset}", channel, "kafka", ACK, f"{md.partition}:{md.offset}")
            except asyncio.TimeoutError:
                raise DispatchError("PSO_DISPATCH_TIMEOUT", f"publish to {channel} timed out") from None
            except Exception as ex:  # noqa: BLE001
                last = ex
                if attempt >= 6 or "NotLeader" not in type(ex).__name__ and "UnknownTopic" not in type(ex).__name__ and "LeaderNotAvailable" not in type(ex).__name__:
                    raise
                await asyncio.sleep(0.2 * (attempt + 1))
        raise DispatchError("PSO_DISPATCH_PUBLISH_FAILED", f"publish to {channel} failed ({type(last).__name__})")

    async def subscribe(self, s: Subscription) -> _Handle:
        await self._ensure_topic(s.channel)
        for ms in s.retry_tiers:  # delayed redelivery: one topic per tier, same creation policy as the channel's topic
            await self._ensure_topic(kafka_retry_topic(s.channel, s.group, ms))
        consumer = AIOKafkaConsumer(s.channel, group_id=s.group, enable_auto_commit=False, auto_offset_reset="earliest", session_timeout_ms=15000,
                                    heartbeat_interval_ms=3000, max_poll_records=max(1, s.batch_size), **self._kw())  # type: ignore[arg-type]
        await consumer.start()
        h = _Handle(consumer)

        async def handle(c: AIOKafkaConsumer, tp: TopicPartition, rec: object) -> bool:
            """One record to the runtime; True once it was acknowledged (committed), False = not acknowledged (redelivered)."""
            done = asyncio.Event()
            outcome = {"acked": False}
            off: int = rec.offset  # type: ignore[attr-defined]

            async def ack() -> None:
                await c.commit({tp: off + 1})
                outcome["acked"] = True
                done.set()

            async def nack() -> None:
                done.set()

            async def retry_later(headers: dict[str, str], delay_ms: int) -> None:
                await self._send(kafka_retry_topic(s.channel, s.group, delay_ms), rec.value or b"", rec.key, headers)  # type: ignore[attr-defined]
                await ack()  # the original offset is committed only after the scheduled copy was acknowledged (acks=all)
            hdrs = {k: v.decode("utf-8", "replace") for k, v in (rec.headers or [])}  # type: ignore[attr-defined]
            h.in_flight += 1
            try:
                await s.on_message(Delivery(s.channel, rec.value or b"", hdrs, ack, nack, retry_later=retry_later if s.retry_tiers else None))  # type: ignore[attr-defined]
                await done.wait()
            except Exception:  # noqa: BLE001
                pass
            finally:
                h.in_flight -= 1
            return outcome["acked"]

        async def loop() -> None:
            while h.running:
                try:
                    batches = await consumer.getmany(timeout_ms=500, max_records=s.batch_size)
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001
                    await asyncio.sleep(0.5)
                    continue
                for tp, records in batches.items():
                    for rec in records:
                        if not h.running:
                            return
                        if not await handle(consumer, tp, rec):
                            # re-deliver from the uncommitted offset: the partition does not move past an unprocessed message
                            consumer.seek(tp, rec.offset)
                            await asyncio.sleep(1)
                            break
        h.task = asyncio.get_running_loop().create_task(loop())
        if s.retry_tiers:
            rc = AIOKafkaConsumer(*(kafka_retry_topic(s.channel, s.group, ms) for ms in s.retry_tiers), group_id=kafka_retry_group(s.group), enable_auto_commit=False,
                                  auto_offset_reset="earliest", session_timeout_ms=15000, heartbeat_interval_ms=3000, max_poll_records=max(1, s.batch_size), **self._kw())  # type: ignore[arg-type]
            await rc.start()
            h.retry_consumer = rc

            def resume(tp: TopicPartition) -> None:
                try:
                    if tp in rc.assignment():
                        rc.resume(tp)
                except Exception:  # noqa: BLE001 - revoked meanwhile: the new owner reads it from the committed offset
                    pass

            async def retry_loop() -> None:
                # a tier topic holds one delay only, so its partitions are ordered by due time: a record not yet due pauses its partition
                # (seek back to it) until the due time; heartbeats go on in the background, other partitions and the main topic keep flowing
                loop_ = asyncio.get_running_loop()
                while h.running:
                    try:
                        batches = await rc.getmany(timeout_ms=500, max_records=s.batch_size)
                    except asyncio.CancelledError:
                        raise
                    except Exception:  # noqa: BLE001
                        await asyncio.sleep(0.5)
                        continue
                    for tp, records in batches.items():
                        for rec in records:
                            if not h.running:
                                return
                            raw = dict(rec.headers or []).get(DUE_HEADER, b"")
                            due = int(raw) if raw.isdigit() else 0
                            wait_ms = due - int(time.time() * 1000)
                            if wait_ms > 0:
                                rc.seek(tp, rec.offset)
                                rc.pause(tp)
                                loop_.call_later(wait_ms / 1000, resume, tp)
                                break
                            if not await handle(rc, tp, rec):
                                rc.seek(tp, rec.offset)
                                await asyncio.sleep(1)
                                break
            h.retry_task = asyncio.get_running_loop().create_task(retry_loop())
        self._handles.append(h)
        return h

    async def _offsets(self, topic: str) -> tuple[list[TopicPartition], dict[TopicPartition, int], dict[TopicPartition, int]]:
        """The partitions of a topic with their start (low watermark) and end offsets, read by a group-less consumer of its own."""
        if self._admin is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected")
        meta = await self._admin.describe_topics([topic])
        parts = [TopicPartition(topic, p["partition"]) for m in meta if m.get("topic") == topic for p in m.get("partitions", [])]
        if not parts:
            raise DispatchError("PSO_DISPATCH_TOPOLOGY_MISSING", "the topic has no partitions")
        probe = getattr(self, "_probe_consumer", None)
        if probe is None:
            probe = AIOKafkaConsumer(enable_auto_commit=False, **self._kw())  # type: ignore[arg-type]
            await probe.start()
            self._probe_consumer = probe
        return parts, await probe.beginning_offsets(parts), await probe.end_offsets(parts)

    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        """BacklogProbe (backlog.py): end offset minus committed offset per partition; a partition the group never committed counts
        from its first retained offset."""
        parts, low, high = await self._offsets(channel)
        committed = await self._admin.list_consumer_group_offsets(group, partitions=parts)  # type: ignore[union-attr]
        lag = 0
        for tp in parts:
            c = committed.get(tp)
            start = c.offset if c is not None and c.offset >= 0 else low.get(tp, 0)
            lag += max(0, high.get(tp, 0) - start)
        return lag, None

    async def dead_letter_depth(self, dead_letter_channel: str) -> int:
        """BacklogProbe: records retained in the dead-letter topic (0 when it does not exist yet: nothing was dead-lettered)."""
        if self._admin is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected")
        if dead_letter_channel not in self._topics and dead_letter_channel not in await self._admin.list_topics():
            return 0
        parts, low, high = await self._offsets(dead_letter_channel)
        return sum(max(0, high.get(tp, 0) - low.get(tp, 0)) for tp in parts)

    async def health(self) -> Health:
        if self._producer is None:
            return Health("down", "not connected")
        try:
            await asyncio.wait_for(self._producer.client.fetch_all_metadata(), 5)
            return Health("up", "metadata answered")
        except Exception as ex:  # noqa: BLE001
            return Health("down", f"metadata failed ({type(ex).__name__})")

    async def close(self) -> None:
        for h in self._handles:
            await h.stop(0)
        for c in (self._producer, self._admin, getattr(self, "_probe_consumer", None)):
            if c is not None:
                try:
                    await c.stop() if hasattr(c, "stop") else await c.close()  # type: ignore[union-attr]
                except Exception:  # noqa: BLE001
                    pass
        self._producer = None
        self._admin = None
        self._probe_consumer = None
