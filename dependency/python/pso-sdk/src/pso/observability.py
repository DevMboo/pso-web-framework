"""Correlation, structured logging with redaction, W3C trace context and in-process metrics, shared by FastAPI and Django.

* correlation id: an incoming ``X-Correlation-ID`` of 8-64 characters from ``[A-Za-z0-9._-]`` is kept, anything else is replaced
  by a new UUID; the id is answered in the response header, put on every log line and every Dispatch envelope the request publishes;
* logs: one JSON object per line (``ts, level, logger, message, service, correlationId, traceId`` + fields); JWTs, bearer / basic
  credentials, credentials in URLs and ``password|secret|token|api_key=`` pairs are replaced by ``[REDACTED]`` (the rules of the
  Node logger and of the Spring starter);
* traces: ``traceparent`` is accepted, continued and propagated (a child span id per request); when the OpenTelemetry API is
  installed and configured by the application, its current span is used instead. Nothing is ever sent anywhere by PSO itself.
"""

from __future__ import annotations

import contextvars
import json
import logging
import re
import secrets
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any

REDACTED = "[REDACTED]"
_JWT = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_BEARER = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE)
_URL_CREDENTIALS = re.compile(r"\b([a-z][a-z0-9+.-]*://)([^\s/:@]+):([^\s/@]+)@", re.IGNORECASE)
_PAIR = re.compile(r"\b(password|passwd|secret|token|api[-_]?key)=([^\s&;,]+)", re.IGNORECASE)
_SAFE_ID = re.compile(r"^[A-Za-z0-9._-]{8,64}$")
_TRACEPARENT = re.compile(r"^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")

correlation_id_var: contextvars.ContextVar[str | None] = contextvars.ContextVar("pso_correlation_id", default=None)
traceparent_var: contextvars.ContextVar[str | None] = contextvars.ContextVar("pso_traceparent", default=None)


def redact(text: str) -> str:
    if not text:
        return text
    out = _JWT.sub(REDACTED, text)
    out = _BEARER.sub(lambda m: f"{m.group(1)} {REDACTED}", out)
    out = _URL_CREDENTIALS.sub(lambda m: f"{m.group(1)}{REDACTED}@", out)
    return _PAIR.sub(lambda m: f"{m.group(1)}={REDACTED}", out)


def accept_correlation_id(incoming: str | None) -> str:
    return incoming if incoming is not None and _SAFE_ID.fullmatch(incoming) else str(uuid.uuid4())


def current_correlation_id() -> str | None:
    return correlation_id_var.get()


def continue_trace(incoming: str | None) -> str:
    """The traceparent of this request: the caller's trace with a new span id, or a new trace (sampled flag kept)."""
    m = _TRACEPARENT.fullmatch(incoming or "")
    if m and m.group(2) != "0" * 32 and m.group(3) != "0" * 16 and m.group(1) != "ff":
        return f"00-{m.group(2)}-{secrets.token_hex(8)}-{m.group(4)}"
    return f"00-{secrets.token_hex(16)}-{secrets.token_hex(8)}-01"


def current_traceparent() -> str | None:
    try:  # an application that configured OpenTelemetry gets its spans propagated
        from opentelemetry import trace  # noqa: PLC0415 - optional dependency, resolved only when present

        ctx = trace.get_current_span().get_span_context()
        if ctx.is_valid:
            return f"00-{ctx.trace_id:032x}-{ctx.span_id:016x}-{int(ctx.trace_flags):02x}"
    except ImportError:
        pass
    return traceparent_var.get()


def trace_id() -> str | None:
    tp = current_traceparent()
    return tp.split("-")[1] if tp else None


class JsonFormatter(logging.Formatter):
    """One redacted JSON object per line."""

    def __init__(self, service: str) -> None:
        super().__init__()
        self.service = service

    def format(self, record: logging.LogRecord) -> str:
        return json.dumps(self.fields(record), ensure_ascii=False, default=str)

    def fields(self, record: logging.LogRecord) -> dict[str, Any]:
        """The redacted object of one line (also what the OTLP log export sends: pso.log_export)."""
        o: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{int(record.msecs):03d}Z",
            "level": record.levelname.lower(), "logger": record.name, "message": redact(record.getMessage()), "service": self.service,
        }
        cid = correlation_id_var.get()
        if cid:
            o["correlationId"] = cid
        tid = trace_id()
        if tid:
            o["traceId"] = tid
        fields = getattr(record, "pso", None)
        if isinstance(fields, dict):
            for k, v in fields.items():
                if k not in o:
                    o[k] = redact(v) if isinstance(v, str) else v
        if record.exc_info:
            o["error"] = record.exc_info[0].__name__ if record.exc_info[0] else "error"
            o["stack"] = redact(self.formatException(record.exc_info))
        return o


class RedactingTextFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


def configure_logging(service: str, level: str = "info", fmt: str = "json") -> None:
    """Installs the PSO formatter on the root logger (idempotent). Framework loggers keep their own levels."""
    root = logging.getLogger()
    for h in list(root.handlers):
        if getattr(h, "_pso", False):
            root.removeHandler(h)
    h = logging.StreamHandler(sys.stdout)
    h._pso = True  # type: ignore[attr-defined]
    h.setFormatter(JsonFormatter(service) if fmt == "json" else RedactingTextFormatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    root.addHandler(h)
    root.setLevel(level.upper() if level.upper() in ("DEBUG", "INFO", "WARNING", "ERROR") else "INFO")


class Metrics:
    """Process-local counters and timings in the Prometheus text format (``GET /metrics``); nothing is pushed anywhere."""

    def __init__(self, service: str) -> None:
        self.service = service
        self._lock = threading.Lock()
        self._counters: dict[tuple[str, tuple[tuple[str, str], ...]], float] = {}
        self._sums: dict[tuple[str, tuple[tuple[str, str], ...]], tuple[int, float]] = {}
        self.started = time.time()

    def inc(self, name: str, value: float = 1.0, **labels: str) -> None:
        k = (name, tuple(sorted(labels.items())))
        with self._lock:
            self._counters[k] = self._counters.get(k, 0.0) + value

    def observe(self, name: str, seconds: float, **labels: str) -> None:
        k = (name, tuple(sorted(labels.items())))
        with self._lock:
            n, s = self._sums.get(k, (0, 0.0))
            self._sums[k] = (n + 1, s + seconds)

    def render(self, extra: dict[str, float] | None = None) -> str:
        def lab(ls: tuple[tuple[str, str], ...]) -> str:
            all_ = (("service", self.service),) + ls
            return "{" + ",".join(f'{k}="{str(v).replace(chr(92), chr(92) * 2).replace(chr(34), chr(92) + chr(34))}"' for k, v in all_) + "}"
        lines = [f"pso_process_uptime_seconds{lab(())} {time.time() - self.started:.3f}"]
        with self._lock:
            for (name, ls), v in sorted(self._counters.items()):
                lines.append(f"{name}{lab(ls)} {v:g}")
            for (name, ls), (n, s) in sorted(self._sums.items()):
                lines.append(f"{name}_count{lab(ls)} {n}")
                lines.append(f"{name}_sum{lab(ls)} {s:.6f}")
        for k, v in sorted((extra or {}).items()):
            lines.append(f"{k}{lab(())} {v:g}")
        return "\n".join(lines) + "\n"
