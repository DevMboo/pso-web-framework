"""The provider-independent Dispatch runtime: the semantics of ``packages/dispatch/src/engine.ts`` for Python services.

* ``publish`` validates the payload against the declared contract, builds the canonical envelope (correlation id and trace context of
  the current request), signs it when the service has a signing key, and returns what the transport acknowledged;
* consumption: envelope and version check, payload validation, publisher verification (trust mode / ``require_verified``), an
  atomic claim on ``<group>:<event id>`` (a lease renewed while the handler runs), retries with exponential back-off, and finally
  ``<channel>.dlq`` with the headers ``x-pso-reason``, ``x-pso-attempts``, ``x-pso-group``, ``x-pso-original-channel`` and
  ``x-pso-dead-letter-id``. A message is acknowledged only after it was handled or dead-lettered: delivery is at least once.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Literal

from ..envelope import Envelope, create, parse, serialize
from ..errors import DispatchError
from ..events import EventRegistry
from ..observability import current_correlation_id, current_traceparent
from ..tracing import consumer_span, producer_span
from ..schema import validate
from ..settings import DispatchSettings
from ..trust import NO_TRUST, SIGNATURE_HEADER, DispatchTrust, producer_allowed, sign_message, verify_message
from .adapter import Delivery, DispatchAdapter, IdempotencyStore, MemoryIdempotencyStore, PublishResult, Subscription, SubscriptionHandle
from .backlog import BacklogSampler, BacklogSnapshot, has_backlog_probe
from .retry import RetryPolicy, attempt_of, policy_of, retry_headers

log = logging.getLogger("pso.dispatch")


@dataclass(frozen=True)
class ConsumeContext:
    envelope: Envelope
    attempt: int
    group: str
    #: the publishing service, ONLY when its signature verified; never use ``envelope.source`` for authorization decisions
    verified_source: str | None = None


Handler = Callable[[Any, ConsumeContext], Any]


@dataclass
class _Reg:
    type: str
    group: str
    concurrency: int
    invoke: Callable[[Any, ConsumeContext], Awaitable[Any]]
    name: str
    require_verified: bool = False


@dataclass
class Metrics:
    published: int = 0
    publish_failed: int = 0
    consumed: int = 0
    failed: int = 0
    retried: int = 0
    dead_lettered: int = 0
    dropped: int = 0
    duplicates: int = 0
    poison: int = 0
    untrusted: int = 0
    unverified: int = 0
    contended: int = 0
    lease_lost: int = 0
    by_type: dict[str, dict[str, int]] = field(default_factory=dict)


@dataclass(frozen=True)
class Prepared:
    envelope: Envelope
    channel: str
    key: str | None
    body: bytes


class _Claim:
    def __init__(self, owner: str) -> None:
        self.owner = owner
        self.lost = False
        self.task: asyncio.Task[None] | None = None

    def stop(self) -> None:
        if self.task is not None:
            self.task.cancel()
            self.task = None


class Dispatch:
    """The application API: inject it (FastAPI dependency, Django ``pso_django.dispatch``) and call :meth:`publish`."""

    def __init__(self, *, source: str, settings: DispatchSettings, adapter: DispatchAdapter, registry: EventRegistry,
                 idempotency: IdempotencyStore | None = None, sleep: Callable[[float], Awaitable[None]] | None = None) -> None:
        self.source = source
        self.settings = settings
        self.adapter = adapter
        self.registry = registry
        self.trust: DispatchTrust = settings.trust or NO_TRUST
        self.idem: IdempotencyStore = idempotency or MemoryIdempotencyStore()
        self._sleep = sleep or asyncio.sleep
        self._handlers: list[_Reg] = []
        self._handles: list[SubscriptionHandle] = []
        self._state: Literal["new", "started", "stopped"] = "new"
        self.metrics = Metrics()
        self._policy: RetryPolicy | None = None
        self._backlog: BacklogSampler | None = None

    @property
    def retry_policy(self) -> RetryPolicy:
        """``retry_mode`` / ``retry_delays`` beside the back-off settings; an invalid one raises PSO_DISPATCH_RETRY."""
        if self._policy is None:
            self._policy = policy_of(self.settings)
        return self._policy

    # ------------------------------------------------------------------ registration
    def handler(self, event: str, *, group: str | None = None, concurrency: int | None = None, require_verified: bool = False) -> Callable[[Handler], Handler]:
        """Decorator: ``@dispatch.handler("orders.placed")`` on a function ``(payload, ctx)`` (sync or async)."""
        def deco(fn: Handler) -> Handler:
            self.register(event, fn, group=group, concurrency=concurrency, require_verified=require_verified)
            return fn
        return deco

    def register(self, event: str, fn: Handler, *, group: str | None = None, concurrency: int | None = None, require_verified: bool = False) -> None:
        if self._state != "new":
            raise DispatchError("PSO_DISPATCH_STATE", "consumers must be registered before start()")
        if self.registry.get(event) is None:
            raise DispatchError("PSO_DISPATCH_CONSUMER", f'"{event}" is not a declared event (dispatch/*.events.json)')

        async def invoke(p: Any, c: ConsumeContext) -> Any:
            r = fn(p, c)
            if inspect.isawaitable(r):
                return await r
            return r
        name = getattr(fn, "__qualname__", "handler")
        self._handlers.append(_Reg(event, group or self.source, concurrency or self.settings.concurrency, invoke, name, require_verified))

    @property
    def consumers(self) -> list[tuple[str, str, str]]:
        return [(h.type, h.group, h.name) for h in self._handlers]

    # ------------------------------------------------------------------ lifecycle
    async def start(self, *, consume: bool = True) -> None:
        if self._state != "new":
            return
        privileged = [h for h in self._handlers if h.require_verified]
        if consume and privileged and not self.trust.keys:
            raise DispatchError("PSO_DISPATCH_TRUST_KEYS", f"{', '.join(h.name for h in privileged)} require a verified publisher but no verification key is configured: set PSO_DISPATCH_TRUST_KEY_<SERVICE>")
        retry = self.retry_policy
        if consume and self._handlers and retry.delayed and not getattr(self.adapter, "delayed_retry", False):
            raise DispatchError("PSO_DISPATCH_RETRY_MODE", f'the {self.adapter.provider} transport cannot schedule delayed retries: use retry mode "inline"')
        tiers = retry.tiers() if retry.delayed else ()
        await self.adapter.connect()
        if consume:
            groups: dict[tuple[str, str], list[_Reg]] = {}
            for h in self._handlers:
                ch = self.registry.get(h.type).channel  # type: ignore[union-attr]
                groups.setdefault((ch, h.group), []).append(h)
            for (channel, group), hs in groups.items():
                async def on_message(d: Delivery, _g: str = group, _hs: list[_Reg] = hs) -> None:
                    await self._process(d, _g, _hs)
                self._handles.append(await self.adapter.subscribe(Subscription(channel, group, max(h.concurrency for h in hs), self.settings.batch_size, on_message, tiers)))
        self._state = "started"
        if consume:
            self.start_backlog()

    async def stop(self) -> None:
        if self._state == "stopped":
            return
        self._state = "stopped"
        if self._backlog is not None:
            self._backlog.stop()
        try:
            await asyncio.gather(*(h.stop(self.settings.shutdown_timeout_ms) for h in self._handles), return_exceptions=True)
        finally:
            await self.adapter.close()

    async def health(self) -> dict[str, str]:
        h = await self.adapter.health()
        return {"status": h.status, "detail": h.detail, "provider": self.adapter.provider}

    # ------------------------------------------------------------------ publishing
    def prepare(self, type: str, payload: Any, *, correlation_id: str | None = None, causation_id: str | None = None, key: str | None = None,
                id: str | None = None, trace: dict[str, str] | None = None) -> Prepared:
        """Validates and builds the canonical message without sending it (the transactional outbox stores exactly these bytes)."""
        decl = self.registry.get(type)
        if decl is None:
            raise DispatchError("PSO_DISPATCH_UNKNOWN_EVENT", f'event "{type}" is not declared in dispatch/*.events.json: declare it before publishing')
        if not decl.publish:
            raise DispatchError("PSO_DISPATCH_NOT_PUBLISHER", f'event "{type}" is declared as consume-only in this service')
        if decl.schema:
            bad = validate(decl.schema, payload)
            if bad:
                raise DispatchError("PSO_DISPATCH_SCHEMA", f'payload of "{type}" violates its schema: {"; ".join(bad[:5])}')
        tp = trace or ({"traceparent": t} if (t := current_traceparent()) else None)
        env = create(type, decl.version, self.source, payload, correlation_id=correlation_id or current_correlation_id(), causation_id=causation_id, trace=tp, id=id)
        body = serialize(env)
        if len(body) > self.settings.max_message_bytes:
            raise DispatchError("PSO_DISPATCH_ENVELOPE_TOO_LARGE", f'event "{type}" exceeds {self.settings.max_message_bytes} bytes')
        return Prepared(env, decl.channel, key or decl.key_of(payload), body)

    def channel_message(self, channel: str, type: str, payload: Any, *, id: str | None = None) -> dict[str, Any]:
        """The validated PSO Channels message with this service as source (what ``outbox.publish_channel`` stores)."""
        from ..channels import channel_message
        return channel_message(self.source, channel, type, payload, id=id)

    async def publish_channel(self, channel: str, type: str, payload: Any, *, id: str | None = None) -> str:
        """Best effort: a PSO Channels event sent now through Dispatch (lost if the broker is down). Returns the channel event id."""
        from ..channels import CHANNELS_EVENT, ChannelPublishError
        m = self.channel_message(channel, type, payload, id=id)
        try:
            await self.publish(CHANNELS_EVENT, m, key=channel)
        except DispatchError as e:
            raise ChannelPublishError("PSO_CHANNEL_TRANSPORT", f'Dispatch refused the channel event ({e.code}): is "{CHANNELS_EVENT}" declared (dispatch/channels.events.json, `pso channels:enable`) and the provider enabled?') from e
        return m["id"]

    def signature_headers(self, channel: str, body: bytes) -> dict[str, str]:
        return {SIGNATURE_HEADER: sign_message(self.trust.signing_key, channel, body)} if self.trust.signing_key else {}

    async def publish(self, type: str, payload: Any, *, correlation_id: str | None = None, causation_id: str | None = None, key: str | None = None,
                      id: str | None = None, timeout_ms: int | None = None) -> PublishResult:
        decl = self.registry.get(type)
        with producer_span(type, decl.channel if decl else "unknown"):  # the envelope's trace is this span: consumers continue it
            return await self._publish(type, payload, correlation_id=correlation_id, causation_id=causation_id, key=key, id=id, timeout_ms=timeout_ms)

    async def _publish(self, type: str, payload: Any, *, correlation_id: str | None, causation_id: str | None, key: str | None, id: str | None,
                       timeout_ms: int | None) -> PublishResult:
        p = self.prepare(type, payload, correlation_id=correlation_id, causation_id=causation_id, key=key, id=id)
        t = self.metrics.by_type.setdefault(type, {"published": 0, "consumed": 0, "failed": 0})
        try:
            r = await self.adapter.publish_raw(p.channel, p.body, key=p.key, headers=self.signature_headers(p.channel, p.body), timeout_ms=timeout_ms, id=p.envelope.id, routing_key=type)
        except DispatchError:
            self.metrics.publish_failed += 1
            raise
        except Exception as ex:  # noqa: BLE001 - the transport's own errors become one stable code
            self.metrics.publish_failed += 1
            raise DispatchError("PSO_DISPATCH_PUBLISH_FAILED", f'publishing "{type}" failed ({type_name(ex)})') from ex
        self.metrics.published += 1
        t["published"] += 1
        return r

    # ------------------------------------------------------------------ consumption
    async def _process(self, d: Delivery, group: str, handlers: list[_Reg]) -> None:
        try:
            env = parse(d.body, self.settings.max_message_bytes)
        except DispatchError as ex:
            self.metrics.poison += 1
            await self._dead_letter(d, group, 0, ex.code)
            return
        mine = [h for h in handlers if h.type == env.type]
        if not mine:
            await d.ack()
            return
        decl = self.registry.get(env.type)
        assert decl is not None
        t = self.metrics.by_type.setdefault(env.type, {"published": 0, "consumed": 0, "failed": 0})
        if env.version != decl.version and env.version not in decl.accepts:
            self.metrics.poison += 1
            await self._dead_letter(d, group, 0, "PSO_DISPATCH_UNSUPPORTED_VERSION")
            return
        if env.version == decl.version and decl.schema and validate(decl.schema, env.payload):
            self.metrics.poison += 1
            await self._dead_letter(d, group, 0, "PSO_DISPATCH_SCHEMA")
            return
        verified: str | None = None
        privileged = any(h.require_verified for h in mine)
        if self.trust.mode != "off" or privileged:
            # ownership before authenticity: a message whose envelope names a service that does not publish this event type is refused
            # even when that service's signature is valid (a trusted service, or a leaked key of this one, must not speak for another)
            if not producer_allowed(self.source, decl, env.source):
                self.metrics.untrusted += 1
                self.metrics.poison += 1
                log.warning("message refused: the claimed publisher does not publish this event", extra={"pso": {"event": env.type, "id": env.id, "claimedSource": env.source, "publisher": decl.from_}})
                await self._dead_letter(d, group, 0, "PSO_DISPATCH_UNTRUSTED:not-producer")
                return
            verdict = verify_message(self.trust, d.channel, d.body, d.headers.get(SIGNATURE_HEADER), env.source)
            if verdict == "verified":
                verified = env.source
            elif self.trust.mode == "required" or verdict == "invalid" or privileged:
                self.metrics.untrusted += 1
                self.metrics.poison += 1
                log.warning("message refused: the publisher is not authenticated", extra={"pso": {"event": env.type, "id": env.id, "claimedSource": env.source, "reason": verdict}})
                await self._dead_letter(d, group, 0, f"PSO_DISPATCH_UNTRUSTED:{verdict}")
                return
            else:
                self.metrics.unverified += 1
        key = f"{group}:{env.id}"
        try:
            claim = await self._acquire(key)
        except Exception as ex:  # noqa: BLE001 - a store failure is never "not seen"
            log.error("idempotency store unavailable; the message is not handled and stays with the broker", extra={"pso": {"event": env.type, "id": env.id, "error": type_name(ex)}})
            await asyncio.sleep(0.25)
            await d.nack()
            return
        if claim == "done":
            self.metrics.duplicates += 1
            await d.ack()
            return
        if claim == "busy":
            self.metrics.contended += 1
            await d.nack()
            return
        max_attempts = self.settings.max_attempts if self.settings.max_attempts > 0 else 1
        retry = self.retry_policy
        first = attempt_of(d.headers, group, max_attempts)  # a scheduled redelivery carries its attempt number
        if retry.delayed:
            try:
                await self._process_once(d, group, mine, env, t, claim, key, verified, first, max_attempts, retry)
            finally:
                claim.stop()
            return
        attempt, delay, last = first - 1, self.settings.initial_delay_ms, "error"
        try:
            while attempt < max_attempts and self._state != "stopped":
                attempt += 1
                try:
                    with consumer_span(env.type, d.channel, group, env.id, env.trace):  # child of the producer's span
                        for h in mine:
                            await h.invoke(env.payload, ConsumeContext(env, attempt, group, verified))
                except Exception as ex:  # noqa: BLE001 - every handler failure is retried, then dead-lettered
                    last = type_name(ex)
                    self.metrics.failed += 1
                    t["failed"] += 1
                    log.warning("consumer failed", extra={"pso": {"event": env.type, "id": env.id, "attempt": attempt, "error": last}})
                    if attempt < max_attempts:
                        self.metrics.retried += 1
                        await self._sleep(delay / 1000)
                        delay = min(self.settings.max_delay_ms, round(delay * self.settings.multiplier))
                    continue
                self.metrics.consumed += 1
                t["consumed"] += 1
                await self._finish(claim, key, env)
                await d.ack()
                return
            await self._give_back(claim, key)
            if self._state == "stopped" and attempt < max_attempts:
                await d.nack()
                return
            await self._dead_letter(d, group, attempt, f"handler-failed:{last}")
        finally:
            claim.stop()

    async def _process_once(self, d: Delivery, group: str, mine: list[_Reg], env: Envelope, t: dict[str, int], claim: _Claim, key: str,
                            verified: str | None, attempt: int, max_attempts: int, retry: RetryPolicy) -> None:
        """retry_mode "delayed": the handler runs once; a failure is handed to the broker's delay topology (or dead-lettered after the last attempt)."""
        try:
            with consumer_span(env.type, d.channel, group, env.id, env.trace):
                for h in mine:
                    await h.invoke(env.payload, ConsumeContext(env, attempt, group, verified))
        except Exception as ex:  # noqa: BLE001 - every handler failure is retried, then dead-lettered
            last = type_name(ex)
            self.metrics.failed += 1
            t["failed"] += 1
            log.warning("consumer failed", extra={"pso": {"event": env.type, "id": env.id, "attempt": attempt, "error": last}})
            await self._give_back(claim, key)
            if attempt < max_attempts and retry.enabled:
                if self._state == "stopped":
                    await d.nack()
                    return
                self.metrics.retried += 1
                delay = retry.delay_for(attempt)
                headers = retry_headers(d.headers, d.channel, group, attempt + 1, int(time.time() * 1000), delay)
                try:
                    if d.retry_later is None:
                        raise DispatchError("PSO_DISPATCH_RETRY_MODE", "the delivery cannot be scheduled for a delayed retry")
                    await d.retry_later(headers, delay)
                except Exception as ex2:  # noqa: BLE001 - never lose the message: the transport redelivers it (same attempt)
                    log.error("scheduling the delayed retry failed; the message stays unacknowledged", extra={"pso": {"event": env.type, "id": env.id, "attempt": attempt, "error": type_name(ex2)}})
                    await d.nack()
                return
            await self._dead_letter(d, group, attempt, f"handler-failed:{last}")
            return
        self.metrics.consumed += 1
        t["consumed"] += 1
        await self._finish(claim, key, env)
        await d.ack()

    async def _acquire(self, key: str) -> _Claim | Literal["done", "busy"]:
        owner = str(uuid.uuid4())
        lease = self.settings.idempotency_lease_ms
        deadline = time.monotonic() + (lease + 1000) / 1000
        while True:
            r = await self.idem.claim(key, owner, lease)
            if r == "done":
                return "done"
            if r == "claimed":
                break
            if self._state == "stopped" or time.monotonic() >= deadline:
                return "busy"
            await asyncio.sleep(min(0.2, max(0.01, lease / 10_000)))
        c = _Claim(owner)

        async def renew() -> None:
            while True:
                await asyncio.sleep(max(0.005, lease / 3000))
                try:
                    if not await self.idem.renew(key, owner, lease) and not c.lost:
                        c.lost = True
                        log.warning("the claim on an event id expired while its handler was still running", extra={"pso": {"key": key}})
                except asyncio.CancelledError:
                    raise
                except Exception:  # noqa: BLE001 - a missed renewal is retried at the next tick
                    pass
        c.task = asyncio.get_running_loop().create_task(renew())
        return c

    async def _finish(self, c: _Claim, key: str, env: Envelope) -> None:
        c.stop()
        for i in range(3):
            try:
                if not await self.idem.complete(key, c.owner, self.settings.idempotency_ttl_ms) or c.lost:
                    self.metrics.lease_lost += 1
                    log.warning("an event was handled after its claim had expired: another consumer may have handled it as well", extra={"pso": {"event": env.type, "id": env.id}})
                return
            except Exception as ex:  # noqa: BLE001
                if i >= 2:
                    log.error("the event was handled but its completion could not be recorded", extra={"pso": {"event": env.type, "id": env.id, "error": type_name(ex)}})
                    return
                await asyncio.sleep(0.1 * (i + 1))

    async def _give_back(self, c: _Claim, key: str) -> None:
        c.stop()
        try:
            await self.idem.release(key, c.owner)
        except Exception:  # noqa: BLE001 - the lease expires on its own
            pass

    async def _dead_letter(self, d: Delivery, group: str, attempts: int, reason: str) -> None:
        if not self.settings.dead_letter:
            self.metrics.dropped += 1
            log.error("message dropped (dead-letter disabled)", extra={"pso": {"channel": d.channel, "reason": reason}})
            await d.ack()
            return
        try:
            await self.adapter.publish_raw(f"{d.channel}.dlq", d.body, headers={"x-pso-reason": reason[:200], "x-pso-attempts": str(attempts), "x-pso-group": group,
                                                                               "x-pso-original-channel": d.channel, "x-pso-dead-letter-id": str(uuid.uuid4())}, routing_key="dead")
        except Exception as ex:  # noqa: BLE001
            log.error("dead-letter publish failed; the message stays unacknowledged", extra={"pso": {"channel": d.channel, "error": type_name(ex)}})
            await d.nack()
            return
        self.metrics.dead_lettered += 1
        await d.ack()

    # ------------------------------------------------------------------ backlog (consumer lag, dead-letter depth)
    @property
    def consumer_targets(self) -> list[tuple[str, str]]:
        """The (channel, consumer group) pairs this runtime consumes: what the backlog sampler asks the broker about."""
        out: list[tuple[str, str]] = []
        for h in self._handlers:
            decl = self.registry.get(h.type)
            if decl is not None and (decl.channel, h.group) not in out:
                out.append((decl.channel, h.group))
        return out

    def start_backlog(self, targets: list[tuple[str, str]] | None = None) -> bool:
        """Starts the background sampler (on the running loop) unless it is off (``backlog_interval_ms`` 0) or the transport has no
        probe. ``targets`` defaults to the consumers registered here (a process that only publishes passes the groups it reports on)."""
        if self._backlog is not None or self.settings.backlog_interval_ms <= 0 or not has_backlog_probe(self.adapter):
            return self._backlog is not None
        self._backlog = BacklogSampler(self.adapter, self.adapter.provider, self.consumer_targets if targets is None else targets,
                                       interval_ms=self.settings.backlog_interval_ms, timeout_ms=self.settings.backlog_timeout_ms,
                                       dead_letter=self.settings.dead_letter)
        self._backlog.start()
        return True

    @property
    def backlog_sampler(self) -> BacklogSampler | None:
        return self._backlog

    def backlog(self) -> BacklogSnapshot | None:
        """The last broker sample; None when it is not measured or before the first sample finished."""
        return self._backlog.snapshot() if self._backlog is not None else None


def type_name(ex: BaseException) -> str:
    return type(ex).__name__
