"""Redis Streams transport and the shared idempotency store, wire-identical to the TypeScript and Java implementations.

Stream entry fields: ``envelope`` (the canonical bytes), ``key`` (optional) and ``h:<header>`` per transport header. Consumer groups,
XREADGROUP, XACK only after processing, and XAUTOCLAIM of entries left pending by a crashed consumer. Never Pub/Sub.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import secrets
import time
import uuid
from typing import Any

from redis import asyncio as aioredis
from redis.exceptions import ResponseError

from ..errors import DispatchError
from .adapter import ClaimResult, Delivery, Health, PublishResult, Subscription
from .retry import redis_delayed_key, redis_retry_stream

log = logging.getLogger("pso.dispatch")

ACK = "XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates"

# one atomic server step each; a completion record is "1", a lease "p:<owner>" with its own expiry (same scripts as the other runtimes)
CLAIM = """local v = redis.call('GET', KEYS[1])
if v == '1' then return 'done' end
if v and v ~= ARGV[1] then return 'busy' end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'claimed'"""
RENEW = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0"
COMPLETE = """local v = redis.call('GET', KEYS[1])
if v and v ~= '1' and v ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[2])
return 1"""
RELEASE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0"

# delayed redelivery (retry mode "delayed"), the same two scripts in every runtime: scheduling = ZADD into the group's delay set + XACK of
# the delivery, atomically; the mover (every consumer process, ~250 ms) moves due members into the group's retry stream exactly once
SCHEDULE = """redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
return redis.call('XACK', KEYS[2], ARGV[3], ARGV[4])"""
MOVE = """local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
local moved = 0
for _, m in ipairs(due) do
  if redis.call('ZREM', KEYS[1], m) == 1 then
    local a = cjson.decode(m)
    local args = {KEYS[2], 'MAXLEN', '~', ARGV[3], '*'}
    for i = 2, #a do args[#args + 1] = a[i] end
    redis.call('XADD', unpack(args))
    moved = moved + 1
  end
