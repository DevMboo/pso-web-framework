"""PSO Dispatch interoperability agent (FastAPI, pso-fastapi): the line protocol of python_agent.py, through the integration a generated FastAPI
service uses: ``Pso.from_environment``, ``@pso.handler`` consumers and the application's lifespan (which starts and stops Dispatch)."""

from __future__ import annotations

import asyncio
import json
import os
import sys

e = os.environ
e.update({"PSO_SERVICE_NAME": e["CL_GROUP"] if e["CL_MODE"] == "consume" else e["CL_SOURCE"], "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": e["CL_PROVIDER"],
          "PSO_DISPATCH_TRUST_MODE": e.get("CL_TRUST_MODE") or "off", "PSO_DISPATCH_REDIS_URL": e.get("PSO_TEST_REDIS_URL", ""), "PSO_DISPATCH_RABBITMQ_URL": e.get("PSO_TEST_RABBITMQ_URL", ""),
          "PSO_DISPATCH_KAFKA_BROKERS": e.get("PSO_TEST_KAFKA_BROKERS", ""), "PSO_DISPATCH_IDEMPOTENCY_STORE": "memory", "PSO_DISPATCH_RETRY_INITIAL_DELAY_MS": "20",
          "PSO_LOG_LEVEL": "error"})

from fastapi import FastAPI  # noqa: E402

from pso import canonical  # noqa: E402
from pso.errors import PsoError  # noqa: E402
from pso_fastapi import Pso  # noqa: E402

PROJECT = e.get("CL_PROJECT_DIR", os.path.join(os.path.dirname(__file__), ".."))  # dispatch/interop.events.json lives under it
pso = Pso.from_environment(project_dir=PROJECT, database=False)

if e["CL_MODE"] == "consume":
    def on(payload, ctx):  # type: ignore[no-untyped-def]
        env = ctx.envelope
        out = {"type": env.type, "id": env.id, "source": env.source, "correlationId": env.correlation_id, "version": env.version, "verifiedSource": ctx.verified_source,
               "payload": payload, "canonical": canonical.dumps(payload, sort_keys=True)}
        sys.stdout.write("RECEIVED " + json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    for ev in ("it.user-created", "it.order-placed"):
        pso.handler(ev)(on)

app = FastAPI(lifespan=pso.lifespan)
pso.install(app)


async def main() -> None:
    async with app.router.lifespan_context(app):  # the service's own start-up and graceful shutdown
        if e["CL_MODE"] == "consume":
            print("READY", flush=True)
            await asyncio.get_running_loop().run_in_executor(None, sys.stdin.read)
        else:
            try:
                r = await pso.get_dispatch().publish(e["CL_TYPE"], json.loads(e["CL_PAYLOAD"]), id=e["CL_ID"], correlation_id=e["CL_CORRELATION"])
                print(f"PUBLISHED {r.provider}", flush=True)
            except PsoError as ex:
                print(f"ERROR {ex.code} {ex}", flush=True)


asyncio.run(main())
