"""In-process transport for tests and local work without a broker. Refused in production by the settings."""

from __future__ import annotations

import asyncio
import uuid
from collections import defaultdict

from .adapter import Delivery, Health, PublishResult, Subscription

ACK = "in process memory: lost when the process ends (tests only)"


class _Handle:
    def __init__(self, task: asyncio.Task[None]) -> None:
        self.task = task

    async def stop(self, timeout_ms: int) -> None:
        self.task.cancel()
        try:
            await self.task
        except (asyncio.CancelledError, Exception):  # noqa: BLE001
            pass


class MemoryAdapter:
    provider = "memory"
    publish_ack = ACK
    delayed_retry = True  # retry_later re-queues the message after the delay (in process: lost on restart, tests only)

    def __init__(self) -> None:
        # one queue per (channel, group); every message published to a channel reaches each group once, like a broker
        self._queues: dict[tuple[str, str], asyncio.Queue[tuple[bytes, dict[str, str]]]] = {}
        self._groups: dict[str, set[str]] = defaultdict(set)
        self.published: list[tuple[str, bytes, dict[str, str]]] = []
        self._handles: list[_Handle] = []

    async def connect(self) -> None:
        return None

    async def publish_raw(self, channel: str, body: bytes, *, key: str | None = None, headers: dict[str, str] | None = None, timeout_ms: int | None = None,
                          id: str | None = None, routing_key: str | None = None) -> PublishResult:
        h = dict(headers or {})
        self.published.append((channel, body, h))
        for g in self._groups[channel]:
            self._queues[(channel, g)].put_nowait((body, h))
        return PublishResult(id or str(uuid.uuid4()), channel, "memory", ACK)

    async def subscribe(self, s: Subscription) -> _Handle:
        q = self._queues.setdefault((s.channel, s.group), asyncio.Queue())
        self._groups[s.channel].add(s.group)
        sem = asyncio.Semaphore(max(1, s.concurrency))

        async def one(body: bytes, h: dict[str, str]) -> None:
            async with sem:
                async def ack() -> None:
                    return None

                async def nack() -> None:
                    await asyncio.sleep(0.05)
                    q.put_nowait((body, h))

                async def retry_later(headers: dict[str, str], delay_ms: int) -> None:
                    asyncio.get_running_loop().call_later(delay_ms / 1000, q.put_nowait, (body, dict(headers)))
                await s.on_message(Delivery(s.channel, body, h, ack, nack, retry_later=retry_later))

        async def loop() -> None:
            while True:
                body, h = await q.get()
                asyncio.get_running_loop().create_task(one(body, h))
        handle = _Handle(asyncio.get_running_loop().create_task(loop()))
        self._handles.append(handle)
        return handle

    async def health(self) -> Health:
        return Health("up", "in-process memory transport")

    async def close(self) -> None:
        for h in self._handles:
            await h.stop(0)
