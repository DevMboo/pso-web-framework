"""The REAL PSO Dispatch runtime (contract validation, schemas, envelope, retries, dead letters, idempotency) on the in-process test adapter,
with publication assertions. It is not a broker: Redis, RabbitMQ and Kafka behaviour belongs to integration tests."""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from pso.dispatch.memory import MemoryAdapter
from pso.dispatch.runtime import Dispatch
from pso.envelope import parse
from pso.events import EventRegistry
from pso.settings import DispatchSettings

from .assertions import PsoAssertionError
from .diff import diff_values


class TestDispatch:
    __test__ = False

    def __init__(self, source: str, events: str | Path | EventRegistry, *, max_attempts: int = 3) -> None:
        registry = events if isinstance(events, EventRegistry) else EventRegistry.from_directory(events)
        self.adapter = MemoryAdapter()
        settings = DispatchSettings(enabled=True, provider="memory", max_attempts=max_attempts, initial_delay_ms=1, max_delay_ms=5)

        async def no_sleep(_s: float) -> None:
            return None

        self.dispatch = Dispatch(source=source, settings=settings, adapter=self.adapter, registry=registry, sleep=no_sleep)

    @property
    def published(self) -> list[dict[str, Any]]:
        """Every event published (dead letters excluded), parsed with the real envelope parser."""
        out = []
        for channel, body, headers in self.adapter.published:
            if channel.endswith(".dlq"):
                continue
            env = parse(body)
            out.append({"channel": channel, "envelope": env, "headers": headers})
        return out

    @property
    def dead_lettered(self) -> list[dict[str, Any]]:
        return [{"channel": c, "reason": h.get("x-pso-reason")} for c, _b, h in self.adapter.published if c.endswith(".dlq")]

    def assert_published(self, type: str, payload: Mapping[str, Any] | None = None, times: int = 1) -> list[dict[str, Any]]:
        hits = [e for e in self.published if e["envelope"].type == type]
        if len(hits) != times:
            raise PsoAssertionError(f'expected {times} "{type}" event(s), {len(hits)} published', expected=times, actual=len(hits),
                                    differences=[{"path": f"events[type={type}].length", "kind": "changed", "expected": str(times), "actual": str(len(hits))}])
        if payload is not None:
            got = hits[-1]["envelope"].payload
            view = {k: got.get(k) for k in payload} if isinstance(got, Mapping) else got
            diffs = [{**d, "path": d["path"].replace("$", "$.payload", 1)} for d in diff_values(dict(payload), view)]
            if diffs:
                raise PsoAssertionError(f'the payload of "{type}" is not the expected one', expected=dict(payload), actual=got, differences=diffs)
        return hits

    def assert_nothing_published(self, type: str | None = None) -> None:
        hits = [e for e in self.published if type is None or e["envelope"].type == type]
        if hits:
            raise PsoAssertionError(f"expected no {type or ''} event, {len(hits)} published", expected=0, actual=[h["envelope"].type for h in hits])
