from __future__ import annotations

import asyncio
import json

import pytest

from pso.channels import CHANNELS_EVENT, ChannelPublishError, channel_message
from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.events import EventDecl, EventRegistry
from pso.settings import DispatchSettings
from pso.trust import DispatchTrust

# the declaration `pso channels:enable` writes (dispatch/channels.events.json)
SCHEMA = {"type": "object", "required": ["v", "id", "type", "channel", "ts", "source", "payload"], "additionalProperties": False,
          "properties": {"v": {"type": "integer"}, "id": {"type": "string"}, "type": {"type": "string"}, "channel": {"type": "string"}, "ts": {"type": "string"},
                         "correlationId": {"type": "string"}, "source": {"type": "string"}, "payload": {"type": "object"}}}


def test_a_channel_event_travels_as_the_declared_dispatch_event_with_this_service_as_source() -> None:
    async def main() -> None:
        reg = EventRegistry()
        reg.add(EventDecl(CHANNELS_EVENT, 1, "channels-events", SCHEMA, key="channel"))
        a = MemoryAdapter()
        d = Dispatch(source="intelligence", settings=DispatchSettings(enabled=True, provider="memory", trust=DispatchTrust()), adapter=a, registry=reg)
        await d.start(consume=False)
        cid = await d.publish_channel("products", "billing.product-created", {"productId": "p-1", "sku": "SKU-1"})
        channel, body, _ = a.published[0]
        assert channel == "channels-events"
        env = json.loads(body)
        assert env["type"] == CHANNELS_EVENT and env["source"] == "intelligence"
        m = env["payload"]
        assert m["id"] == cid and m["channel"] == "products" and m["type"] == "billing.product-created" and m["source"] == "intelligence" and m["v"] == 1
        assert m["payload"] == {"productId": "p-1", "sku": "SKU-1"}
        await d.stop()
    asyncio.run(main())


@pytest.mark.parametrize("channel,type,code", [
    ("candidate.{id}", "candidate.updated", "PSO_CHANNEL_INVALID_CHANNEL"),
    ("Products", "candidate.updated", "PSO_CHANNEL_INVALID_CHANNEL"),
    ("products\n", "candidate.updated", "PSO_CHANNEL_INVALID_CHANNEL"),
    ("products", "Product Created", "PSO_CHANNEL_INVALID_EVENT"),
])
def test_invalid_channels_and_event_types_are_refused(channel: str, type: str, code: str) -> None:
    with pytest.raises(ChannelPublishError) as e:
        channel_message("billing", channel, type, {"a": 1})
    assert e.value.code == code


def test_the_payload_must_be_an_object_within_the_size_limit() -> None:
    with pytest.raises(ChannelPublishError) as e:
        channel_message("billing", "products", "a.b", [1, 2])
    assert e.value.code == "PSO_CHANNEL_INVALID_PAYLOAD"
    with pytest.raises(ChannelPublishError) as e:
        channel_message("billing", "products", "a.b", {"s": "x" * 40_000})
    assert e.value.code == "PSO_CHANNEL_PAYLOAD_TOO_LARGE"
    assert channel_message("billing", "products.p1", "a.b", {"x": 1}, id="evt-12345678")["id"] == "evt-12345678"
