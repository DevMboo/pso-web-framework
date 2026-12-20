"""RabbitMQ transport, topology-identical to the TypeScript and Java implementations.

A durable topic exchange ``<prefix><channel>`` per channel (routing key = event type), one durable queue ``<prefix><channel>.<group>``
per consumer group bound with ``#``, persistent messages with publisher confirms and ``mandatory`` (an event no queue is bound to
yet is refused, not silently dropped), manual acknowledgements, prefetch = concurrency, and a durable ``<channel>.dlq`` exchange
and queue (routing key ``dead``). A failed message goes back to the queue after a pause, never in an immediate loop.
"""

from __future__ import annotations

import asyncio
import uuid

import aio_pika
from aio_pika.abc import AbstractIncomingMessage, AbstractRobustChannel, AbstractRobustConnection
from aio_pika.exceptions import DeliveryError

from ..errors import DispatchError
from .adapter import Delivery, Health, PublishResult, Subscription
from .retry import rabbitmq_retry_queue

ACK = "publisher confirm for a persistent message routed to a durable queue"


class _Handle:
    def __init__(self, ch: AbstractRobustChannel) -> None:
        self.ch = ch
        self.tag: str | None = None
        self.queue: aio_pika.abc.AbstractQueue | None = None
        self.in_flight = 0

    async def stop(self, timeout_ms: int) -> None:
        try:
            if self.queue is not None and self.tag:
                await self.queue.cancel(self.tag)
        except Exception:  # noqa: BLE001 - the connection is already gone
            pass
        end = asyncio.get_running_loop().time() + timeout_ms / 1000
        while self.in_flight > 0 and asyncio.get_running_loop().time() < end:
            await asyncio.sleep(0.01)
        try:
            await self.ch.close()
        except Exception:  # noqa: BLE001
            pass