end
return moved"""


def _connect(url: str) -> aioredis.Redis:
    return aioredis.from_url(url, decode_responses=False, socket_connect_timeout=5, health_check_interval=15)


class _Handle:
    def __init__(self) -> None:
        self.running = True
        self.in_flight = 0
        self.task: asyncio.Task[None] | None = None
        self.mover: asyncio.Task[None] | None = None
        self.reader: aioredis.Redis | None = None

    async def stop(self, timeout_ms: int) -> None:
        self.running = False
        end = asyncio.get_running_loop().time() + timeout_ms / 1000
        while self.in_flight > 0 and asyncio.get_running_loop().time() < end:
            await asyncio.sleep(0.01)
        if self.mover:
            self.mover.cancel()
        if self.task:
            self.task.cancel()
            try:
                await self.task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        if self.reader is not None:
            await self.reader.aclose()


class RedisStreamsAdapter:
    provider = "redis"
    publish_ack = ACK
    delayed_retry = True

    def __init__(self, url: str, *, max_length: int = 100_000, min_idle_ms: int = 60_000, block_ms: int = 2000, stream_creation: str = "auto") -> None:
        self._url = url
        self._max_length = max_length
        self._min_idle_ms = min_idle_ms
        self._block_ms = block_ms
        self._creation = stream_creation
        self._r: aioredis.Redis | None = None
        self._handles: list[_Handle] = []
        self._consumer = f"c-{os.getpid()}-{secrets.token_hex(4)}"

    async def connect(self) -> None:
        try:
            self._r = _connect(self._url)
            await self._r.ping()
        except Exception as ex:  # noqa: BLE001
            raise DispatchError("PSO_DISPATCH_CONNECT", f"cannot connect to Redis ({type(ex).__name__})") from ex

    async def publish_raw(self, channel: str, body: bytes, *, key: str | None = None, headers: dict[str, str] | None = None, timeout_ms: int | None = None,
                          id: str | None = None, routing_key: str | None = None) -> PublishResult:
        if self._r is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected")
        fields: dict[str, bytes | str] = {"envelope": body}
        if key:
            fields["key"] = key
        for k, v in (headers or {}).items():
            fields[f"h:{k}"] = v
        op = self._r.xadd(channel, fields, maxlen=self._max_length, approximate=True)  # type: ignore[arg-type]
        try:
            pos = await (asyncio.wait_for(op, timeout_ms / 1000) if timeout_ms else op)
        except asyncio.TimeoutError:
            raise DispatchError("PSO_DISPATCH_TIMEOUT", f"publish to {channel} timed out") from None
        position = pos.decode() if isinstance(pos, bytes) else str(pos)
        return PublishResult(id or position, channel, "redis", ACK, position)

    async def subscribe(self, s: Subscription) -> _Handle:
        if self._r is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected")
        try:
            await self._r.xgroup_create(s.channel, s.group, id="0", mkstream=self._creation == "auto")
        except ResponseError as ex:
            m = str(ex)
            if "BUSYGROUP" not in m:
                if "requires the key to exist" in m:
                    raise DispatchError("PSO_DISPATCH_TOPOLOGY_MISSING", f'stream "{s.channel}" does not exist and stream creation is "require"') from ex
                raise DispatchError("PSO_DISPATCH_SUBSCRIBE", "cannot create consumer group") from ex
        delayed_key, retry_stream = redis_delayed_key(s.channel, s.group), redis_retry_stream(s.channel, s.group)
        streams = [s.channel]
        if s.retry_tiers:  # delayed redelivery: the group also reads its retry stream (always created: it is ours)
            try:
                await self._r.xgroup_create(retry_stream, s.group, id="0", mkstream=True)
            except ResponseError as ex:
                if "BUSYGROUP" not in str(ex):
                    raise DispatchError("PSO_DISPATCH_SUBSCRIBE", "cannot create the consumer group of the retry stream") from ex
            streams.append(retry_stream)
        h = _Handle()
        h.reader = _connect(self._url)  # a dedicated connection: a blocking XREADGROUP would stall everything else
        self._handles.append(h)

        def delivery(entry_id: bytes, f: dict[bytes, bytes], stream: str = s.channel) -> Delivery:
            fields = {k.decode(): v for k, v in f.items()}
            headers = {k[2:]: v.decode("utf-8", "replace") for k, v in fields.items() if k.startswith("h:")}

            async def ack() -> None:
                await self._r.xack(stream, s.group, entry_id)  # type: ignore[union-attr]
                h.in_flight -= 1

            async def nack() -> None:
                h.in_flight -= 1  # stays pending: reclaimed after min-idle

            async def retry_later(new_headers: dict[str, str], delay_ms: int) -> None:
                member: list[str] = [str(uuid.uuid4()), "envelope", fields.get("envelope", b"").decode("utf-8")]
                if "key" in fields:
                    member += ["key", fields["key"].decode("utf-8")]
                for k, v in new_headers.items():
                    member += [f"h:{k}", v]
                due = int(time.time() * 1000) + delay_ms
                await self._r.eval(SCHEDULE, 2, delayed_key, stream, str(due), json.dumps(member, ensure_ascii=False, separators=(",", ":")),  # type: ignore[union-attr]
                                   s.group, entry_id)
                h.in_flight -= 1

            return Delivery(s.channel, fields.get("envelope", b""), headers, ack, nack, retry_later=retry_later if s.retry_tiers else None)

        def run(entry_id: bytes, f: dict[bytes, bytes], stream: str = s.channel) -> None:
            h.in_flight += 1
            d = delivery(entry_id, f, stream)

            async def go() -> None:
                try:
                    await s.on_message(d)
                except Exception:  # noqa: BLE001 - never lose the loop to a handler crash
                    await d.nack()
            asyncio.get_running_loop().create_task(go())

        reported = False

        async def recreate() -> bool:
            # Redis lost the group (it restarted without its data, failed over to an empty replica, or the stream was deleted): every read
            # fails from then on. Created again from the start of the stream, so what was published meanwhile is still delivered.
            nonlocal reported
            created = False
            try:
                for stream in streams:
                    try:
                        await h.reader.xgroup_create(stream, s.group, id="0", mkstream=stream != s.channel or self._creation == "auto")  # type: ignore[union-attr]
                        created = True
                    except ResponseError as ex:
                        if "BUSYGROUP" not in str(ex):  # another consumer of the group was faster
                            raise
            except Exception as ex:  # noqa: BLE001
                if not reported:
                    reported = True
                    log.error("the consumer group does not exist in Redis any more and cannot be created again yet; nothing is consumed until it is",
                              extra={"channel": s.channel, "group": s.group, "error": type(ex).__name__})
                return False
            reported = False
            if created:
                log.warning("the consumer group did not exist in Redis any more and was created again: Redis lost its data or the stream was deleted, "
                            "and events that were not consumed before that are lost", extra={"channel": s.channel, "group": s.group})
            return True

        async def loop() -> None:
            last_claim = 0.0
            while h.running:
                try:
                    free = s.concurrency - h.in_flight
                    if free <= 0:
                        await asyncio.sleep(0.01)
                        continue
                    count = min(free, s.batch_size)
                    now = asyncio.get_running_loop().time() * 1000
                    if now - last_claim > max(500, self._min_idle_ms / 2):
                        last_claim = now
                        for stream in streams:
                            claimed: Any = await h.reader.xautoclaim(stream, s.group, self._consumer, self._min_idle_ms, "0-0", count=count)  # type: ignore[union-attr]
                            for entry_id, f in (claimed[1] if claimed else []):
                                if f:
                                    run(entry_id, f, stream)
                        if s.concurrency - h.in_flight <= 0:
                            continue
                    res = await h.reader.xreadgroup(s.group, self._consumer, {x: ">" for x in streams}, count=count, block=self._block_ms)  # type: ignore[union-attr]
                    for stream_name, entries in res or []:
                        name = stream_name.decode() if isinstance(stream_name, bytes) else str(stream_name)
                        for entry_id, f in entries:
                            run(entry_id, f, name)
                except asyncio.CancelledError:
                    raise
                except Exception as ex:  # noqa: BLE001 - transient connection problems: entries stay pending
                    if not h.running:
                        break
                    if isinstance(ex, ResponseError) and "NOGROUP" in str(ex) and await recreate():
                        continue
                    await asyncio.sleep(0.5)
        h.task = asyncio.get_running_loop().create_task(loop())

        async def mover() -> None:
            # moves due retries into the retry stream; on the shared (non-blocking) connection, safe with several movers in parallel
            while h.running:
                try:
                    while await self._r.eval(MOVE, 2, delayed_key, retry_stream, str(int(time.time() * 1000)), "100", str(self._max_length)) >= 100:  # type: ignore[union-attr]
                        pass
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001 - transient: the members stay in the delay set until the next pass
                    pass
                await asyncio.sleep(0.25)
        if s.retry_tiers:
            h.mover = asyncio.get_running_loop().create_task(mover())
        return h

    async def group_info(self, channel: str, group: str) -> dict[str, int | None] | None:
        try:
            for g in await self._r.xinfo_groups(channel):  # type: ignore[union-attr]
                name = g.get("name") or g.get(b"name")
                if (name.decode() if isinstance(name, bytes) else name) == group:
                    lag = g.get("lag")
                    return {"pending": int(g.get("pending", 0)), "lag": int(lag) if lag is not None else None}
        except Exception:  # noqa: BLE001
            return None
        return None

    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        """BacklogProbe (backlog.py): ``(lag, pending)`` from XINFO GROUPS; lag is None when Redis cannot tell (nil)."""
        if self._r is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected")
        for g in await self._r.xinfo_groups(channel):
            name = g.get("name") or g.get(b"name")
            if (name.decode() if isinstance(name, bytes) else name) == group:
                lag = g.get("lag", g.get(b"lag"))
                pending = g.get("pending", g.get(b"pending"))
                return (int(lag) if lag is not None else None), (int(pending) if pending is not None else None)
        raise DispatchError("PSO_DISPATCH_GROUP_MISSING", "the consumer group does not exist on the stream")

    async def dead_letter_depth(self, dead_letter_channel: str) -> int:
        """BacklogProbe: entries held in the dead-letter stream (0 when nothing was ever dead-lettered: the stream does not exist)."""
        if self._r is None:
            raise DispatchError("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected")
        return int(await self._r.xlen(dead_letter_channel))

    async def health(self) -> Health:
        try:
            if self._r is None:
                return Health("down", "not connected")
            await self._r.ping()
            return Health("up", "PING answered")
        except Exception as ex:  # noqa: BLE001
            return Health("down", f"PING failed ({type(ex).__name__})")

    async def close(self) -> None:
        for h in self._handles:
            h.running = False
        for h in self._handles:
            await h.stop(0)
        if self._r is not None:
            try:
                await asyncio.wait_for(self._r.aclose(), 1)
            except Exception:  # noqa: BLE001
                pass
            self._r = None


class RedisIdempotencyStore:
    """Durable, shared, atomic claims (one Lua step); keys ``pso:idem:<group>:<event id>`` like every other runtime."""

    def __init__(self, url: str, prefix: str = "pso:idem:", timeout_ms: int = 5000) -> None:
        self._url = url
        self._prefix = prefix
        self._timeout = timeout_ms / 1000
        self._r: aioredis.Redis | None = None

    async def _run(self, script: str, key: str, a: str, b: int | None = None) -> Any:
        if self._r is None:
            self._r = _connect(self._url)
        args = [a] if b is None else [a, str(max(1, round(b)))]
        try:
            r = await asyncio.wait_for(self._r.eval(script, 1, self._prefix + key, *args), self._timeout)
        except asyncio.TimeoutError:
            raise DispatchError("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", "the idempotency store did not answer in time") from None
        return r.decode() if isinstance(r, bytes) else r

    async def claim(self, key: str, owner: str, lease_ms: int) -> ClaimResult:
        return await self._run(CLAIM, key, f"p:{owner}", lease_ms)  # type: ignore[no-any-return]

    async def renew(self, key: str, owner: str, lease_ms: int) -> bool:
        return int(await self._run(RENEW, key, f"p:{owner}", lease_ms)) == 1

    async def complete(self, key: str, owner: str, ttl_ms: int) -> bool:
        return int(await self._run(COMPLETE, key, f"p:{owner}", ttl_ms)) == 1

    async def release(self, key: str, owner: str) -> None:
        await self._run(RELEASE, key, f"p:{owner}")

    async def close(self) -> None:
        if self._r is not None:
            await self._r.aclose()
            self._r = None
