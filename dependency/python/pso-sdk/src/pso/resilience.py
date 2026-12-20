"""Outbound retries and the circuit breaker of the PSO service clients (``pso.http``), shared by the async and the sync client.

The semantics are the same in every PSO runtime (configuration ``PSO_UPSTREAM_<NAME>_RETRY_*`` / ``_CIRCUIT_*``, see
:class:`pso.settings.UpstreamResilience`):

* retried: GET, HEAD, OPTIONS, PUT, DELETE; POST / PATCH only with ``RETRY_NON_IDEMPOTENT=true`` AND an ``Idempotency-Key`` header;
  only transient failures (connection failure, timeout before an answer, 502 / 503 / 504); backoff with full jitter
  ``uniform(0, min(MAX_BACKOFF, BACKOFF * 2^(n-1)))``, replaced exactly by a parseable ``Retry-After`` of a 502 / 503 / 504; one deadline
  for the whole call: a retry whose wait would end after it is not started (the last failure is returned);
* circuit breaker (opt-in), one per upstream name and per process, thread-safe: every attempt is recorded (failure = connection failure,
  timeout, TLS failure or a status >= 500; success = any other answer); FAILURE_THRESHOLD consecutive failures open it; while open every
  call fails at once, without network I/O, with ``upstream_unavailable`` (``UpstreamError.circuit_open`` is ``True``); after OPEN_MS the
  next call half-opens it (HALF_OPEN_PROBES concurrent probes; that many successes close it, a probe failure re-opens it).

:func:`circuit_states` and :func:`retry_counts` expose the state of this process (also on ``ServiceClient.circuit_states()``).
"""

from __future__ import annotations

import logging
import math
import random
import threading
import time
from dataclasses import dataclass
from datetime import timezone
from email.utils import parsedate_to_datetime
from typing import Mapping

from .settings import UpstreamResilience

log = logging.getLogger("pso.http")

ALWAYS_RETRYABLE = frozenset({"GET", "HEAD", "OPTIONS", "PUT", "DELETE"})
KEYED_RETRYABLE = frozenset({"POST", "PATCH"})
TRANSIENT_STATUS = frozenset({502, 503, 504})

CLOSED, OPEN, HALF_OPEN = "closed", "open", "half_open"


def retry_eligible(method: str, headers: Mapping[str, str] | None, cfg: UpstreamResilience) -> bool:
    if method in ALWAYS_RETRYABLE:
        return True
    return method in KEYED_RETRYABLE and cfg.retry_non_idempotent and any(k.lower() == "idempotency-key" for k in (headers or {}))


def backoff_delay(attempts_made: int, cfg: UpstreamResilience) -> float:
    """Seconds to wait before the next attempt, ``attempts_made`` (1-based) attempts having been made: full jitter."""
    cap = min(cfg.retry_max_backoff_ms, cfg.retry_backoff_ms * 2 ** (attempts_made - 1))
    return random.uniform(0, cap) / 1000.0


def parse_retry_after(value: str | None, now: float | None = None) -> float | None:
    """``Retry-After`` as seconds (delta-seconds or an HTTP-date); ``None`` when absent or unparseable."""
    if not value:
        return None
    v = value.strip()
    if v.isdigit():
        return float(int(v))
    try:
        when = parsedate_to_datetime(v)
    except (TypeError, ValueError, IndexError):
        return None
    if when is None:
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, when.timestamp() - (time.time() if now is None else now))


@dataclass
class Outcome:
    """The result of one attempt: an answer (``response``) or an ``error``; ``failure`` = counted by the breaker; ``transient`` = retryable."""

    response: object | None = None
    error: Exception | None = None
    failure: bool = False
    transient: bool = False
    retry_after: str | None = None


def next_wait(attempts_made: int, attempts: int, outcome: Outcome, cfg: UpstreamResilience, deadline: float) -> float | None:
    """The wait before another attempt, or ``None`` when the call ends with ``outcome``."""
    if outcome.error is None or not outcome.transient or attempts_made >= attempts:
        return None
    wait = parse_retry_after(outcome.retry_after) if outcome.retry_after is not None else None
    if wait is None:
        wait = backoff_delay(attempts_made, cfg)
    if time.monotonic() + wait > deadline:
        return None
    return wait


