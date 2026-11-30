"""Tracing of pso-sdk: W3C continuation of the caller's trace, Dispatch producer -> consumer parent/child through the envelope, the
configuration rules shared with every PSO runtime, and log lines carrying the trace id."""

from __future__ import annotations

import asyncio
import json

import pytest
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind

from pso import tracing
from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.errors import ConfigurationError
from pso.events import EventDecl, EventRegistry
from pso.observability import trace_id
from pso.settings import DispatchSettings

EXPORTER = InMemorySpanExporter()
tracing.configure_tracing(tracing.TracingSettings("orders"))
assert tracing._provider is not None
tracing._provider.add_span_processor(SimpleSpanProcessor(EXPORTER))
CALLER = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"


def test_a_request_continues_the_callers_trace() -> None:
    EXPORTER.clear()
    with tracing.server_span("GET", "/orders/1", {"traceparent": CALLER}) as span:
        tracing.finish_server_span(span, 200, "/orders/{id}", "GET")
        assert trace_id() == "4bf92f3577b34da6a3ce929d0e0e4736", "log lines carry the caller's trace id"
        out: dict[str, str] = {}
        tracing.inject(out)
    s = EXPORTER.get_finished_spans()[-1]
    assert s.kind == SpanKind.SERVER and s.name == "GET /orders/{id}"
    assert format(s.context.trace_id, "032x") == "4bf92f3577b34da6a3ce929d0e0e4736" and format(s.parent.span_id, "016x") == "00f067aa0ba902b7"
    assert out["traceparent"].split("-")[1] == "4bf92f3577b34da6a3ce929d0e0e4736" and out["traceparent"].split("-")[2] == format(s.context.span_id, "016x")
    assert "url.query" not in s.attributes and s.attributes["url.path"] == "/orders/1"


def test_an_invalid_traceparent_starts_a_new_trace() -> None:
    EXPORTER.clear()
    with tracing.server_span("GET", "/x", {"traceparent": "00-00000000000000000000000000000000-00f067aa0ba902b7-01"}):
        pass
    s = EXPORTER.get_finished_spans()[-1]
    assert s.parent is None and s.context.trace_id != 0


def test_dispatch_consumer_span_is_a_child_of_the_producer_span() -> None:
    EXPORTER.clear()
    reg = EventRegistry()
    reg.add(EventDecl("orders.placed", 1, "orders", {"type": "object"}))
    a = MemoryAdapter()
    d = Dispatch(source="orders", settings=DispatchSettings(enabled=True, provider="memory"), adapter=a, registry=reg)
    seen: list[str | None] = []
    d.register("orders.placed", lambda p, c: seen.append(trace_id()))

    async def main() -> None:
        await d.start()
        with tracing.server_span("POST", "/orders", {"traceparent": CALLER}):
            await d.publish("orders.placed", {"orderId": "o-1"})
        for _ in range(200):
            if seen:
                break
            await asyncio.sleep(0.01)
        await d.stop()
    asyncio.run(main())
    spans = {s.kind: s for s in EXPORTER.get_finished_spans()}
    producer, consumer = spans[SpanKind.PRODUCER], spans[SpanKind.CONSUMER]
    env = json.loads(a.published[0][1])
    assert env["trace"]["traceparent"].split("-")[2] == format(producer.context.span_id, "016x"), "the envelope carries the producer span"
    assert consumer.parent.span_id == producer.context.span_id and consumer.context.trace_id == producer.context.trace_id
    assert format(producer.context.trace_id, "032x") == "4bf92f3577b34da6a3ce929d0e0e4736" and seen == ["4bf92f3577b34da6a3ce929d0e0e4736"]
    assert consumer.attributes["messaging.destination.name"] == "orders" and consumer.name == "orders process"


def test_configuration_rules() -> None:
    s = tracing.load_tracing({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://collector:4318", "OTEL_EXPORTER_OTLP_HEADERS": "x-key=abc"}, "orders", production=False)
    assert s.endpoint == "http://collector:4318" and s.headers == {"x-key": "abc"} and s.enabled and s.service_name == "orders"
    assert tracing.load_tracing({}, "orders", production=True).endpoint is None, "no collector configured: tracing stays local"
    for env, production in [({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://collector.example:4318"}, True), ({"OTEL_EXPORTER_OTLP_ENDPOINT": "https://u:p@c:4318"}, False),
                            ({"OTEL_EXPORTER_OTLP_PROTOCOL": "grpc"}, False), ({"OTEL_EXPORTER_OTLP_HEADERS": "bad header"}, False)]:
        with pytest.raises(ConfigurationError):
            tracing.load_tracing(env, "orders", production=production)
    assert tracing.load_tracing({"OTEL_EXPORTER_OTLP_ENDPOINT": "http://localhost:4318"}, "o", production=True).endpoint, "a local collector is allowed in production"
    assert not tracing.load_tracing({"PSO_OTEL_TRACES": "false"}, "o", production=False).enabled
