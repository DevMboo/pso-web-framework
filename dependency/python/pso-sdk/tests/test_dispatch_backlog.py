"""Consumer lag and dead-letter depth (pso.dispatch.backlog): the sampler's rules, the Prometheus format, the configuration, and the
scenario against real brokers (skipped unless PSO_TEST_REDIS_URL / PSO_TEST_RABBITMQ_URL / PSO_TEST_KAFKA_BROKERS are set:
``node support/scripts/dispatch-brokers.mjs up --kinds redis,rabbitmq,kafka`` prints them)."""

from __future__ import annotations

import asyncio
import os
import time
import uuid
from typing import Any, Callable

import pytest

from pso.dispatch.backlog import BacklogSampler, BacklogSnapshot, ConsumerBacklog, DeadLetterDepth, render_prometheus
from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.errors import ConfigurationError, DispatchError
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings, load_settings

SCHEMA = {"type": "object", "required": ["orderId"], "properties": {"orderId": {"type": "string"}}}
PROVIDERS = [p for p, var in (("redis", "PSO_TEST_REDIS_URL"), ("rabbitmq", "PSO_TEST_RABBITMQ_URL"), ("kafka", "PSO_TEST_KAFKA_BROKERS")) if os.environ.get(var)]
SLACK = {"redis": 5.0, "rabbitmq": 5.0, "kafka": 40.0}


# ---------------------------------------------------------------------------------------------------------------- sampler rules
class FakeProbe:
    def __init__(self) -> None:
        self.calls = 0
        self.hang = asyncio.Event()
        self.mode = "ok"

    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        self.calls += 1
        if self.mode == "hang":
            await self.hang.wait()
        if self.mode == "fail":
            raise DispatchError("PSO_DISPATCH_GROUP_MISSING", "group missing at redis://user:pw@host")
        if self.mode == "boom":
            raise ConnectionError("redis://user:pw@host refused")
        return 4, None

    async def dead_letter_depth(self, dlq: str) -> int:
        self.calls += 1
        if self.mode == "hang":
            await self.hang.wait()
        return 2


def test_sampler_values_timeouts_reasons_and_skipping() -> None:
    async def main() -> None:
        p = FakeProbe()
        s = BacklogSampler(p, "fake", [("orders", "billing"), ("orders", "billing"), ("orders", "audit")], interval_ms=1000, timeout_ms=100)
        snap = await s.sample_now()
        assert snap is not None and [(c.channel, c.group, c.lag, c.pending) for c in snap.consumers] == [("orders", "billing", 4, None), ("orders", "audit", 4, None)]
        assert [(d.dead_letter_channel, d.depth) for d in snap.dead_letters] == [("orders.dlq", 2)], "one dead-letter question per channel"
        p.mode = "fail"
        snap = await s.sample_now()
        assert snap is not None and snap.consumers[0].lag is None and snap.consumers[0].error == "PSO_DISPATCH_GROUP_MISSING"
        p.mode = "boom"
        snap = await s.sample_now()
        assert snap is not None and snap.consumers[0].error == "ConnectionError", "the exception type, never its message"
        p.mode = "hang"
        snap = await s.sample_now()
        assert snap is not None and all(c.lag is None and c.error == "timeout" for c in snap.consumers) and snap.dead_letters[0].depth is None
        before = p.calls
        assert await s.sample_now() is None, "a tick is skipped while questions of an earlier tick are unanswered"
        assert p.calls == before, "nothing new asked while skipping"
        await asyncio.sleep(0.05)  # the given-up questions finish their cancellation (the timer's next tick is an interval later)
        p.mode = "ok"
        snap = await s.sample_now()
        assert snap is not None and snap.consumers[0].lag == 4, "the skipped questions were given up: the next tick asks again"
        assert s.snapshot() is snap
        s.stop()
    asyncio.run(main())


def test_dead_letter_disabled_and_no_consumers() -> None:
    async def main() -> None:
        p = FakeProbe()
        s = BacklogSampler(p, "fake", [("orders", "billing")], interval_ms=1000, timeout_ms=100, dead_letter=False)
        snap = await s.sample_now()
        assert snap is not None and snap.dead_letters == [] and p.calls == 1
        empty = BacklogSampler(p, "fake", [], interval_ms=1000, timeout_ms=100)
        empty.start()
        assert empty.snapshot() is not None and empty.snapshot().consumers == [] and empty.snapshot().dead_letters == []  # type: ignore[union-attr]
    asyncio.run(main())


