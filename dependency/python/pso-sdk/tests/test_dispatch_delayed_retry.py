"""Delayed redelivery (retry_mode="delayed"): the shared fixture (support/fixtures/contracts/dispatch/delayed-retry.json) and the runtime."""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import pytest

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.retry import (attempt_of, kafka_retry_group, kafka_retry_topic, parse_duration_ms, policy, policy_of, rabbitmq_retry_queue,
                                redis_delayed_key, redis_retry_stream, retry_headers)
from pso.dispatch.runtime import Dispatch
from pso.errors import ConfigurationError, DispatchError
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings, load_settings

FIX = Path(os.environ.get("PSO_FIXTURES") or Path(__file__).resolve().parents[4] / "support" / "fixtures" / "contracts")
CASES = json.loads((FIX / "dispatch" / "delayed-retry.json").read_text(encoding="utf-8"))


def _policy(r: dict, **extra: object) -> object:  # type: ignore[type-arg]
    return policy(mode=str(extra.get("mode", "inline")), enabled=r.get("enabled", True), max_attempts=r.get("maxAttempts", 3), initial_delay_ms=r.get("initialDelayMs", 1000),
                  max_delay_ms=r.get("maxDelayMs", 30_000), multiplier=r.get("multiplier", 2), delays=r.get("delays", ()))


@pytest.mark.parametrize("c", CASES["names"], ids=lambda c: c["channel"])
def test_topology_names(c: dict) -> None:  # type: ignore[type-arg]
    assert redis_delayed_key(c["channel"], c["group"]) == c["redis"]["delayed"]
    assert redis_retry_stream(c["channel"], c["group"]) == c["redis"]["stream"]
    assert f'{c["rabbitmqPrefix"]}{c["channel"]}.{c["group"]}' == c["rabbitmq"]["queue"] == c["rabbitmq"]["deadLetterRoutingKey"]
    assert rabbitmq_retry_queue(c["rabbitmqPrefix"], c["channel"], c["group"], c["delayMs"]) == c["rabbitmq"]["retryQueue"]
    assert c["rabbitmq"]["deadLetterExchange"] == ""
    assert kafka_retry_topic(c["channel"], c["group"], c["delayMs"]) == c["kafka"]["topic"]
    assert kafka_retry_group(c["group"]) == c["kafka"]["consumerGroup"]


@pytest.mark.parametrize("c", CASES["schedules"], ids=lambda c: c["name"])
def test_schedules_and_tiers(c: dict) -> None:  # type: ignore[type-arg]
    for mode in ("inline", "delayed"):
        p = _policy(c["retry"], mode=mode)
        n = len(c["delaysAfterAttempt"])
        assert [p.delay_for(i) for i in range(1, n + 1)] == c["delaysAfterAttempt"]  # type: ignore[attr-defined]
        assert list(p.tiers()) == c["tiers"]  # type: ignore[attr-defined]


@pytest.mark.parametrize("c", CASES["attempts"], ids=lambda c: json.dumps(c["headers"]))
def test_attempt_header(c: dict) -> None:  # type: ignore[type-arg]
    assert attempt_of(c["headers"], c["group"], c["maxAttempts"]) == c["attempt"]


@pytest.mark.parametrize("c", CASES["retryHeaders"])
def test_retry_headers(c: dict) -> None:  # type: ignore[type-arg]
    assert retry_headers(c["original"], c["channel"], c["group"], c["nextAttempt"], c["nowMs"], c["delayMs"]) == c["scheduled"]


@pytest.mark.parametrize("c", CASES["config"]["valid"], ids=json.dumps)
def test_valid_config(c: dict) -> None:  # type: ignore[type-arg]
    p = policy(mode=c["mode"], max_attempts=c.get("maxAttempts", 3), delays=c.get("delays", ()))
    assert p.mode == c["mode"]
    # the same through the environment
    env = {"PSO_SERVICE_NAME": "orders", "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "memory", "PSO_DISPATCH_RETRY_MODE": c["mode"]}
    if "delays" in c:
        env["PSO_DISPATCH_RETRY_DELAYS"] = ",".join(c["delays"])
    s = load_settings(env, default_service="orders")
    assert s.dispatch.retry_mode == c["mode"] and policy_of(s.dispatch).delays == tuple(parse_duration_ms(x) for x in c.get("delays", ()))


@pytest.mark.parametrize("c", CASES["config"]["invalid"], ids=lambda c: c["reason"])
def test_invalid_config(c: dict) -> None:  # type: ignore[type-arg]
    with pytest.raises(DispatchError) as ex:
        policy(mode=c["mode"], max_attempts=c.get("maxAttempts", 3), delays=c.get("delays", ()))
    assert ex.value.code == "PSO_DISPATCH_RETRY"
    env = {"PSO_SERVICE_NAME": "orders", "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "memory", "PSO_DISPATCH_RETRY_MODE": c["mode"],
           "PSO_DISPATCH_RETRY_MAX_ATTEMPTS": str(c.get("maxAttempts", 3))}
    if "delays" in c:
        env["PSO_DISPATCH_RETRY_DELAYS"] = ",".join(c["delays"])
    with pytest.raises(ConfigurationError) as ex2:
        load_settings(env, default_service="orders")
    assert any("PSO_DISPATCH_RETRY" in p for p in ex2.value.problems)


def test_defaults_are_inline() -> None:
    s = load_settings({"PSO_SERVICE_NAME": "orders"}, default_service="orders")
    assert s.dispatch.retry_mode == "inline" and s.dispatch.retry_delays == ()
    assert policy_of(s.dispatch).delayed is False


# ---------------------------------------------------------------- the runtime (in-process transport)
SCHEMA = {"type": "object", "required": ["orderId"], "properties": {"orderId": {"type": "string"}}}


def _runtime(adapter: object, **settings: object) -> Dispatch:
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, "orders", SCHEMA, key="orderId"))
    s = DispatchSettings(enabled=True, provider="memory", max_attempts=3, initial_delay_ms=1, **settings)  # type: ignore[arg-type]
    return Dispatch(source="orders", settings=s, adapter=adapter, registry=reg)  # type: ignore[arg-type]


