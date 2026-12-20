"""The transport contract every provider implements (same shape as the TypeScript and Java adapters)."""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from typing import Awaitable, Callable, Literal, Protocol

ClaimResult = Literal["claimed", "busy", "done"]


@dataclass
class Delivery:
    channel: str
    body: bytes
    headers: dict[str, str]
    ack: Callable[[], Awaitable[None]]
    nack: Callable[[], Awaitable[None]]
    delivery_count: int | None = None
    #: delayed redelivery (subscriptions with ``retry_tiers``): ``retry_later(headers, delay_ms)`` hands the message to the broker's delay
    #: topology with these headers and, only once the broker accepted it, acknowledges this delivery; it raises when scheduling failed
    retry_later: Callable[[dict[str, str], int], Awaitable[None]] | None = None


@dataclass(frozen=True)
class Subscription:
    channel: str
    group: str
    concurrency: int
    batch_size: int
    on_message: Callable[[Delivery], Awaitable[None]]
    #: the delays (ms) of the delayed-redelivery tiers to declare; empty = inline retries (nothing scheduled in the broker)
    retry_tiers: tuple[int, ...] = ()


@dataclass(frozen=True)
class PublishResult:
    id: str
    channel: str
    provider: str
    acknowledgement: str
    position: str | None = None


@dataclass(frozen=True)
class Health:
    status: Literal["up", "down"]
    detail: str


class SubscriptionHandle(Protocol):
    async def stop(self, timeout_ms: int) -> None: ...


class DispatchAdapter(Protocol):
    provider: str
    publish_ack: str
    #: an adapter that implements ``Delivery.retry_later`` sets ``delayed_retry = True`` (read with getattr: optional)

    async def connect(self) -> None: ...
    async def publish_raw(self, channel: str, body: bytes, *, key: str | None = None, headers: dict[str, str] | None = None,
                          timeout_ms: int | None = None, id: str | None = None, routing_key: str | None = None) -> PublishResult: ...
    async def subscribe(self, s: Subscription) -> SubscriptionHandle: ...
    async def health(self) -> Health: ...
    async def close(self) -> None: ...


class IdempotencyStore(Protocol):
    async def claim(self, key: str, owner: str, lease_ms: int) -> ClaimResult: ...
    async def renew(self, key: str, owner: str, lease_ms: int) -> bool: ...
    async def complete(self, key: str, owner: str, ttl_ms: int) -> bool: ...
    async def release(self, key: str, owner: str) -> None: ...


@dataclass
class MemoryIdempotencyStore:
    """One process only, forgotten on restart: tests and development. Production uses the Redis or database store."""

    max_entries: int = 100_000
    _v: dict[str, tuple[str, float]] = field(default_factory=dict)
    _lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    def _get(self, key: str) -> str | None:
        e = self._v.get(key)
        if e is None:
            return None
        if e[1] <= time.monotonic():
            del self._v[key]
            return None
        return e[0]

    async def claim(self, key: str, owner: str, lease_ms: int) -> ClaimResult:
        async with self._lock:
            v = self._get(key)
            if v == "1":
                return "done"
            if v is not None and v != f"p:{owner}":
                return "busy"
            if len(self._v) >= self.max_entries:
                self._v.pop(next(iter(self._v)))
            self._v[key] = (f"p:{owner}", time.monotonic() + lease_ms / 1000)
            return "claimed"

    async def renew(self, key: str, owner: str, lease_ms: int) -> bool:
        async with self._lock:
            if self._get(key) == f"p:{owner}":
                self._v[key] = (f"p:{owner}", time.monotonic() + lease_ms / 1000)
                return True
            return False

    async def complete(self, key: str, owner: str, ttl_ms: int) -> bool:
        async with self._lock:
            v = self._get(key)
            if v is not None and v != "1" and v != f"p:{owner}":
                return False
            self._v[key] = ("1", time.monotonic() + ttl_ms / 1000)
            return True

    async def release(self, key: str, owner: str) -> None:
        async with self._lock:
            if self._get(key) == f"p:{owner}":
                del self._v[key]