def test_the_runtime_starts_the_sampler_only_when_measured() -> None:
    class ProbeAdapter(MemoryAdapter):
        async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
            return 0, None

        async def dead_letter_depth(self, dlq: str) -> int:
            return 0

    def mk(adapter: Any, **kw: Any) -> Dispatch:
        reg = EventRegistry()
        reg.add(EventDecl("orders.placed", 1, "orders", SCHEMA))
        d = Dispatch(source="billing", settings=DispatchSettings(enabled=True, provider="memory", **kw), adapter=adapter, registry=reg)
        d.register("orders.placed", lambda p, c: None)
        return d

    async def main() -> None:
        on = mk(ProbeAdapter())
        await on.start()
        for _ in range(100):
            if on.backlog() is not None:
                break
            await asyncio.sleep(0.01)
        snap = on.backlog()
        assert snap is not None and snap.provider == "memory" and [(c.channel, c.group, c.lag) for c in snap.consumers] == [("orders", "billing", 0)]
        await on.stop()
        off = mk(ProbeAdapter(), backlog_interval_ms=0)
        await off.start()
        assert off.backlog_sampler is None
        await off.stop()
        no_probe = mk(MemoryAdapter())
        await no_probe.start()
        assert no_probe.backlog_sampler is None and no_probe.backlog() is None
        await no_probe.stop()
    asyncio.run(main())


def test_prometheus_format() -> None:
    snap = BacklogSnapshot("redis", "2026-12-20T00:00:00.000Z", 3, 15000,
                           [ConsumerBacklog("orders", "billing", 5, 2), ConsumerBacklog("orders", "audit", None, None, "timeout"), ConsumerBacklog("pay", "billing", 0, None)],
                           [DeadLetterDepth("orders", "orders.dlq", 1), DeadLetterDepth("pay", "pay.dlq", None, "timeout")])
    assert render_prometheus(snap) == (
        "# TYPE pso_dispatch_consumer_lag gauge\n"
        'pso_dispatch_consumer_lag{channel="orders",group="billing"} 5\n'
        'pso_dispatch_consumer_lag{channel="pay",group="billing"} 0\n'
        "# TYPE pso_dispatch_consumer_pending gauge\n"
        'pso_dispatch_consumer_pending{channel="orders",group="billing"} 2\n'
        "# TYPE pso_dispatch_dead_letter_depth gauge\n"
        'pso_dispatch_dead_letter_depth{channel="orders.dlq"} 1\n'), "a null value has no series line (never 0)"
    assert render_prometheus(None) == "" and render_prometheus(BacklogSnapshot("redis", "t", 0, 15000)) == ""


def test_configuration() -> None:
    base = {"PSO_SERVICE_NAME": "billing", "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "memory"}
    d = load_settings(base).dispatch
    assert (d.backlog_interval_ms, d.backlog_timeout_ms) == (15_000, 2_000)
    d = load_settings({**base, "PSO_DISPATCH_BACKLOG_INTERVAL": "1s"}).dispatch
    assert (d.backlog_interval_ms, d.backlog_timeout_ms) == (1000, 1000), "default timeout = min(2s, interval)"
    assert load_settings({**base, "PSO_DISPATCH_BACKLOG_INTERVAL": "0s"}).dispatch.backlog_interval_ms == 0
    d = load_settings({**base, "PSO_DISPATCH_BACKLOG_INTERVAL": "30s", "PSO_DISPATCH_BACKLOG_TIMEOUT": "500ms"}).dispatch
    assert (d.backlog_interval_ms, d.backlog_timeout_ms) == (30_000, 500)
    for bad in ({"PSO_DISPATCH_BACKLOG_INTERVAL": "500ms"}, {"PSO_DISPATCH_BACKLOG_INTERVAL": "2h"}, {"PSO_DISPATCH_BACKLOG_INTERVAL": "soon"},
                {"PSO_DISPATCH_BACKLOG_INTERVAL": "5s", "PSO_DISPATCH_BACKLOG_TIMEOUT": "6s"}, {"PSO_DISPATCH_BACKLOG_TIMEOUT": "50ms"},
                {"PSO_DISPATCH_BACKLOG_TIMEOUT": "31s", "PSO_DISPATCH_BACKLOG_INTERVAL": "1m"}):
        with pytest.raises(ConfigurationError) as e:
            load_settings({**base, **bad})
        assert "PSO_DISPATCH_BACKLOG" in str(e.value)


# ---------------------------------------------------------------------------------------------------------------- real brokers
def _adapter(provider: str) -> Any:
    if provider == "redis":
        from pso.dispatch.redis import RedisStreamsAdapter
        return RedisStreamsAdapter(os.environ["PSO_TEST_REDIS_URL"], block_ms=500)
    if provider == "rabbitmq":
        from pso.dispatch.rabbitmq import RabbitMqAdapter
        return RabbitMqAdapter(os.environ["PSO_TEST_RABBITMQ_URL"])
    from pso.dispatch.kafka import KafkaAdapter
    return KafkaAdapter(os.environ["PSO_TEST_KAFKA_BROKERS"].split(","), client_id="pso-backlog-test")


def _dispatch(provider: str, channel: str, group: str | None, handler: Callable[[Any, Any], Any] | None) -> Dispatch:
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, channel, SCHEMA, key="orderId"))
    d = Dispatch(source="orders", settings=DispatchSettings(enabled=True, provider=provider, max_attempts=1, initial_delay_ms=50, backlog_interval_ms=3_600_000,
                                                            backlog_timeout_ms=10_000 if provider == "kafka" else 2_000),
                 adapter=_adapter(provider), registry=reg)
    if handler is not None:
        d.register("orders.placed", handler, group=group)
    return d