async def _until(cond, timeout: float = 5.0) -> None:  # type: ignore[no-untyped-def]
    end = asyncio.get_running_loop().time() + timeout
    while not cond():
        if asyncio.get_running_loop().time() > end:
            raise AssertionError("condition not reached")
        await asyncio.sleep(0.01)


def test_delayed_mode_runs_once_per_delivery_then_dead_letters() -> None:
    async def main() -> None:
        a = MemoryAdapter()
        d = _runtime(a, retry_mode="delayed", retry_delays=("100ms",))
        seen: list[tuple[str, int]] = []

        def h(p, c) -> None:  # type: ignore[no-untyped-def]
            seen.append((p["orderId"], c.attempt))
            if p["orderId"] == "bad":
                raise RuntimeError("no")
        d.register("orders.placed", h)
        await d.start()
        await d.publish("orders.placed", {"orderId": "bad"})
        await d.publish("orders.placed", {"orderId": "ok"})
        await _until(lambda: d.metrics.dead_lettered == 1)
        assert [x for x in seen if x[0] == "bad"] == [("bad", 1), ("bad", 2), ("bad", 3)]
        assert seen.index(("ok", 1)) < seen.index(("bad", 2))  # not blocked by the retry
        assert d.metrics.retried == 2 and d.metrics.failed == 3
        dlq = [x for x in a.published if x[0] == "orders.dlq"]
        assert dlq[0][2]["x-pso-attempts"] == "3" and dlq[0][2]["x-pso-reason"] == "handler-failed:RuntimeError"
        assert "x-pso-attempt" not in dlq[0][2]
        await d.stop()
    asyncio.run(main())


def test_inline_mode_ignores_nothing_and_keeps_its_loop() -> None:
    async def main() -> None:
        a = MemoryAdapter()
        d = _runtime(a)
        attempts: list[int] = []

        def h(p, c) -> None:  # type: ignore[no-untyped-def]
            attempts.append(c.attempt)
            raise RuntimeError("no")
        d.register("orders.placed", h)
        await d.start()
        await d.publish("orders.placed", {"orderId": "x"})
        await _until(lambda: d.metrics.dead_lettered == 1)
        assert attempts == [1, 2, 3] and d.metrics.retried == 2
        await d.stop()
    asyncio.run(main())


def test_a_transport_without_delayed_retries_is_refused() -> None:
    class NoDelay(MemoryAdapter):
        delayed_retry = False

    async def main() -> None:
        d = _runtime(NoDelay(), retry_mode="delayed", retry_delays=("1s",))
        d.register("orders.placed", lambda p, c: None)
        with pytest.raises(DispatchError) as ex:
            await d.start()
        assert ex.value.code == "PSO_DISPATCH_RETRY_MODE"
    asyncio.run(main())


def test_scheduling_failure_leaves_the_message_unacknowledged() -> None:
    from pso.dispatch.adapter import Delivery

    async def main() -> None:
        d = _runtime(MemoryAdapter(), retry_mode="delayed", retry_delays=("1s",))
        d.register("orders.placed", lambda p, c: (_ for _ in ()).throw(RuntimeError("no")))
        body = d.prepare("orders.placed", {"orderId": "x"}).body
        out: list[str] = []

        async def ack() -> None:
            out.append("ack")

        async def nack() -> None:
            out.append("nack")

        async def broken(headers: dict[str, str], delay_ms: int) -> None:
            raise ConnectionError("down")
        await d._process(Delivery("orders", body, {}, ack, nack, retry_later=broken), "orders", d._handlers)
        assert out == ["nack"] and d.metrics.dead_lettered == 0
    asyncio.run(main())
