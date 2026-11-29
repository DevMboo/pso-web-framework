"""The canonical PSO Dispatch envelope (version 1), identical in every runtime.

Field order on the wire is fixed; payload keys are sorted. No class or type name of any runtime ever appears in a message.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable

from .canonical import dumps, loads, utf16_len
from .errors import DispatchError

LIMITS = {"max_bytes": 1_048_576, "max_meta_length": 256, "max_payload_depth": 32}
_ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_TYPE = re.compile(r"^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$")
_SOURCE = re.compile(r"^[a-z][a-z0-9]*(-[a-z0-9]+)*$")
_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$")
_TRACEPARENT = re.compile(r"^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$")
_CHANNEL = re.compile(r"^[a-z][a-z0-9]*([._-][a-z0-9]+)*$")
FIELDS = ("envelopeVersion", "id", "type", "version", "source", "occurredAt", "correlationId", "causationId", "trace", "contentType", "payload")


def is_event_name(s: str) -> bool:
    return bool(_TYPE.fullmatch(s))


def is_channel_name(s: str) -> bool:
    return bool(_CHANNEL.fullmatch(s)) and len(s) <= 100


def _depth(v: Any, d: int = 0) -> int:
    if d > LIMITS["max_payload_depth"]:
        return d
    if isinstance(v, list):
        return max([_depth(x, d + 1) for x in v], default=d)
    if isinstance(v, dict):
        return max([_depth(x, d + 1) for x in v.values()], default=d)
    return d


def _is_int(v: Any) -> bool:
    return (isinstance(v, int) and not isinstance(v, bool)) or (isinstance(v, float) and v.is_integer())


def envelope_problems(e: Any) -> list[str]:
    """The problems of an envelope (empty when valid). Unknown top-level members are refused: metadata cannot smuggle data."""
    if not isinstance(e, dict):
        return ["envelope must be a JSON object"]
    p: list[str] = [f'unknown field "{k}"' for k in e if k not in FIELDS]
    if not (_is_int(e.get("envelopeVersion")) and e.get("envelopeVersion") == 1):
        p.append("envelopeVersion must be 1")

    def s(k: str, rx: re.Pattern[str], required: bool = True) -> None:
        v = e.get(k)
        if v is None and k not in e:
            if required:
                p.append(f"{k} is required")
            return
        if not isinstance(v, str) or utf16_len(v) > LIMITS["max_meta_length"] or not rx.fullmatch(v):
            p.append(f"{k} is invalid")

    s("id", _ID); s("type", _TYPE); s("source", _SOURCE); s("occurredAt", _TIME); s("correlationId", _ID); s("causationId", _ID, False)
    v = e.get("version")
    if not _is_int(v) or v < 1:
        p.append("version must be an integer >= 1")
    if e.get("contentType") != "application/json":
        p.append("contentType must be application/json")
    if "payload" not in e:
        p.append("payload is required")
    elif _depth(e["payload"]) > LIMITS["max_payload_depth"]:
        p.append("payload is nested too deeply")
    if "trace" in e:
        t = e["trace"]
        if not isinstance(t, dict):
            p.append("trace must be an object")
        else:
            p.extend(f'unknown trace field "{k}"' for k in t if k not in ("traceparent", "tracestate"))
            if not isinstance(t.get("traceparent"), str) or not _TRACEPARENT.fullmatch(t["traceparent"]):
                p.append("trace.traceparent is invalid")
            if "tracestate" in t and (not isinstance(t["tracestate"], str) or utf16_len(t["tracestate"]) > 512):
                p.append("trace.tracestate is invalid")
    return p


@dataclass(frozen=True)
class Envelope:
    id: str
    type: str
    version: int
    source: str
    occurred_at: str
    correlation_id: str
    payload: Any
    causation_id: str | None = None
    trace: dict[str, str] | None = None
    content_type: str = "application/json"
    envelope_version: int = 1
    extra: dict[str, Any] = field(default_factory=dict, compare=False, repr=False)

    def as_wire(self) -> dict[str, Any]:
        o: dict[str, Any] = {"envelopeVersion": self.envelope_version, "id": self.id, "type": self.type, "version": self.version, "source": self.source,
                             "occurredAt": self.occurred_at, "correlationId": self.correlation_id}
        if self.causation_id is not None:
            o["causationId"] = self.causation_id
        if self.trace is not None:
            o["trace"] = {"traceparent": self.trace["traceparent"], **({"tracestate": self.trace["tracestate"]} if "tracestate" in self.trace else {})}
        o["contentType"] = self.content_type
        o["payload"] = self.payload
        return o

    @staticmethod
    def from_wire(o: dict[str, Any]) -> "Envelope":
        return Envelope(id=o["id"], type=o["type"], version=int(o["version"]), source=o["source"], occurred_at=o["occurredAt"], correlation_id=o["correlationId"],
                        payload=o["payload"], causation_id=o.get("causationId"), trace=o.get("trace"), content_type=o["contentType"], envelope_version=int(o["envelopeVersion"]))


def _sorted(v: Any) -> Any:
    if isinstance(v, list):
        return [_sorted(x) for x in v]
    if isinstance(v, dict):
        return {k: _sorted(x) for k, x in v.items()}
    return v


def serialize(e: Envelope) -> bytes:
    """Canonical bytes: envelope members in the fixed order, payload keys sorted (the bytes a signature covers)."""
    wire = e.as_wire()
    bad = envelope_problems(wire)
    if bad:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + "; ".join(bad))
    head = dumps({k: v for k, v in wire.items() if k != "payload"})
    text = head[:-1] + ',"payload":' + dumps(wire["payload"], sort_keys=True) + "}"
    data = text.encode("utf-8")
    if len(data) > LIMITS["max_bytes"]:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_TOO_LARGE", f"envelope exceeds {LIMITS['max_bytes']} bytes")
    return data


def parse(raw: bytes | str, max_bytes: int = LIMITS["max_bytes"]) -> Envelope:
    """Parses untrusted bytes into an envelope. Only plain JSON data is produced."""
    data = raw.encode("utf-8") if isinstance(raw, str) else raw
    if len(data) > max_bytes:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_TOO_LARGE", f"message exceeds {max_bytes} bytes")
    try:
        v = loads(data)
    except (ValueError, UnicodeDecodeError) as ex:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_INVALID", "message is not valid JSON") from ex
    bad = envelope_problems(v)
    if bad:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + "; ".join(bad))
    return Envelope.from_wire(v)


def utc_now_iso(now: Callable[[], datetime] | None = None) -> str:
    """RFC 3339, UTC, millisecond precision: 2026-11-07T12:00:00.000Z (the form ``Date.toISOString`` writes)."""
    t = (now or (lambda: datetime.now(timezone.utc)))().astimezone(timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def create(type: str, version: int, source: str, payload: Any, *, correlation_id: str | None = None, causation_id: str | None = None,
           trace: dict[str, str] | None = None, id: str | None = None, now: Callable[[], datetime] | None = None) -> Envelope:
    e = Envelope(id=id or str(uuid.uuid4()), type=type, version=version, source=source, occurred_at=utc_now_iso(now),
                 correlation_id=correlation_id or str(uuid.uuid4()), payload=payload, causation_id=causation_id, trace=trace)
    bad = envelope_problems(e.as_wire())
    if bad:
        raise DispatchError("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + "; ".join(bad))
    return e