class RabbitMqAdapter:
    provider = "rabbitmq"
    publish_ack = ACK
    delayed_retry = True

    def __init__(self, url: str, *, exchange_prefix: str = "pso.") -> None:
        self._url = url
        self._prefix = exchange_prefix
        self._conn: AbstractRobustConnection | None = None
        self._pub: AbstractRobustChannel | None = None
        self._exchanges: dict[str, aio_pika.abc.AbstractExchange] = {}
        self._handles: list[_Handle] = []

    def _ex(self, channel: str) -> str:
        return f"{self._prefix}{channel}"

    async def connect(self) -> None:
        try:
            self._conn = await aio_pika.connect_robust(self._url, heartbeat=15, timeout=10)
            self._pub = await self._conn.channel(publisher_confirms=True, on_return_raises=True)  # type: ignore[assignment]
        except Exception as ex:  # noqa: BLE001
            raise DispatchError("PSO_DISPATCH_CONNECT", f"cannot connect to RabbitMQ ({type(ex).__name__})") from ex

    async def _exchange(self, ch: AbstractRobustChannel, channel: str) -> aio_pika.abc.AbstractExchange:
        if ch is self._pub and channel in self._exchanges:
            return self._exchanges[channel]
        ex = await ch.declare_exchange(self._ex(channel), aio_pika.ExchangeType.TOPIC, durable=True)
        if ch is self._pub:
            self._exchanges[channel] = ex
        return ex

    async def _declare_dlq(self, channel: str) -> None:
        assert self._pub is not None
        ex = await self._exchange(self._pub, channel)
        q = await self._pub.declare_queue(self._ex(channel), durable=True)
        await q.bind(ex, "#")

    async def publish_raw(self, channel: str, body: bytes, *, key: str | None = None, headers: dict[str, str] | None = None, timeout_ms: int | None = None,
                          id: str | None = None, routing_key: str | None = None) -> PublishResult:
        if self._pub is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected")
        if channel.endswith(".dlq"):
            await self._declare_dlq(channel)
        ex = await self._exchange(self._pub, channel)
        message_id = id or f"raw-{uuid.uuid4().hex}"
        msg = aio_pika.Message(body, delivery_mode=aio_pika.DeliveryMode.PERSISTENT, content_type="application/json", message_id=message_id, headers=dict(headers or {}))
        op = ex.publish(msg, routing_key=routing_key or "dead", mandatory=True)
        try:
            await (asyncio.wait_for(op, timeout_ms / 1000) if timeout_ms else op)
        except asyncio.TimeoutError:
            raise DispatchError("PSO_DISPATCH_TIMEOUT", f"publish to {channel} timed out") from None
        except DeliveryError as ex2:
            raise DispatchError("PSO_DISPATCH_UNROUTABLE", f'no queue is bound to "{channel}" yet (no consumer group has declared its queue): the message was not accepted') from ex2
        return PublishResult(id or message_id, channel, "rabbitmq", ACK)

    async def subscribe(self, s: Subscription) -> _Handle:
        if self._conn is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected")
        ch: AbstractRobustChannel = await self._conn.channel()  # type: ignore[assignment]
        await ch.set_qos(prefetch_count=s.concurrency)
        ex = await self._exchange(ch, s.channel)
        main_queue = f"{self._ex(s.channel)}.{s.group}"
        q = await ch.declare_queue(main_queue, durable=True)
        await q.bind(ex, "#")
        for ms in s.retry_tiers:  # delayed redelivery: a TTL queue per tier dead-letters into this group's queue only (no plugin)
            await ch.declare_queue(rabbitmq_retry_queue(self._prefix, s.channel, s.group, ms), durable=True,
                                   arguments={"x-message-ttl": int(ms), "x-dead-letter-exchange": "", "x-dead-letter-routing-key": main_queue})
        await self._declare_dlq(f"{s.channel}.dlq")
        h = _Handle(ch)
        h.queue = q

        async def on_message(m: AbstractIncomingMessage) -> None:
            h.in_flight += 1

            async def ack() -> None:
                try:
                    await m.ack()
                finally:
                    h.in_flight -= 1

            async def nack() -> None:
                h.in_flight -= 1
                await asyncio.sleep(1)  # never an immediate requeue loop
                try:
                    await m.nack(requeue=True)
                except Exception:  # noqa: BLE001 - channel closed: the broker requeues unacknowledged messages itself
                    pass
            async def retry_later(headers: dict[str, str], delay_ms: int) -> None:
                assert self._pub is not None
                msg = aio_pika.Message(m.body, delivery_mode=aio_pika.DeliveryMode.PERSISTENT, content_type=m.content_type or "application/json",
                                       message_id=m.message_id, headers=dict(headers))
                try:
                    await self._pub.default_exchange.publish(msg, routing_key=rabbitmq_retry_queue(self._prefix, s.channel, s.group, delay_ms), mandatory=True)
                except DeliveryError as ex2:
                    raise DispatchError("PSO_DISPATCH_UNROUTABLE", f"the retry queue of {delay_ms} ms is not declared") from ex2
                await ack()  # only after the broker confirmed the scheduled copy
            hdrs = {k: (v.decode() if isinstance(v, bytes) else str(v)) for k, v in (m.headers or {}).items()}
            d = Delivery(s.channel, m.body, hdrs, ack, nack, 2 if m.redelivered else 1, retry_later if s.retry_tiers else None)
            try:
                await s.on_message(d)
            except Exception:  # noqa: BLE001
                await d.nack()
        h.tag = await q.consume(on_message, no_ack=False)
        self._handles.append(h)
        return h

    async def _queue_depth(self, queue: str) -> int:
        """Ready messages of a queue, by a passive declare on a channel of its own (a failed passive declare closes its channel,
        never the publisher's or a consumer's)."""
        if self._conn is None or self._conn.is_closed:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected")
        ch = await self._conn.channel()
        try:
            q = await ch.declare_queue(queue, passive=True)
            return int(q.declaration_result.message_count or 0)
        finally:
            try:
                if not ch.is_closed:
                    await ch.close()
            except Exception:  # noqa: BLE001 - already closed by the broker
                pass

    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        """BacklogProbe (backlog.py): the ready messages of the group's queue (unacknowledged deliveries are not counted by AMQP)."""
        return await self._queue_depth(f"{self._ex(channel)}.{group}"), None

    async def dead_letter_depth(self, dead_letter_channel: str) -> int:
        """BacklogProbe: the ready messages of the dead-letter queue (declared by every consumer of the channel)."""
        return await self._queue_depth(self._ex(dead_letter_channel))

    async def health(self) -> Health:
        if self._conn is None:
            return Health("down", "not connected")
        return Health("up", "connection open") if not self._conn.is_closed else Health("down", "connection lost; reconnecting")

    async def close(self) -> None:
        for h in self._handles:
            await h.stop(0)
        try:
            if self._conn is not None:
                await self._conn.close()
        except Exception:  # noqa: BLE001
            pass
        self._conn = None
        self._pub = None
