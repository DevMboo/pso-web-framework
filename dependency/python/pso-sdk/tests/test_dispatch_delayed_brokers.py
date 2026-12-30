"""Delayed redelivery against real brokers. Skipped unless PSO_TEST_REDIS_URL / PSO_TEST_RABBITMQ_URL / PSO_TEST_KAFKA_BROKERS are set
(``node support/scripts/dispatch-brokers.mjs up --kinds redis,rabbitmq,kafka`` prints them)."""

from __future__ import annotations

import asyncio
import os
import time
import uuid
from typing import Any, Callable

import pytest

from pso.dispatch.runtime import Dispatch
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings

SCHEMA = {"type": "object", "required": ["orderId"], "properties": {"orderId": {"type": "string"}}}
PROVIDERS = [p for p, var in (("redis", "PSO_TEST_REDIS_URL"), ("rabbitmq", "PSO_TEST_RABBITMQ_URL"), ("kafka", "PSO_TEST_KAFKA_BROKERS")) if os.environ.get(var)]
pytestmark = pytest.mark.skipif(not PROVIDERS, reason="no PSO_TEST_* broker configured")
DELAY_MS = 1000
# a Kafka consumer group needs a few seconds to join: generous upper bounds
SLACK = {"redis": 3.0, "rabbitmq": 3.0, "kafka": 25.0}


def _adapter(provider: str) -> Any:
    if provider == "redis":
        from pso.dispatch.redis import RedisStreamsAdapter
        return RedisStreamsAdapter(os.environ["PSO_TEST_REDIS_URL"], block_ms=500)
    if provider == "rabbitmq":
        from pso.dispatch.rabbitmq import RabbitMqAdapter
        return RabbitMqAdapter(os.environ["PSO_TEST_RABBITMQ_URL"])
    from pso.dispatch.kafka import KafkaAdapter
    return KafkaAdapter(os.environ["PSO_TEST_KAFKA_BROKERS"].split(","), client_id="pso-delayed-test")


def _dispatch(provider: str, channel: str, group: str, handler: Callable[[Any, Any], Any], **settings: Any) -> tuple[Dispatch, list[dict[str, str]]]:
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, channel, SCHEMA, key="orderId"))
    s = DispatchSettings(enabled=True, provider=provider, max_attempts=3, initial_delay_ms=50, **settings)
    a = _adapter(provider)
    dead: list[dict[str, str]] = []
    publish = a.publish_raw

    async def spy(ch: str, body: bytes, **kw: Any) -> Any:  # the real broker still receives the dead letter
        r = await publish(ch, body, **kw)
        if ch.endswith(".dlq"):
            dead.append(dict(kw.get("headers") or {}))
        return r
    a.publish_raw = spy
    d = Dispatch(source="orders", settings=s, adapter=a, registry=reg)
    d.register("orders.placed", handler, group=group)
    return d, dead


async def _until(cond: Callable[[], bool], timeout: float) -> None:
    end = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > end:
            raise AssertionError("condition not reached")
        await asyncio.sleep(0.02)


def _names() -> tuple[str, str]:
    u = uuid.uuid4().hex[:8]
    return f"dr-{u}", f"g-{u}"


@pytest.mark.parametrize("provider", PROVIDERS)
def test_delayed_redelivery(provider: str) -> None:
    async def main() -> None:
        channel, group = _names()
        seen: list[tuple[str, int, float]] = []

        def h(p: Any, c: Any) -> None:
            seen.append((p["orderId"], c.attempt, time.monotonic()))
            if p["orderId"].startswith("bad"):
                raise RuntimeError("no")
        d, dead = _dispatch(provider, channel, group, h, retry_mode="delayed", retry_delays=(f"{DELAY_MS}ms",))
        await d.start()
        try:
            # two failing messages: their retries queue in the same tier, behind each other
            await d.publish("orders.placed", {"orderId": "bad-1"})
            await d.publish("orders.placed", {"orderId": "bad-2"})
            await d.publish("orders.placed", {"orderId": "ok"})
            await _until(lambda: len(dead) == 2, 2 * (DELAY_MS / 1000) + 2 * SLACK[provider] + 15)
            for id_ in ("bad-1", "bad-2"):
                bad = [x for x in seen if x[0] == id_]
                assert [x[1] for x in bad] == [1, 2, 3], seen
                for a, b in zip(bad, bad[1:]):
                    gap = b[2] - a[2]
                    assert DELAY_MS / 1000 - 0.1 <= gap <= DELAY_MS / 1000 + SLACK[provider], gap
            ok = [x for x in seen if x[0] == "ok"]
            second = [x for x in seen if x[0] == "bad-1" and x[1] == 2]
            assert ok and ok[0][2] < second[0][2], "another message is handled while the retry waits"
            for h_ in dead:
                assert h_["x-pso-attempts"] == "3" and h_["x-pso-reason"] == "handler-failed:RuntimeError"
                assert h_["x-pso-group"] == group and h_["x-pso-original-channel"] == channel
            assert d.metrics.retried == 4 and d.metrics.dead_lettered == 2
        finally:
            await d.stop()
    asyncio.run(main())


