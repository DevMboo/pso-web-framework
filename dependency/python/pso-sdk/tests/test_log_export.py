"""OTLP log export (opt-in, PSO_OTEL_LOGS=true): a local HTTP server records POST /v1/logs; the service runs in a child process so that
its tracer / logger providers are configured from the environment exactly as at start-up."""

from __future__ import annotations

import os
import subprocess
import sys
import textwrap
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Iterator

import pytest
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import ExportLogsServiceRequest

from pso.errors import ConfigurationError
from pso.log_export import severity
from pso.tracing import load_tracing

SECRET = "hunter2"
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.c2lnbmF0dXJlLXZhbHVl"
SERVICE = textwrap.dedent(f"""
    import logging, sys
    from pso.observability import configure_logging
    from pso.tracing import configure_tracing, load_tracing, server_span, shutdown_tracing
    import os
    configure_logging("orders", "info", "json")
    configure_tracing(load_tracing(dict(os.environ), "orders", production=False))
    log = logging.getLogger("orders.api")
    with server_span("GET", "/orders/1", {{"traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"}}) as span:
        log.warning("login failed password={SECRET} for user", extra={{"pso": {{"token": "Bearer {JWT}", "orderId": "o-1", "attempt": 2}}}})
        print("SPAN", format(span.get_span_context().span_id, "016x"), flush=True)
    log.debug("not printed: below the level")
    log.error("outside any request")
    shutdown_tracing()
""")


class _Collector(BaseHTTPRequestHandler):
    bodies: list[tuple[str, bytes]] = []

    def do_POST(self) -> None:  # noqa: N802
        n = int(self.headers.get("content-length") or 0)
        _Collector.bodies.append((self.path, self.rfile.read(n)))
        self.send_response(200)
        self.send_header("content-type", "application/x-protobuf")
        self.end_headers()

    def log_message(self, *a: object) -> None:
        pass


@pytest.fixture()
def collector() -> Iterator[str]:
    _Collector.bodies = []
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Collector)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()


def _run(env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    src = Path(__file__).resolve().parents[1] / "src"
    full = {**{k: v for k, v in os.environ.items() if not k.startswith(("OTEL_", "PSO_OTEL"))}, "PYTHONPATH": str(src), **env}
    return subprocess.run([sys.executable, "-c", SERVICE], env=full, capture_output=True, text=True, timeout=60, check=True)


def test_logs_are_exported_redacted_with_severity_and_trace(collector: str) -> None:
    out = _run({"OTEL_EXPORTER_OTLP_ENDPOINT": collector, "PSO_OTEL_LOGS": "true", "OTEL_EXPORTER_OTLP_HEADERS": "x-collector-key=k1", "OTEL_SERVICE_NAME": "orders-svc"})
    raw = b"".join(b for p, b in _Collector.bodies if p == "/v1/logs")
    assert raw, f"nothing posted to /v1/logs: {[p for p, _ in _Collector.bodies]}"
    assert SECRET.encode() not in raw and JWT.encode() not in raw, "redacted BEFORE export"
    assert b"login failed password=[REDACTED] for user" in raw
    records = []
    for p, b in _Collector.bodies:
        if p != "/v1/logs":
            continue
        req = ExportLogsServiceRequest()
        req.ParseFromString(b)
        for rl in req.resource_logs:
            assert {a.key: a.value.string_value for a in rl.resource.attributes}["service.name"] == "orders-svc"
            for sl in rl.scope_logs:
                records += list(sl.log_records)
    by_body = {r.body.string_value: r for r in records}
    # the printed lines only (same level filter: no debug line); the start-up line of the export itself is one of them
    assert set(by_body) == {"log export enabled", "login failed password=[REDACTED] for user", "outside any request"}
    w = by_body["login failed password=[REDACTED] for user"]
    attrs = {a.key: a.value for a in w.attributes}
    assert w.severity_number == 13 and w.severity_text == "WARN"
    assert w.trace_id.hex() == "4bf92f3577b34da6a3ce929d0e0e4736"
    span_line = next(line for line in out.stdout.splitlines() if line.startswith("SPAN "))
    assert w.span_id.hex() == span_line.split()[1], "the span id of the active request span"
    assert attrs["token"].string_value == "Bearer [REDACTED]" and attrs["orderId"].string_value == "o-1" and attrs["attempt"].int_value == 2
    assert attrs["logger"].string_value == "orders.api" and attrs["traceId"].string_value == "4bf92f3577b34da6a3ce929d0e0e4736"
    e = by_body["outside any request"]
    assert e.severity_number == 17 and e.severity_text == "ERROR" and e.trace_id == b""
    assert SECRET not in out.stdout, "the printed line is redacted as well"


@pytest.mark.parametrize("flag", [None, "false", ""])
def test_nothing_is_sent_without_the_flag(collector: str, flag: str | None) -> None:
    _run({"OTEL_EXPORTER_OTLP_ENDPOINT": collector, **({"PSO_OTEL_LOGS": flag} if flag is not None else {})})
    assert [p for p, _ in _Collector.bodies if p == "/v1/logs"] == []
    assert "/v1/traces" in [p for p, _ in _Collector.bodies], "traces still go out: only logs are opt-in"


def test_nothing_is_installed_without_an_endpoint() -> None:
    out = subprocess.run([sys.executable, "-c", "import os; from pso.tracing import configure_tracing, load_tracing; import pso.log_export as e;"
                          "configure_tracing(load_tracing({'PSO_OTEL_LOGS': 'true'}, 'x', False)); print(e.log_export_enabled())"],
                         env={**os.environ, "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src")}, capture_output=True, text=True, timeout=60, check=True)
    assert out.stdout.strip() == "False"


def test_configuration_and_severity() -> None:
    assert load_tracing({"PSO_OTEL_LOGS": "true"}, "x", False).logs is True
    assert load_tracing({"PSO_OTEL_LOGS": "FALSE"}, "x", False).logs is False and load_tracing({}, "x", False).logs is False
    with pytest.raises(ConfigurationError) as e:
        load_tracing({"PSO_OTEL_LOGS": "yes"}, "x", False)
    assert "PSO_OTEL_LOGS" in str(e.value)
    assert [severity(n) for n in (5, 10, 20, 30, 40, 50)] == [(1, "TRACE"), (5, "DEBUG"), (9, "INFO"), (13, "WARN"), (17, "ERROR"), (21, "FATAL")]
