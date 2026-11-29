"""Kafka (and Redpanda) transport, identical in behaviour to the TypeScript and Java implementations.

Topic = channel, message key = the event key (ordering per key / partition, never global), producer ``acks=all`` with idempotence,
consumer groups reading from the earliest offset, offsets committed only AFTER the handler succeeded or the message was
dead-lettered (``<channel>.dlq`` topic). A message being retried blocks the later messages of its partition.
"""

from __future__ import annotations

import asyncio

from aiokafka import AIOKafkaConsumer, AIOKafkaProducer, TopicPartition
from aiokafka.admin import AIOKafkaAdminClient, NewTopic
from aiokafka.errors import TopicAlreadyExistsError

from ..errors import DispatchError
from .adapter import Delivery, Health, PublishResult, Subscription

ACK = "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)"


class _Handle:
    def __init__(self, consumer: AIOKafkaConsumer) -> None:
        self.consumer = consumer
        self.task: asyncio.Task[None] | None = None
        self.running = True
        self.in_flight = 0

    async def stop(self, timeout_ms: int) -> None:
        self.running = False
        end = asyncio.get_running_loop().time() + timeout_ms / 1000
        while self.in_flight > 0 and asyncio.get_running_loop().time() < end:
            await asyncio.sleep(0.02)
        if self.task:
            self.task.cancel()
            try:
                await self.task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        try:
            await self.consumer.stop()
        except Exception:  # noqa: BLE001
            pass


class KafkaAdapter:
    provider = "kafka"
    publish_ack = ACK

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
        consumer = AIOKafkaConsumer(s.channel, group_id=s.group, enable_auto_commit=False, auto_offset_reset="earliest", session_timeout_ms=15000,
                                    heartbeat_interval_ms=3000, max_poll_records=max(1, s.batch_size), **self._kw())  # type: ignore[arg-type]
        await consumer.start()
        h = _Handle(consumer)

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
                        done = asyncio.Event()
                        outcome = {"acked": False}

                        async def ack(_tp: TopicPartition = tp, _off: int = rec.offset) -> None:
                            await consumer.commit({_tp: _off + 1})
                            outcome["acked"] = True
                            done.set()

                        async def nack() -> None:
                            done.set()
                        hdrs = {k: v.decode("utf-8", "replace") for k, v in (rec.headers or [])}
                        h.in_flight += 1
                        try:
                            await s.on_message(Delivery(s.channel, rec.value or b"", hdrs, ack, nack))
                            await done.wait()
                        except Exception:  # noqa: BLE001
                            pass
                        finally:
                            h.in_flight -= 1
                        if not outcome["acked"]:
                            # re-deliver from the uncommitted offset: the partition does not move past an unprocessed message
                            consumer.seek(tp, rec.offset)
                            await asyncio.sleep(1)
                            break
        h.task = asyncio.get_running_loop().create_task(loop())
        self._handles.append(h)
        return h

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
        for c in (self._producer, self._admin):
            if c is not None:
                try:
                    await c.stop() if hasattr(c, "stop") else await c.close()  # type: ignore[union-attr]
                except Exception:  # noqa: BLE001
                    pass
        self._producer = None
        self._admin = None