@pytest.mark.parametrize("provider", PROVIDERS)
def test_a_scheduled_retry_survives_a_consumer_restart(provider: str) -> None:
    async def main() -> None:
        channel, group = _names()
        first: list[int] = []

        def fail(p: Any, c: Any) -> None:
            first.append(c.attempt)
            raise RuntimeError("no")
        d1, _ = _dispatch(provider, channel, group, fail, retry_mode="delayed", retry_delays=("2s",))
        await d1.start()
        await d1.publish("orders.placed", {"orderId": "r-1"})
        await _until(lambda: d1.metrics.retried == 1, 30)
        await asyncio.sleep(0.3)
        await d1.stop()  # the retry is in the broker now
        assert first == [1]
        later: list[int] = []
        d2, dead = _dispatch(provider, channel, group, lambda p, c: later.append(c.attempt), retry_mode="delayed", retry_delays=("2s",))
        await d2.start()
        try:
            await _until(lambda: later == [2], 10 + SLACK[provider])
            assert not dead
        finally:
            await d2.stop()
    asyncio.run(main())


@pytest.mark.parametrize("provider", PROVIDERS)
def test_inline_mode_is_unchanged(provider: str) -> None:
    async def main() -> None:
        channel, group = _names()
        attempts: list[int] = []

        def h(p: Any, c: Any) -> None:
            attempts.append(c.attempt)
            raise RuntimeError("no")
        d, dead = _dispatch(provider, channel, group, h)
        await d.start()
        try:
            await d.publish("orders.placed", {"orderId": "i-1"})
            await _until(lambda: len(dead) == 1, 10 + SLACK[provider])
            assert attempts == [1, 2, 3] and dead[0]["x-pso-attempts"] == "3"
            if provider == "redis":  # no delay topology for an inline group
                assert not await d.adapter._r.exists(f"{channel}:retry:{group}", f"{channel}:retry:{group}:delayed")
        finally:
            await d.stop()
    asyncio.run(main())


@pytest.mark.skipif("redis" not in PROVIDERS, reason="PSO_TEST_REDIS_URL is not set")
def test_redis_lost_the_consumer_group(caplog: pytest.LogCaptureFixture) -> None:
    """A Redis that comes back without its data has no groups any more (NOGROUP at every read): deleting the streams does the same to one consumer."""
    async def main() -> None:
        from pso.dispatch.retry import redis_retry_stream
        channel, group = _names()
        seen: list[tuple[str, int]] = []

        def h(p: Any, c: Any) -> None:
            seen.append((p["orderId"], c.attempt))
            if p["orderId"].startswith("retry") and c.attempt == 1:
                raise RuntimeError("no")
        d, _ = _dispatch("redis", channel, group, h, retry_mode="delayed", retry_delays=("200ms",))
        await d.start()
        try:
            for n in (1, 2, 3):
                if n > 1:
                    await d.adapter._r.delete(channel, redis_retry_stream(channel, group))
                await d.publish("orders.placed", {"orderId": f"ok-{n}"})
                await d.publish("orders.placed", {"orderId": f"retry-{n}"})
                await _until(lambda: (f"ok-{n}", 1) in seen and (f"retry-{n}", 2) in seen, 15)
            assert len(seen) == 9, seen
        finally:
            await d.stop()
    asyncio.run(main())
    assert any(r.levelname == "WARNING" and "created again" in r.getMessage() for r in caplog.records)
