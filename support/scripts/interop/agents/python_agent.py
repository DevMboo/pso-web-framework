"""PSO Dispatch interoperability agent (Python, pso-sdk): publishes or consumes the events of support/scripts/interop/dispatch/interop.events.json.

Line protocol shared by every agent: READY | RECEIVED <json> | PUBLISHED <provider> | ERROR <code> <message>.
Environment: CL_PROVIDER, CL_MODE (consume|publish), CL_SOURCE, CL_GROUP, CL_TYPE, CL_PAYLOAD, CL_ID, CL_CORRELATION, CL_TRUST_MODE,
PSO_TEST_REDIS_URL / PSO_TEST_RABBITMQ_URL / PSO_TEST_KAFKA_BROKERS, PSO_DISPATCH_SIGNING_KEY, PSO_DISPATCH_TRUST_KEY_<SERVICE>.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys

from pso import canonical
from pso.dispatch import create_dispatch
from pso.errors import PsoError
from pso.settings import load_settings

EVENTS_DIR = os.environ.get("CL_EVENTS_DIR", os.path.join(os.path.dirname(__file__), "..", "dispatch"))


def settings():  # type: ignore[no-untyped-def]
    e = dict(os.environ)
    e.update({"PSO_SERVICE_NAME": e["CL_SOURCE"], "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": e["CL_PROVIDER"], "PSO_DISPATCH_TRUST_MODE": e.get("CL_TRUST_MODE", "off"),
              "PSO_DISPATCH_REDIS_URL": e.get("PSO_TEST_REDIS_URL", ""), "PSO_DISPATCH_RABBITMQ_URL": e.get("PSO_TEST_RABBITMQ_URL", ""),
              "PSO_DISPATCH_KAFKA_BROKERS": e.get("PSO_TEST_KAFKA_BROKERS", ""), "PSO_DISPATCH_IDEMPOTENCY_STORE": "memory", "PSO_DISPATCH_RETRY_INITIAL_DELAY_MS": "20"})
    return load_settings(e)


async def main() -> None:
    d = create_dispatch(settings(), EVENTS_DIR)
    mode = os.environ["CL_MODE"]
    if mode == "consume":
        def on(payload, ctx):  # type: ignore[no-untyped-def]
            e = ctx.envelope
            out = {"type": e.type, "id": e.id, "source": e.source, "correlationId": e.correlation_id, "version": e.version, "verifiedSource": ctx.verified_source,
                   "payload": payload, "canonical": canonical.dumps(payload, sort_keys=True)}
            sys.stdout.write("RECEIVED " + json.dumps(out, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        for ev in ("it.user-created", "it.order-placed"):
            d.register(ev, on, group=os.environ["CL_GROUP"])
        await d.start()
        print("READY", flush=True)
        await asyncio.get_running_loop().run_in_executor(None, sys.stdin.read)  # until stdin closes
        await d.stop()
    else:
        await d.start(consume=False)
        try:
            r = await d.publish(os.environ["CL_TYPE"], json.loads(os.environ["CL_PAYLOAD"]), id=os.environ["CL_ID"], correlation_id=os.environ["CL_CORRELATION"])
            print(f"PUBLISHED {r.provider}", flush=True)
        except PsoError as ex:
            print(f"ERROR {ex.code} {ex}", flush=True)
        await d.stop()


asyncio.run(main())
