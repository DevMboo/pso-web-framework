"""Retry policy of a consumer group: inline back-off (default) or broker-side delayed redelivery (``retry_mode="delayed"``).

The schedule, the tiers, the attempt header and the topology names are identical in every runtime (shared fixture
``support/fixtures/contracts/dispatch/delayed-retry.json``): a consumer group may move between runtimes.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Iterable, Mapping

from ..errors import DispatchError

MODES = ("inline", "delayed")
MIN_DELAY_MS = 100
MAX_DELAY_MS = 7 * 24 * 3600_000
MAX_TIERS = 10
ATTEMPT_HEADER = "x-pso-attempt"
DUE_HEADER = "x-pso-retry-due"
_DURATION = re.compile(r"(\d+)(ms|s|m|h)")
_UNIT = {"ms": 1, "s": 1000, "m": 60_000, "h": 3600_000}
_DECIMAL = re.compile(r"\d+")


def parse_duration_ms(v: str | int) -> int:
    """``<int>(ms|s|m|h)`` (or an int: milliseconds) -> milliseconds."""
    if isinstance(v, bool):
        raise ValueError(f"{v!r} is not a duration")
    if isinstance(v, int):
        return v
    m = _DURATION.fullmatch(str(v).strip())
    if not m:
        raise ValueError(f'"{v}" is not a duration (<int>ms|s|m|h)')
    return int(m.group(1)) * _UNIT[m.group(2)]


@dataclass(frozen=True)
class RetryPolicy:
    mode: str = "inline"
    enabled: bool = True
    max_attempts: int = 3
    initial_delay_ms: int = 1000
    max_delay_ms: int = 30_000
    multiplier: float = 2.0
    delays: tuple[int, ...] = ()

    @property
    def delayed(self) -> bool:
        return self.mode == "delayed"

    def delay_for(self, n: int) -> int:
        """The delay (ms) after the failure of attempt ``n`` (n >= 1)."""
        if self.delays:
            return self.delays[min(n - 1, len(self.delays) - 1)]
        return min(self.max_delay_ms, math.floor(self.initial_delay_ms * self.multiplier ** (n - 1) + 0.5))

    def tiers(self) -> tuple[int, ...]:
        if not self.enabled or self.max_attempts <= 1:
            return ()
        return tuple(sorted({self.delay_for(n) for n in range(1, self.max_attempts)}))


def policy(*, mode: str = "inline", enabled: bool = True, max_attempts: int = 3, initial_delay_ms: int = 1000, max_delay_ms: int = 30_000,
           multiplier: float = 2.0, delays: Iterable[str | int] = ()) -> RetryPolicy:
    """Builds and validates a policy; a bad one raises ``DispatchError("PSO_DISPATCH_RETRY")``."""
    problems: list[str] = []
    parsed: list[int] = []
    for d in delays:
        try:
            parsed.append(parse_duration_ms(d))
        except ValueError as ex:
            problems.append(str(ex))
    if mode not in MODES:
        problems.append(f'retry mode "{mode}" must be inline or delayed')
    for ms in parsed:
        if ms < MIN_DELAY_MS or ms > MAX_DELAY_MS:
            problems.append(f"retry delay {ms}ms must be between 100ms and 7 days")
    p = RetryPolicy(mode if mode in MODES else "inline", enabled, max_attempts, initial_delay_ms, max_delay_ms, multiplier, tuple(parsed))
    if not problems and mode == "delayed":
        tiers = p.tiers()
        if len(tiers) > MAX_TIERS:
            problems.append(f"the retry schedule has {len(tiers)} distinct delays (at most {MAX_TIERS})")
        for ms in tiers:
            if ms < MIN_DELAY_MS or ms > MAX_DELAY_MS:
                problems.append(f"retry delay {ms}ms must be between 100ms and 7 days")
                break
    if problems:
        raise DispatchError("PSO_DISPATCH_RETRY", "; ".join(problems))
    return p


def policy_of(settings: object) -> RetryPolicy:
    """The policy of ``DispatchSettings`` (``retry_mode``, ``retry_delays`` beside ``max_attempts`` and the back-off settings)."""
    return policy(mode=str(getattr(settings, "retry_mode", "inline") or "inline").lower(), enabled=getattr(settings, "max_attempts", 3) > 0,
                  max_attempts=max(1, getattr(settings, "max_attempts", 3)), initial_delay_ms=getattr(settings, "initial_delay_ms", 1000),
                  max_delay_ms=getattr(settings, "max_delay_ms", 30_000), multiplier=getattr(settings, "multiplier", 2.0),
                  delays=getattr(settings, "retry_delays", ()) or ())


def attempt_of(headers: Mapping[str, str], group: str, max_attempts: int) -> int:
    """The attempt a delivery runs: ``x-pso-attempt`` (>= 2) when it was scheduled for this group, else 1; never above max_attempts."""
    n = 1
    raw = headers.get(ATTEMPT_HEADER)
    if raw is not None and _DECIMAL.fullmatch(raw) and int(raw) >= 2 and headers.get("x-pso-group") == group:
        n = int(raw)
    return max(1, min(n, max_attempts))


def _rabbit_death(k: str) -> bool:
    return k == "x-death" or k.startswith("x-first-death-") or k.startswith("x-last-death-")


def retry_headers(original: Mapping[str, str], channel: str, group: str, next_attempt: int, now_ms: int, delay_ms: int) -> dict[str, str]:
    """The headers of a scheduled redelivery: the original ones (RabbitMQ's x-death bookkeeping dropped) plus the retry headers."""
    h = {k: v for k, v in original.items() if not _rabbit_death(k) and k not in (ATTEMPT_HEADER, DUE_HEADER, "x-pso-group", "x-pso-original-channel")}
    h[ATTEMPT_HEADER] = str(next_attempt)
    h[DUE_HEADER] = str(now_ms + delay_ms)
    h["x-pso-group"] = group
    h["x-pso-original-channel"] = channel
    return h


# ---------------------------------------------------------------- topology names (identical in every runtime)
def redis_delayed_key(channel: str, group: str) -> str:
    return f"{channel}:retry:{group}:delayed"


def redis_retry_stream(channel: str, group: str) -> str:
    return f"{channel}:retry:{group}"


def rabbitmq_retry_queue(prefix: str, channel: str, group: str, delay_ms: int) -> str:
    return f"{prefix}{channel}.{group}.retry.{delay_ms}"


def kafka_retry_topic(channel: str, group: str, delay_ms: int) -> str:
    return f"{channel}.{group}.retry-{delay_ms}ms"


def kafka_retry_group(group: str) -> str:
    return f"{group}.retry"
