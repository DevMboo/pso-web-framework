"""Consumer lag and dead-letter depth, read from the broker itself (never estimated from the runtime's own counters).

The semantics of ``packages/dispatch/src/backlog.ts``. A transport that can answer implements :class:`BacklogProbe`
(``consumer_backlog`` / ``dead_letter_depth``). The sampler asks it in the background on its own asyncio task: it never runs on the
message path, every broker question has a deadline, a tick is skipped while a question of an earlier tick is still unanswered (so an
unreachable broker never piles up requests), and a value that could not be read is ``None`` with the reason, never a zero.

  lag      messages of the channel the consumer group has not received yet
           Redis: XINFO GROUPS ``lag`` (None when Redis cannot tell); RabbitMQ: the ready messages of the group's queue; Kafka: end
           offset minus committed offset, summed over the partitions (a partition with no commit counts from its first retained offset)
  pending  delivered to a consumer and not acknowledged yet: Redis only (XINFO GROUPS ``pending``); None elsewhere
  depth    messages held in ``<channel>.dlq``: Redis XLEN, RabbitMQ the ready messages of the dead-letter queue, Kafka end minus start
           offsets. PSO never consumes dead letters itself, so this is what waits for a person.

Configuration: ``PSO_DISPATCH_BACKLOG_INTERVAL`` (default ``15s``; ``0s`` = off; else 1s..1h) and ``PSO_DISPATCH_BACKLOG_TIMEOUT``
(default ``min(2s, interval)``; 100ms..30s and not longer than the interval).
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Protocol, runtime_checkable

DEFAULT_INTERVAL_MS = 15_000
DEFAULT_TIMEOUT_MS = 2_000


@runtime_checkable
class BacklogProbe(Protocol):
    async def consumer_backlog(self, channel: str, group: str) -> tuple[int | None, int | None]:
        """``(lag, pending)`` of the group on the channel."""
        ...

    async def dead_letter_depth(self, dead_letter_channel: str) -> int: ...


def has_backlog_probe(adapter: object) -> bool:
    return callable(getattr(adapter, "consumer_backlog", None)) and callable(getattr(adapter, "dead_letter_depth", None))


@dataclass(frozen=True)
class ConsumerBacklog:
    channel: str
    group: str
    lag: int | None
    pending: int | None
    error: str | None = None


@dataclass(frozen=True)
class DeadLetterDepth:
    channel: str
    dead_letter_channel: str
    depth: int | None
    error: str | None = None


@dataclass(frozen=True)
class BacklogSnapshot:
    provider: str
    sampled_at: str
    duration_ms: int
    interval_ms: int
    consumers: list[ConsumerBacklog] = field(default_factory=list)
    dead_letters: list[DeadLetterDepth] = field(default_factory=list)

    def as_dict(self) -> dict[str, Any]:
        return {"provider": self.provider, "sampledAt": self.sampled_at, "durationMs": self.duration_ms, "intervalMs": self.interval_ms,
                "consumers": [{"channel": c.channel, "group": c.group, "lag": c.lag, "pending": c.pending, **({"error": c.error} if c.error else {})} for c in self.consumers],
                "deadLetters": [{"channel": d.channel, "deadLetterChannel": d.dead_letter_channel, "depth": d.depth, **({"error": d.error} if d.error else {})}
                                for d in self.dead_letters]}


class _Timeout(Exception):
    code = "timeout"


def reason_of(ex: BaseException) -> str:
    """A short reason that is safe to show: the error code or the exception type, never its message (which can carry an address)."""
    code = getattr(ex, "code", None)
    return code if isinstance(code, str) and code else type(ex).__name__


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class BacklogSampler:
    """Samples at start and then every ``interval_ms`` on its own asyncio task (of the loop that runs the consumers)."""

    def __init__(self, probe: Any, provider: str, targets: list[tuple[str, str]], *, interval_ms: int = DEFAULT_INTERVAL_MS,
                 timeout_ms: int = DEFAULT_TIMEOUT_MS, dead_letter: bool = True) -> None:
        self._probe = probe
        self.provider = provider
        self.interval_ms = interval_ms
        self.timeout_ms = timeout_ms
        seen: set[tuple[str, str]] = set()
        self.targets = [t for t in targets if not (t in seen or seen.add(t))]  # type: ignore[func-returns-value]
        self.dead_letters = list(dict.fromkeys(c for c, _ in self.targets)) if dead_letter else []
        self._last: BacklogSnapshot | None = None
        #: broker questions sent and not answered yet (a timed-out question keeps running until the client gives up)
        self._outstanding: set[asyncio.Task[Any]] = set()
        self._running: asyncio.Task[BacklogSnapshot] | None = None
        self._task: asyncio.Task[None] | None = None
        self._stopped = False

    def start(self) -> None:
        """Needs a running event loop. A service that consumes nothing has an empty (complete) sample and no timer."""
        if self._task is not None or self._stopped:
            return
        if not self.targets:
            self._last = BacklogSnapshot(self.provider, _now_iso(), 0, self.interval_ms)
            return
        self._task = asyncio.get_running_loop().create_task(self._loop(), name="pso-dispatch-backlog")

    def stop(self) -> None:
        self._stopped = True
        for t in (self._task, self._running, *self._outstanding):
            if t is not None and not t.done():
                t.cancel()
        self._task = None

    def snapshot(self) -> BacklogSnapshot | None:
        """The last complete sample; None before the first one finished."""
        return self._last

    async def sample_now(self) -> BacklogSnapshot | None:
        """One sample now (also what the timer runs); None when skipped because the broker has not answered an earlier one."""
        if self._running is not None and not self._running.done():
            return await asyncio.shield(self._running)
        if self._stopped:
            return None
        if self._outstanding:
            # skipped: the broker has not answered questions of an earlier tick; they are given up now (the client stays bounded)
            for t in list(self._outstanding):
                t.cancel()
            return None
        self._running = asyncio.get_running_loop().create_task(self._sample())
        return await asyncio.shield(self._running)

    async def _loop(self) -> None:
        while not self._stopped:
            try:
                await self.sample_now()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - a sample never takes the timer down
                pass
            await asyncio.sleep(self.interval_ms / 1000)

    async def _ask(self, op: Callable[[], Awaitable[Any]]) -> Any:
        async def run() -> Any:
            return await op()
        t = asyncio.get_running_loop().create_task(run())
        self._outstanding.add(t)
        t.add_done_callback(self._answered)
        done, _ = await asyncio.wait({t}, timeout=self.timeout_ms / 1000)
        if not done:
            raise _Timeout()
        return t.result()

    def _answered(self, t: asyncio.Task[Any]) -> None:
        self._outstanding.discard(t)
        if not t.cancelled():
            t.exception()  # retrieved: a late failure of a timed-out question is not an "unretrieved exception"

    async def _consumer(self, channel: str, group: str) -> ConsumerBacklog:
        try:
            lag, pending = await self._ask(lambda: self._probe.consumer_backlog(channel, group))
            return ConsumerBacklog(channel, group, lag, pending)
        except asyncio.CancelledError:
            raise
        except Exception as ex:  # noqa: BLE001
            return ConsumerBacklog(channel, group, None, None, reason_of(ex))

    async def _dead_letter(self, channel: str) -> DeadLetterDepth:
        dlq = f"{channel}.dlq"
        try:
            return DeadLetterDepth(channel, dlq, int(await self._ask(lambda: self._probe.dead_letter_depth(dlq))))
        except asyncio.CancelledError:
            raise
        except Exception as ex:  # noqa: BLE001
            return DeadLetterDepth(channel, dlq, None, reason_of(ex))

    async def _sample(self) -> BacklogSnapshot:
        t0 = time.monotonic()
        consumers, dead = await asyncio.gather(asyncio.gather(*(self._consumer(c, g) for c, g in self.targets)),
                                               asyncio.gather(*(self._dead_letter(c) for c in self.dead_letters)))
        snap = BacklogSnapshot(self.provider, _now_iso(), round((time.monotonic() - t0) * 1000), self.interval_ms, list(consumers), list(dead))
        if not self._stopped:
            self._last = snap
        return snap


def _label(v: str) -> str:
    return v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def render_prometheus(snap: BacklogSnapshot | None) -> str:
    """The gauges of ``/metrics`` (the format ``pso dispatch:health`` parses). A value that could not be read has NO series line."""
    if snap is None:
        return ""
    lines: list[str] = []
    lag = [c for c in snap.consumers if c.lag is not None]
    pending = [c for c in snap.consumers if c.pending is not None]
    depth = [d for d in snap.dead_letters if d.depth is not None]
    if lag:
        lines.append("# TYPE pso_dispatch_consumer_lag gauge")
        lines += [f'pso_dispatch_consumer_lag{{channel="{_label(c.channel)}",group="{_label(c.group)}"}} {c.lag}' for c in lag]
    if pending:
        lines.append("# TYPE pso_dispatch_consumer_pending gauge")
        lines += [f'pso_dispatch_consumer_pending{{channel="{_label(c.channel)}",group="{_label(c.group)}"}} {c.pending}' for c in pending]
    if depth:
        lines.append("# TYPE pso_dispatch_dead_letter_depth gauge")
        lines += [f'pso_dispatch_dead_letter_depth{{channel="{_label(d.dead_letter_channel)}"}} {d.depth}' for d in depth]
    return "\n".join(lines) + "\n" if lines else ""


def _ms(v: str) -> int:
    from .retry import parse_duration_ms  # noqa: PLC0415 - the duration syntax of the other dispatch settings

    v = v.strip()
    return int(v) if v.isdigit() else parse_duration_ms(v)


def parse_backlog_settings(interval: str | None, timeout: str | None, problems: list[str]) -> tuple[int, int]:
    """``PSO_DISPATCH_BACKLOG_INTERVAL`` / ``_TIMEOUT`` (durations ``15s``, ``500ms`` or ints in ms) -> (interval_ms, timeout_ms)."""
    try:
        iv = _ms(interval) if interval and interval.strip() else DEFAULT_INTERVAL_MS
    except ValueError:
        problems.append("PSO_DISPATCH_BACKLOG_INTERVAL must be a duration (0s = off, else between 1s and 1h)")
        return DEFAULT_INTERVAL_MS, DEFAULT_TIMEOUT_MS
    default_timeout = min(DEFAULT_TIMEOUT_MS, iv) if iv > 0 else DEFAULT_TIMEOUT_MS
    try:
        tv = _ms(timeout) if timeout and timeout.strip() else default_timeout
    except ValueError:
        problems.append("PSO_DISPATCH_BACKLOG_TIMEOUT must be a duration between 100ms and 30s")
        return iv, default_timeout
    if iv != 0 and not 1000 <= iv <= 3_600_000:
        problems.append("PSO_DISPATCH_BACKLOG_INTERVAL must be 0s (off) or between 1s and 1h")
    elif iv != 0 and not 100 <= tv <= min(30_000, iv):
        problems.append("PSO_DISPATCH_BACKLOG_TIMEOUT must be between 100ms and 30s and not longer than PSO_DISPATCH_BACKLOG_INTERVAL")
    return iv, tv
