"""OTLP export of the service's log lines (opt-in): ``PSO_OTEL_LOGS=true`` together with ``OTEL_EXPORTER_OTLP_ENDPOINT``.

Each exported record is a line the service already prints (a handler beside the PSO stream handler on the root logger, so the same level
filter applies), built by the same :class:`pso.observability.JsonFormatter` code: the body and every string attribute are REDACTED before
they reach the OpenTelemetry SDK. Severity follows the OpenTelemetry logs data model (DEBUG 5, INFO 9, WARN 13, ERROR 17, FATAL 21); the
trace and span ids are those of the active span (the request or the Dispatch handler). The official SDK (``opentelemetry.sdk._logs``)
batches in a bounded queue (2048) and posts to ``<endpoint>/v1/logs`` with OTEL_EXPORTER_OTLP_HEADERS; an export failure never reaches
the application. Without the flag nothing is installed.
"""

from __future__ import annotations

import json
import logging
from typing import Any

from .observability import JsonFormatter, redact

#: loggers whose records are never exported: the exporter's own (an export failure logged and exported again would loop)
_SKIP = ("opentelemetry", "urllib3", "requests")
#: the printed fields that are the record itself, not attributes
_RECORD_FIELDS = ("ts", "level", "message")


def severity(levelno: int) -> tuple[int, str]:
    if levelno >= logging.CRITICAL:
        return 21, "FATAL"
    if levelno >= logging.ERROR:
        return 17, "ERROR"
    if levelno >= logging.WARNING:
        return 13, "WARN"
    if levelno >= logging.INFO:
        return 9, "INFO"
    if levelno >= logging.DEBUG:
        return 5, "DEBUG"
    return 1, "TRACE"


def _attr(v: Any) -> Any:
    if v is None:
        return None
    if isinstance(v, str):
        return redact(v)
    if isinstance(v, (bool, int, float)):
        return v
    return redact(json.dumps(v, ensure_ascii=False, default=str))  # nested values: their JSON text, redacted like a string


class OtlpLogHandler(logging.Handler):
    """Hands each record, redacted, to an OpenTelemetry logger (the SDK's batch processor does the rest)."""

    def __init__(self, otel_logger: Any, service: str) -> None:
        super().__init__()
        self._otel = otel_logger
        self._fmt = JsonFormatter(service)

    def emit(self, record: logging.LogRecord) -> None:
        if record.name.startswith(_SKIP):
            return
        try:
            o = self._fmt.fields(record)
            attributes = {k: a for k, v in o.items() if k not in _RECORD_FIELDS and (a := _attr(v)) is not None}
            number, text = severity(record.levelno)
            from opentelemetry._logs import SeverityNumber  # noqa: PLC0415 - loaded with the SDK, only when export is on

            ts = int(record.created * 1_000_000_000)
            # context: the current one (the active span of the request or Dispatch handler) -> trace_id / span_id of the record
            self._otel.emit(timestamp=ts, observed_timestamp=ts, severity_number=SeverityNumber(number), severity_text=text,
                            body=o["message"], attributes=attributes)
        except Exception:  # noqa: BLE001 - the export never affects the application
            pass


_provider: Any = None
_handler: OtlpLogHandler | None = None


def configure_log_export(endpoint: str, headers: dict[str, str], service_name: str, resource: Any) -> None:
    """Installs the logger provider, its bounded batch processor and the OTLP/HTTP exporter, and the handler on the root logger (once)."""
    global _provider, _handler
    if _provider is not None:
        return
    from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter  # noqa: PLC0415 - loaded only when exporting
    from opentelemetry.sdk._logs import LoggerProvider  # noqa: PLC0415
    from opentelemetry.sdk._logs.export import BatchLogRecordProcessor  # noqa: PLC0415

    _provider = LoggerProvider(resource=resource, shutdown_on_exit=True)
    exporter = OTLPLogExporter(endpoint=endpoint.rstrip("/") + "/v1/logs", headers=headers or None, timeout=5)
    _provider.add_log_record_processor(BatchLogRecordProcessor(exporter, max_queue_size=2048, max_export_batch_size=512, schedule_delay_millis=1000,
                                                               export_timeout_millis=5000))
    _handler = OtlpLogHandler(_provider.get_logger("pso"), service_name)
    _handler._pso_otlp = True  # type: ignore[attr-defined]
    logging.getLogger().addHandler(_handler)


def log_export_enabled() -> bool:
    return _handler is not None


def flush_log_export(timeout_ms: int = 5000) -> None:
    """Sends the records still queued (graceful shutdown), bounded by ``timeout_ms``."""
    if _provider is not None:
        try:
            _provider.force_flush(timeout_ms)
        except Exception:  # noqa: BLE001 - a collector that is gone must not hold the shutdown
            pass


def shutdown_log_export() -> None:
    """Flushes, removes the handler and stops the provider (tests; a process exit flushes on its own)."""
    global _provider, _handler
    if _handler is not None:
        logging.getLogger().removeHandler(_handler)
        _handler = None
    if _provider is not None:
        flush_log_export()
        try:
            _provider.shutdown()
        except Exception:  # noqa: BLE001
            pass
        _provider = None
