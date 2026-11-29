"""``python manage.py pso_worker``: the Dispatch worker process of a Django service.

It runs the consumers registered in the apps' ``handlers.py`` and the transactional-outbox relay, and stops gracefully on SIGTERM /
SIGINT (no new deliveries, in-flight handlers finish within the shutdown timeout, nothing unacknowledged is lost: the broker
redelivers it). The PSO infrastructure runs it as the ``<service>-worker`` container of the same image.
"""

from __future__ import annotations

import asyncio
import importlib
import logging
import signal
from typing import Any

from django.core.management.base import BaseCommand, CommandError

from pso.errors import DispatchError
from pso.outbox import OutboxRelay
from pso_django.apps import handler_modules, service
from pso_django.dispatch import DjangoOutboxStore, registered_handlers

log = logging.getLogger("pso.worker")


class Command(BaseCommand):
    help = "Run the PSO Dispatch consumers and the outbox relay of this service"

    def add_arguments(self, parser: Any) -> None:
        parser.add_argument("--no-relay", action="store_true", help="do not relay the transactional outbox")
        parser.add_argument("--no-consumers", action="store_true", help="do not consume (relay only)")

    def handle(self, *args: Any, **options: Any) -> None:
        svc = service()
        if svc.dispatch is None:
            raise CommandError("Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false): there is nothing to run")
        for m in handler_modules():
            importlib.import_module(m)  # Django's autodiscovery pattern: registering the handlers is a side effect of importing them
        try:
            asyncio.run(self._run(svc, consume=not options["no_consumers"], relay=not options["no_relay"]))
        except DispatchError as ex:
            raise CommandError(f"{ex.code}: {ex}") from ex

    async def _run(self, svc: Any, *, consume: bool, relay: bool) -> None:
        d = svc.dispatch
        for event, fn, opts in registered_handlers():
            d.register(event, fn, **opts)
        await d.start(consume=consume)
        store = DjangoOutboxStore()
        r = OutboxRelay(d, store, batch_size=svc.settings.dispatch.outbox_batch_size, max_attempts=svc.settings.dispatch.outbox_max_attempts,
                        poll_ms=svc.settings.dispatch.outbox_poll_ms) if relay else None
        if r is not None:
            r.start()
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                loop.add_signal_handler(sig, stop.set)
            except (NotImplementedError, RuntimeError):  # Windows: only SIGINT, through KeyboardInterrupt
                signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
        log.info("worker started", extra={"pso": {"consumers": [c[0] for c in d.consumers], "relay": r is not None, "provider": d.adapter.provider}})
        await stop.wait()
        log.info("worker stopping")
        if r is not None:
            await r.stop()
        await d.stop()
        store.close()
        log.info("worker stopped")
