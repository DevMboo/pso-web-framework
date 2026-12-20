"""Distributed tracing of PSO services with OpenTelemetry: W3C Trace Context in and out, server, client, producer and consumer spans, OTLP export.

The configuration is the one every PSO runtime reads (the Node orchestrator, Spring, .NET, Laravel, FastAPI, Django):

* ``OTEL_EXPORTER_OTLP_ENDPOINT`` turns export on (``http://collector:4318``; spans go to ``<endpoint>/v1/traces``). Without it spans are still
  created and propagated (log lines carry their trace id), nothing is sent anywhere, and no collector is ever required;
* ``OTEL_EXPORTER_OTLP_PROTOCOL`` ``http/protobuf`` (default; ``http/json`` is refused by this SDK: its exporter speaks protobuf);
* ``OTEL_EXPORTER_OTLP_HEADERS`` ``name=value,...`` (credentials of the collector: never put them in the URL);
* ``OTEL_SERVICE_NAME`` (default: the PSO service name); ``PSO_OTEL_TRACES=false`` keeps tracing local even with an endpoint;
* ``PSO_OTEL_LOGS=true`` (opt-in, with an endpoint) also exports the printed log lines, redacted, to ``<endpoint>/v1/logs`` (pso.log_export);
* in production a remote endpoint must be ``https://``.

Spans never record request or response bodies, headers, query strings or credentials: only the method, the route template, the path, the
status, the peer service and the event type / channel. An unreachable collector costs a dropped batch (logged once), never a request.
"""

from __future__ import annotations

import logging
from collections.abc import Iterator, Mapping, MutableMapping
from contextlib import contextmanager
from dataclasses import dataclass, field
from urllib.parse import urlsplit

from opentelemetry import propagate, trace
from opentelemetry.context import Context
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk.trace.sampling import ALWAYS_ON, ParentBased
from opentelemetry.trace import Span, SpanKind, Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from .errors import ConfigurationError

log = logging.getLogger("pso.tracing")
_LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}


@dataclass(frozen=True)
class TracingSettings:
    service_name: str
    endpoint: str | None = None
    headers: dict[str, str] = field(default_factory=dict)
    enabled: bool = True
    #: PSO_OTEL_LOGS=true: the log lines are exported too (only with an endpoint)
    logs: bool = False