class CircuitBreaker:
    """CLOSED -> OPEN -> HALF_OPEN -> CLOSED (or OPEN again); lazily transitions on calls, no timers. Thread-safe."""

    def __init__(self, service: str, cfg: UpstreamResilience) -> None:
        self.service = service
        self.cfg = cfg
        self._lock = threading.Lock()
        self._state = CLOSED
        self._failures = 0
        self._opens = 0
        self._opened_at = 0.0
        self._generation = 0  # changes on every transition: a late result of an older state is ignored
        self._in_flight = 0
        self._probe_successes = 0

    def _transition(self, state: str) -> None:
        self._state = state
        self._generation += 1
        if state == OPEN:
            self._opens += 1
            self._opened_at = time.monotonic()
            self._in_flight = 0
            self._probe_successes = 0
            log.warning("circuit of upstream %s opened", self.service, extra={"pso": {"upstream": self.service, "circuit": OPEN}})
        elif state == HALF_OPEN:
            self._in_flight = 0
            self._probe_successes = 0
            log.info("circuit of upstream %s half-open", self.service, extra={"pso": {"upstream": self.service, "circuit": HALF_OPEN}})
        else:
            self._failures = 0
            log.info("circuit of upstream %s closed", self.service, extra={"pso": {"upstream": self.service, "circuit": CLOSED}})

    def acquire(self) -> tuple[str, int] | None:
        """A permit for one attempt, or ``None`` when the call must fail fast (open, or every half-open probe slot is taken)."""
        with self._lock:
            if self._state == OPEN:
                if time.monotonic() - self._opened_at < self.cfg.circuit_open_ms / 1000.0:
                    return None
                self._transition(HALF_OPEN)
            if self._state == HALF_OPEN:
                if self._in_flight >= self.cfg.circuit_half_open_probes:
                    return None
                self._in_flight += 1
            return self._state, self._generation

    def retry_after_seconds(self) -> int:
        """Seconds until the circuit half-opens (rounded up, at least 1)."""
        with self._lock:
            left = self.cfg.circuit_open_ms / 1000.0 - (time.monotonic() - self._opened_at) if self._state == OPEN else 0.0
        return max(1, math.ceil(left))

    def record(self, permit: tuple[str, int], failure: bool) -> None:
        state, generation = permit
        with self._lock:
            if generation != self._generation:
                return
            if state == HALF_OPEN:
                self._in_flight = max(0, self._in_flight - 1)
                if failure:
                    self._transition(OPEN)
                else:
                    self._probe_successes += 1
                    if self._probe_successes >= self.cfg.circuit_half_open_probes:
                        self._transition(CLOSED)
            elif failure:
                self._failures += 1
                if self._failures >= self.cfg.circuit_failure_threshold:
                    self._transition(OPEN)
            else:
                self._failures = 0

    def release(self, permit: tuple[str, int]) -> None:
        """The attempt ended without a result to record (cancelled by the caller): frees a half-open probe slot."""
        state, generation = permit
        with self._lock:
            if state == HALF_OPEN and generation == self._generation:
                self._in_flight = max(0, self._in_flight - 1)

    def snapshot(self) -> dict[str, object]:
        with self._lock:
            state = self._state
            if state == OPEN and time.monotonic() - self._opened_at >= self.cfg.circuit_open_ms / 1000.0:
                state = HALF_OPEN  # what the next call will find
            return {"state": state, "consecutiveFailures": self._failures, "opens": self._opens}


_lock = threading.Lock()
_breakers: dict[str, CircuitBreaker] = {}
_retries: dict[str, int] = {}


def breaker_for(service: str, cfg: UpstreamResilience) -> CircuitBreaker | None:
    """The breaker of ``service`` in this process (``None`` when disabled); a changed configuration starts a new one."""
    if not cfg.circuit_breaker:
        return None
    with _lock:
        b = _breakers.get(service)
        if b is None or b.cfg != cfg:
            b = _breakers[service] = CircuitBreaker(service, cfg)
        return b


def count_retry(service: str, attempts_made: int, wait: float) -> None:
    with _lock:
        _retries[service] = _retries.get(service, 0) + 1
    log.debug("retrying upstream %s after attempt %d in %.3fs", service, attempts_made, wait,
              extra={"pso": {"upstream": service, "attempt": attempts_made, "waitSeconds": round(wait, 3)}})


def circuit_states() -> dict[str, dict[str, object]]:
    """``{service: {"state": "closed" | "open" | "half_open", "consecutiveFailures": n, "opens": n}}`` of the enabled breakers."""
    with _lock:
        breakers = list(_breakers.items())
    return {name: b.snapshot() for name, b in sorted(breakers)}


def retry_counts() -> dict[str, int]:
    """Retries started per upstream since the process started (the per-service retry metric)."""
    with _lock:
        return dict(sorted(_retries.items()))


def reset() -> None:
    """Forgets every breaker and counter (tests)."""
    with _lock:
        _breakers.clear()
        _retries.clear()


__all__ = ["CircuitBreaker", "Outcome", "backoff_delay", "breaker_for", "circuit_states", "count_retry", "next_wait", "parse_retry_after",
           "reset", "retry_counts", "retry_eligible"]