async def _until(cond: Callable[[], Any], timeout: float, what: str) -> None:
    end = time.monotonic() + timeout
    while not ((await r) if asyncio.iscoroutine(r := cond()) else r):
        if time.monotonic() > end:
            raise AssertionError(f"not reached: {what} (last sample: {list(_last.values())[-1:]})")
        await asyncio.sleep(0.2)


async def _lag(d: Dispatch) -> tuple[int | None, int | None, str | None]:
    snap = await d.backlog_sampler.sample_now()  # type: ignore[union-attr]
    assert snap is not None
    c, dl = snap.consumers[0], snap.dead_letters[0]
    return c.lag, dl.depth, c.error or dl.error


@pytest.mark.skipif(not PROVIDERS, reason="no PSO_TEST_* broker configured")
@pytest.mark.parametrize("provider", PROVIDERS)
def test_lag_and_dead_letter_depth_against_the_broker(provider: str) -> None:
    async def main() -> None:
        u = uuid.uuid4().hex[:8]
        channel, group = f"bl-{u}", f"g-{u}"
        seen: list[str] = []

        def h(p: Any, c: Any) -> None:
            seen.append(p["orderId"])
            if p["orderId"] == "bad":
                raise RuntimeError("always fails")

        # 1. the consumer group is caught up: lag 0, nothing dead-lettered
        d1 = _dispatch(provider, channel, group, h)
        await d1.start()
        assert d1.backlog_sampler is not None and d1.backlog_sampler.targets == [(channel, group)]
        await d1.publish("orders.placed", {"orderId": "first"})
        await _until(lambda: "first" in seen, SLACK[provider], "first message handled")
        await _until(lambda: _ok(d1, 0, 0), SLACK[provider], "lag 0 / depth 0 while the consumer runs")
        await d1.stop()

        # 2. the consumer is stopped: 5 published messages wait in the broker (a publish-only process measures the same group)
        pub = _dispatch(provider, channel, None, None)
        await pub.start(consume=False)
        assert pub.start_backlog([(channel, group)])
        for i in range(5):
            await pub.publish("orders.placed", {"orderId": f"o-{i}"})
        await _until(lambda: _ok(pub, 5, 0), SLACK[provider], "lag 5 after 5 publishes with no consumer")

        # 3. a consumer of the same group starts again: lag back to 0
        d2 = _dispatch(provider, channel, group, h)
        await d2.start()
        await _until(lambda: len([s for s in seen if s.startswith("o-")]) == 5, SLACK[provider], "5 messages handled")
        await _until(lambda: _ok(d2, 0, 0), SLACK[provider], "lag 0 again")

        # 4. a message whose handler always fails ends in <channel>.dlq: dead-letter depth 1
        await pub.publish("orders.placed", {"orderId": "bad"})
        await _until(lambda: _ok(d2, 0, 1), SLACK[provider], "dead-letter depth 1")
        assert d2.metrics.dead_lettered == 1
        await d2.stop()
        await pub.stop()
    asyncio.run(main())


async def _ok(d: Dispatch, lag: int, depth: int) -> bool:
    got = await _lag(d)
    _last[d] = got
    return got[0] == lag and got[1] == depth


_last: dict[Dispatch, Any] = {}