def load_tracing(env: Mapping[str, str], default_service: str, production: bool) -> TracingSettings:
    problems: list[str] = []
    raw = env.get("OTEL_EXPORTER_OTLP_ENDPOINT") or None
    if raw:
        u = urlsplit(raw)
        if u.scheme not in ("http", "https") or not u.hostname:
            problems.append("OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL")
        elif u.username or u.password:
            problems.append("OTEL_EXPORTER_OTLP_ENDPOINT must not contain credentials; use OTEL_EXPORTER_OTLP_HEADERS")
        elif production and u.scheme == "http" and u.hostname not in _LOCAL_HOSTS:
            problems.append("in production a remote OTLP endpoint must use https://")
    protocol = env.get("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
    if protocol != "http/protobuf":
        problems.append('OTEL_EXPORTER_OTLP_PROTOCOL must be "http/protobuf" for the Python SDK (gRPC and http/json are not supported)')
    headers: dict[str, str] = {}
    for part in [p.strip() for p in env.get("OTEL_EXPORTER_OTLP_HEADERS", "").split(",") if p.strip()]:
        name, sep, value = part.partition("=")
        if not sep or not name or not all(c.isalnum() or c == "-" for c in name):
            problems.append("OTEL_EXPORTER_OTLP_HEADERS must look like name=value,name2=value2")
            break
        headers[name] = value
    logs = (env.get("PSO_OTEL_LOGS") or "").strip().lower()
    if logs not in ("", "true", "false"):
        problems.append("PSO_OTEL_LOGS must be true or false")
    if problems:
        raise ConfigurationError(problems, "PSO_CONFIG_INVALID")
    return TracingSettings(env.get("OTEL_SERVICE_NAME") or default_service, raw, headers, env.get("PSO_OTEL_TRACES", "true").lower() != "false", logs == "true")


_provider: TracerProvider | None = None


def configure_tracing(s: TracingSettings) -> None:
    """Installs the tracer provider of this process once (spans always; export only with an endpoint) and the W3C propagator."""
    global _provider
    propagate.set_global_textmap(TraceContextTextMapPropagator())
    if _provider is not None:
        return
    _provider = TracerProvider(resource=Resource.create({"service.name": s.service_name, "service.namespace": "pso"}), sampler=ParentBased(ALWAYS_ON))
    if s.endpoint and s.enabled:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter  # noqa: PLC0415 - loaded only when exporting

        exporter = OTLPSpanExporter(endpoint=s.endpoint.rstrip("/") + "/v1/traces", headers=s.headers or None, timeout=5)
        _provider.add_span_processor(BatchSpanProcessor(exporter, max_queue_size=2048, schedule_delay_millis=1000, export_timeout_millis=5000))
        log.info("trace export enabled", extra={"pso": {"endpoint": urlsplit(s.endpoint)._replace(query="", fragment="").geturl(), "serviceName": s.service_name}})
    trace.set_tracer_provider(_provider)
    if s.endpoint and s.logs:
        from .log_export import configure_log_export  # noqa: PLC0415 - the logs SDK is loaded only when exporting

        configure_log_export(s.endpoint, s.headers, s.service_name, _provider.resource)
        log.info("log export enabled", extra={"pso": {"endpoint": urlsplit(s.endpoint)._replace(query="", fragment="").geturl(), "serviceName": s.service_name}})


def shutdown_tracing() -> None:
    """Flushes the spans still queued (graceful shutdown); bounded by the exporter timeout."""
    if _provider is not None:
        try:
            _provider.force_flush(5000)
        except Exception:  # noqa: BLE001 - a collector that is gone must not hold the shutdown
            pass
    from .log_export import flush_log_export  # noqa: PLC0415

    flush_log_export(5000)


def tracer() -> trace.Tracer:
    return trace.get_tracer("pso")


def extract(carrier: Mapping[str, str]) -> Context:
    return propagate.extract({k.lower(): v for k, v in carrier.items()})


def inject(headers: MutableMapping[str, str]) -> None:
    propagate.inject(headers)


@contextmanager
def server_span(method: str, path: str, headers: Mapping[str, str]) -> Iterator[Span]:
    """The span of an incoming request, child of the caller's ``traceparent`` (a new trace when there is none or it is invalid)."""
    with tracer().start_as_current_span(method, context=extract(headers), kind=SpanKind.SERVER,
                                        attributes={"http.request.method": method, "url.path": path}, record_exception=False) as span:
        yield span


def finish_server_span(span: Span, status: int, route: str | None, method: str) -> None:
    if route:
        span.set_attribute("http.route", route)
        span.update_name(f"{method} {route}")
    span.set_attribute("http.response.status_code", status)
    if status >= 500:
        span.set_status(Status(StatusCode.ERROR))


@contextmanager
def client_span(service: str, method: str, path: str) -> Iterator[Span]:
    with tracer().start_as_current_span(f"{method}", kind=SpanKind.CLIENT, attributes={"http.request.method": method, "server.address": service, "url.path": path.split("?")[0]},
                                        record_exception=False) as span:
        yield span


@contextmanager
def producer_span(event_type: str, channel: str) -> Iterator[Span]:
    with tracer().start_as_current_span(f"{channel} publish", kind=SpanKind.PRODUCER, record_exception=False,
                                        attributes={"messaging.system": "pso-dispatch", "messaging.operation.type": "publish", "messaging.destination.name": channel, "pso.event.type": event_type}) as span:
        yield span


@contextmanager
def consumer_span(event_type: str, channel: str, group: str, event_id: str, trace_ctx: Mapping[str, str] | None) -> Iterator[Span]:
    """The span of one delivery, child of the producer's span carried in the envelope's ``trace`` (a new trace when it has none)."""
    with tracer().start_as_current_span(f"{channel} process", context=extract(dict(trace_ctx or {})), kind=SpanKind.CONSUMER, record_exception=False,
                                        attributes={"messaging.system": "pso-dispatch", "messaging.operation.type": "process", "messaging.destination.name": channel,
                                                    "messaging.consumer.group.name": group, "messaging.message.id": event_id, "pso.event.type": event_type}) as span:
        yield span


def current_trace_context() -> dict[str, str] | None:
    """``{"traceparent": ..., "tracestate"?: ...}`` of the current span, for an envelope."""
    carrier: dict[str, str] = {}
    propagate.inject(carrier)
    return {k: v for k, v in carrier.items() if k in ("traceparent", "tracestate")} or None
