"""Publishing to PSO Channels (browsers) through Dispatch, as the Spring starter does.

The channel event is the payload of the declared Dispatch event ``channels.publish`` (``dispatch/channels.events.json``, written by
``pso channels:enable``), whose envelope carries this service's name as ``source``. The orchestrator checks that source against the
channel's ``publishers`` list and delivers the event to the subscribed browsers. Nothing here knows an orchestrator address.

- best effort, sent now: ``await dispatch.publish_channel("products", "billing.product-created", {...})``
- durable, with the data: ``await outbox.publish_channel(...)`` (FastAPI) / ``outbox.publish_channel(...)`` inside ``transaction.atomic()`` (Django)
"""
from __future__ import annotations

import json
import re
import uuid
from datetime import datetime, timezone
from typing import Any

from .observability import current_correlation_id

CHANNELS_EVENT = "channels.publish"
DEFAULT_MAX_PAYLOAD_BYTES = 32 * 1024

_CHANNEL = re.compile(r"[a-z][a-z0-9_-]{0,63}(\.[A-Za-z0-9_-]{1,64}){0,7}")
_EVENT = re.compile(r"[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*")
_ID = re.compile(r"[A-Za-z0-9_.:-]{8,100}")
_CORRELATION = re.compile(r"[A-Za-z0-9._-]{8,64}")


class ChannelPublishError(ValueError):
    """A channel event was refused before anything was sent (the same codes as the Spring starter)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def channel_message(source: str, channel: str, type: str, payload: Any, *, id: str | None = None, correlation_id: str | None = None,
                    max_payload_bytes: int = DEFAULT_MAX_PAYLOAD_BYTES) -> dict[str, Any]:
    """The validated message ``{v, id, type, channel, ts, correlationId?, source, payload}``."""
    if not isinstance(channel, str) or not _CHANNEL.fullmatch(channel):
        raise ChannelPublishError("PSO_CHANNEL_INVALID_CHANNEL", "the channel must be a concrete name such as candidate.c1 (lower-case first segment, then [A-Za-z0-9_-] segments): patterns and placeholders are not publishable")
    if not isinstance(type, str) or len(type) > 100 or not _EVENT.fullmatch(type):
        raise ChannelPublishError("PSO_CHANNEL_INVALID_EVENT", "the event type must be dotted lower-case, for example candidate.updated")
    if id is not None and not _ID.fullmatch(id):
        raise ChannelPublishError("PSO_CHANNEL_INVALID_EVENT", "the event id must be 8-100 characters of [A-Za-z0-9_.:-]")
    if hasattr(payload, "model_dump"):
        payload = payload.model_dump(mode="json")
    if not isinstance(payload, dict):
        raise ChannelPublishError("PSO_CHANNEL_INVALID_PAYLOAD", "the payload must be a JSON object (a dict or a pydantic model)")
    try:
        text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    except (TypeError, ValueError) as e:
        raise ChannelPublishError("PSO_CHANNEL_INVALID_PAYLOAD", f"the payload cannot be serialized to JSON ({e})") from e
    if len(text.encode("utf-8")) > max_payload_bytes:
        raise ChannelPublishError("PSO_CHANNEL_PAYLOAD_TOO_LARGE", f"the payload exceeds {max_payload_bytes} bytes")
    m: dict[str, Any] = {
        "v": 1,
        "id": id or str(uuid.uuid4()),
        "type": type,
        "channel": channel,
        "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
    }
    cid = correlation_id or current_correlation_id()
    if cid and _CORRELATION.fullmatch(cid):
        m["correlationId"] = cid
    m["source"] = source
    m["payload"] = json.loads(text)
    return m
