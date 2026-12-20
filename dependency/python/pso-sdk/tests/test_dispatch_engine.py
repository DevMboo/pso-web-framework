from __future__ import annotations

import asyncio
import json

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings
from pso.trust import DispatchTrust

SCHEMA = {"type": "object", "required": ["orderId"], "additionalProperties": False, "properties": {"orderId": {"type": "string"}, "total": {"type": "string"}}}


def runtime(source: str = "orders", trust: DispatchTrust | None = None, adapter: MemoryAdapter | None = None) -> tuple[Dispatch, MemoryAdapter]:
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, "orders", SCHEMA, key="orderId"))
    a = adapter or MemoryAdapter()
    s = DispatchSettings(enabled=True, provider="memory", max_attempts=3, initial_delay_ms=1, trust=trust or DispatchTrust())

    async def no_sleep(_: float) -> None:
        return None
    return Dispatch(source=source, settings=s, adapter=a, registry=reg, sleep=no_sleep), a


async def until(cond, timeout: float = 2.0) -> None:  # type: ignore[no-untyped-def]
    end = asyncio.get_running_loop().time() + timeout
    while not cond():
        if asyncio.get_running_loop().time() > end:
            raise AssertionError("condition not reached")
        await asyncio.sleep(0.01)


def test_publish_consume_and_duplicates() -> None:
    async def main() -> None:
        d, a = runtime()
        seen: list[str] = []
        d.register("orders.placed", lambda p, c: seen.append(p["orderId"]))
        await d.start()
        r = await d.publish("orders.placed", {"orderId": "o-1", "total": "12.50"}, id="evt-1", correlation_id="corr-1234")
        assert r.provider == "memory"
        await until(lambda: seen == ["o-1"])
        # the same event id again (a redelivery): handled once
        await a.publish_raw("orders", a.published[0][1])
        await until(lambda: d.metrics.duplicates == 1)
        assert seen == ["o-1"]
        body = json.loads(a.published[0][1])
        assert body["source"] == "orders" and body["correlationId"] == "corr-1234" and body["payload"] == {"orderId": "o-1", "total": "12.50"}
        await d.stop()
    asyncio.run(main())


def test_failures_are_retried_then_dead_lettered() -> None:
    async def main() -> None:
        d, a = runtime()
        calls = {"n": 0}

        def boom(p, c) -> None:  # type: ignore[no-untyped-def]
            calls["n"] += 1
            raise RuntimeError("no")
        d.register("orders.placed", boom)
        await d.start()
        await d.publish("orders.placed", {"orderId": "o-2"})
        await until(lambda: d.metrics.dead_lettered == 1)
        assert calls["n"] == 3
        dlq = [x for x in a.published if x[0] == "orders.dlq"]
        assert dlq and dlq[0][2]["x-pso-reason"] == "handler-failed:RuntimeError" and dlq[0][2]["x-pso-attempts"] == "3" and dlq[0][2]["x-pso-original-channel"] == "orders"
        await d.stop()
    asyncio.run(main())


def test_contract_is_enforced_on_both_sides() -> None:
    async def main() -> None:
        d, a = runtime()
        d.register("orders.placed", lambda p, c: None)
        await d.start()
        try:
            await d.publish("orders.placed", {"orderId": 5})
            raise AssertionError("schema not enforced")
        except Exception as ex:  # noqa: BLE001
            assert getattr(ex, "code", "") == "PSO_DISPATCH_SCHEMA"
        # a producer that bypasses validation: the consumer dead-letters the message unprocessed
        bad = b'{"envelopeVersion":1,"id":"x-1","type":"orders.placed","version":1,"source":"rogue","occurredAt":"2026-11-07T12:00:00.000Z","correlationId":"c-123456","contentType":"application/json","payload":{"orderId":5}}'
        await a.publish_raw("orders", bad)
        await until(lambda: d.metrics.poison == 1)
        assert [x for x in a.published if x[0] == "orders.dlq"][0][2]["x-pso-reason"] == "PSO_DISPATCH_SCHEMA"
        await d.stop()
    asyncio.run(main())


def test_required_trust_refuses_unsigned_and_accepts_signed() -> None:
    async def main() -> None:
        key = "k" * 40
        shared = MemoryAdapter()
        consumer, _ = runtime("billing", DispatchTrust("required", None, {"orders": (key,)}), shared)
        got: list[str | None] = []
        consumer.register("orders.placed", lambda p, c: got.append(c.verified_source), group="billing")
        await consumer.start()
        signed, _ = runtime("orders", DispatchTrust("off", key, {"orders": (key,)}), shared)
        unsigned, _ = runtime("orders", DispatchTrust(), shared)
        await signed.adapter.connect()
        await signed.publish("orders.placed", {"orderId": "o-3"})
        await unsigned.publish("orders.placed", {"orderId": "o-4"})
        await until(lambda: got == ["orders"] and consumer.metrics.untrusted == 1)
        await consumer.stop()
    asyncio.run(main())


def test_a_signed_event_from_a_service_that_does_not_publish_it_is_refused() -> None:
    """pentest F02: the consumer's own key, or another trusted service's key, must not speak for the owner of an event type."""
    async def main() -> None:
        keys = {"orders": "o" * 40, "catalog": "c" * 40, "billing": "b" * 40}
        shared = MemoryAdapter()
        got: dict[str, list[str | None]] = {"undeclared": [], "declared": []}
        consumers = []
        for group, from_ in (("undeclared", None), ("declared", "orders")):
            reg = EventRegistry()
            reg.add(EventDecl("orders.placed", 1, "orders", SCHEMA, publish=False, from_=from_))
            s = DispatchSettings(enabled=True, provider="memory", max_attempts=3, initial_delay_ms=1,
                                 trust=DispatchTrust("required", keys["catalog"], {"catalog": (keys["catalog"],), "orders": (keys["orders"],), "billing": (keys["billing"],)}))
            c = Dispatch(source="catalog", settings=s, adapter=shared, registry=reg)
            c.register("orders.placed", lambda p, ctx, g=group: got[g].append(ctx.verified_source), group=group)
            await c.start()
            consumers.append(c)
        for source, key in keys.items():
            pub, _ = runtime(source, DispatchTrust("off", key, {}), shared)
            await pub.publish("orders.placed", {"orderId": source})
        await until(lambda: sorted(got["undeclared"]) == ["billing", "orders"] and got["declared"] == ["orders"]
                    and sum(c.metrics.untrusted for c in consumers) == 3)
        for c in consumers:
            await c.stop()
    asyncio.run(main())
