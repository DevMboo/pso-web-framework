"""PSO Dispatch for Python services: the canonical envelope over Redis Streams, RabbitMQ or Kafka.

The provider is the one the workspace selected (``pso dispatch:install <provider>``); it is never replaced silently. The broker
client libraries are optional dependencies (``pso-sdk[redis]``, ``[rabbitmq]``, ``[kafka]``) so a service installs only its own.
"""

from __future__ import annotations

from pathlib import Path

from ..errors import DispatchError
from ..events import EventRegistry
from ..settings import PsoSettings
from .adapter import DispatchAdapter, IdempotencyStore, MemoryIdempotencyStore
from .memory import MemoryAdapter
from .runtime import ConsumeContext, Dispatch, Prepared

__all__ = ["ConsumeContext", "Dispatch", "DispatchError", "Prepared", "create_dispatch", "create_adapter"]


def create_adapter(settings: PsoSettings) -> DispatchAdapter:
    d = settings.dispatch
    if d.provider == "redis":
        from .redis import RedisStreamsAdapter  # noqa: PLC0415 - the broker client is an optional dependency of the selected provider

        return RedisStreamsAdapter(d.redis_url)
    if d.provider == "rabbitmq":
        from .rabbitmq import RabbitMqAdapter  # noqa: PLC0415

        return RabbitMqAdapter(d.rabbitmq_url, exchange_prefix=d.exchange_prefix)
    if d.provider == "kafka":
        import ssl  # noqa: PLC0415

        from .kafka import KafkaAdapter  # noqa: PLC0415

        return KafkaAdapter(list(d.kafka_brokers), client_id=settings.service, ssl_context=ssl.create_default_context() if d.kafka_ssl else None)
    if d.provider == "memory":
        return MemoryAdapter()
    raise DispatchError("PSO_DISPATCH_PROVIDER", f'unknown dispatch provider "{d.provider}"')


def create_idempotency(settings: PsoSettings) -> IdempotencyStore:
    d = settings.dispatch
    if d.idempotency_store == "redis":
        from .redis import RedisIdempotencyStore  # noqa: PLC0415

        return RedisIdempotencyStore(d.idempotency_redis_url)
    return MemoryIdempotencyStore()


def create_dispatch(settings: PsoSettings, events_dir: str | Path, *, adapter: DispatchAdapter | None = None, idempotency: IdempotencyStore | None = None) -> Dispatch:
    """The runtime of one service: its declared events (``dispatch/*.events.json``) on the configured provider."""
    registry = EventRegistry.from_directory(events_dir)
    return Dispatch(source=settings.service, settings=settings.dispatch, adapter=adapter or create_adapter(settings), registry=registry,
                    idempotency=idempotency or create_idempotency(settings))
