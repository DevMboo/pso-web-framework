---
title: FastAPI Dispatch
description: PSO Dispatch in a FastAPI service - installing a provider, declaring events, publishing directly or through the transactional outbox, generated consumers that run in the ASGI lifespan, retries, idempotency and configuration.
order: 6
keywords: [fastapi, dispatch, events, publish, consumer, handler, outbox, redis, rabbitmq, kafka, make:dispatch-event, make:dispatch-handler, ConsumeContext, idempotency]
related: [dispatch/overview, dispatch/native-runtimes, dispatch/operate/outbox, dispatch/operate/reliability, backends/fastapi/database, backends/fastapi/testing]
---
PSO Dispatch carries **distributed** events between services: a FastAPI service publishes the same canonical envelope, signed the same way, as a Spring Boot or Node service, and consumes theirs. Everything happens inside the ASGI application: consumers and the outbox relay start in `pso.lifespan` and stop gracefully with it, so a FastAPI service needs no separate worker process (Django and Laravel do). The runtime is `pso.dispatch.Dispatch` from `pso-sdk`; the cross-runtime picture is on [Dispatch in the native runtimes](/dispatch/native-runtimes).

## 1. Install a provider

A new service has Dispatch disabled and no broker client. Choose the workspace's provider once per service:

```bash
pso dispatch:install redis --service billing
```

```text evidence="expected"
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
```

The broker clients are optional extras of `pso-sdk` (`[redis]`, `[rabbitmq]`, `[kafka]`), so a service installs only its own. `dispatch/pso.dispatch.json` records the choice and becomes the default of `PSO_DISPATCH_PROVIDER` and `PSO_DISPATCH_ENABLED` for `pso dev` and the infrastructure environments. Set `"enabled": true` there, or `PSO_DISPATCH_ENABLED=true` in an environment, and give the broker address (`PSO_DISPATCH_REDIS_URL`, `PSO_DISPATCH_RABBITMQ_URL` or `PSO_DISPATCH_KAFKA_BROKERS`).

## 2. Declare the event

Events are contracts in `dispatch/<service>.events.json`. Publishing or consuming an undeclared event is refused, so declare it first:

```bash
pso make:dispatch-event invoice.paid --service billing \
  --fields "invoiceId:string,total:number,note?:string" --key invoiceId
```

```json title="dispatch/billing.events.json"
{
  "events": [
    {
      "name": "invoice.paid",
      "version": 1,
      "channel": "invoice.events",
      "key": "invoiceId",
      "compatibility": "full",
      "schema": {
        "type": "object",
        "required": [
          "invoiceId",
          "total"
        ],
        "properties": {
          "invoiceId": {
            "type": "string"
          },
          "total": {
            "type": "number"
          },
          "note": {
            "type": [
              "string",
              "null"
            ]
          }
        }
      }
    }
  ]
}
```

The `key` field orders events of one invoice on brokers that partition. A published version is never edited: a breaking change is the next `--version`. `pso dispatch:validate` checks every service's declarations against each other.

## 3. Publish

**Directly**, when the event does not have to agree with a database change. `pso.get_dispatch` is a dependency that returns the service's `Dispatch`:

```python title="app/routers/notices.py (your code)"
import uuid

from fastapi import APIRouter, Depends, status

from pso.dispatch import Dispatch
from pso_fastapi import require

from app.main import pso

router = APIRouter(prefix="/invoices", tags=["invoices"])


@router.post("/{invoice_id}/paid-notices", status_code=status.HTTP_202_ACCEPTED,
             dependencies=[Depends(require("invoices:write"))])
async def notify(invoice_id: uuid.UUID,
                 dispatch: Dispatch = Depends(pso.get_dispatch)) -> dict[str, str]:
    payload = {"invoiceId": str(invoice_id), "total": 12.5}
    result = await dispatch.publish("invoice.paid", payload)
    return {"eventId": result.id}
```

`publish` validates the payload against the declared schema, builds the envelope with the current correlation id and trace context, signs it when a signing key is configured, and waits for the broker's acknowledgement. Failures are `pso.errors.DispatchError` with a stable code: `PSO_DISPATCH_UNKNOWN_EVENT`, `PSO_DISPATCH_NOT_PUBLISHER` (declared consume-only), `PSO_DISPATCH_SCHEMA`, `PSO_DISPATCH_PUBLISH_FAILED`. Uncaught, they answer `500` like any unexpected error.

### The transactional outbox

When the event announces a change in your database, publish **through the outbox**. The event is written to `pso_outbox` in the same transaction as the data, and a relay publishes it after the commit. Without it, a crash between the commit and the publish loses the event, or a failed commit leaves an event about a change that never happened.

```python title="app/routers/invoices.py (your code)"
"""Invoices: records a payment and announces it (invoice.paid) through the outbox."""

import uuid

from fastapi import APIRouter, Depends, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from pso_fastapi import require, session

from app.main import pso

router = APIRouter(prefix="/invoices", tags=["invoices"])


class Payment(BaseModel):
    total: float = Field(gt=0)


@router.post("/{invoice_id}/payments", status_code=status.HTTP_202_ACCEPTED,
             dependencies=[Depends(require("invoices:write"))])
async def pay(invoice_id: uuid.UUID, body: Payment,
              s: AsyncSession = Depends(session)) -> dict[str, str]:
    async with s.begin():
        # change the invoice row here: it commits together with the event, or neither does
        event_id = await pso.outbox(s).publish(
            "invoice.paid", {"invoiceId": str(invoice_id), "total": body.total})
    return {"eventId": event_id}
```

Both modules import `pso`, so include their routers at the end of `app/main.py`, after `pso` is created.

The table already exists: the generated first migration creates it. The relay runs in the lifespan when `PSO_DISPATCH_OUTBOX_ENABLED=true`, Dispatch is enabled and the database is configured. It takes batches of 50 rows with `SKIP LOCKED` (so several replicas share the work), retries with a growing delay and gives up on a row after 20 attempts. Rows it gave up on are listed and replayed with the operator command, run in the service's container:

```bash
python -m pso_fastapi.outbox failed --limit 100
python -m pso_fastapi.outbox replay --id <event id>
python -m pso_fastapi.outbox replay --all
```

A replayed row keeps its event id, so consumers that deduplicate see it once ([Outbox](/dispatch/operate/outbox)).

## 4. Consume in another service

The consumer declares the producer's event as consume-only, then generates its handler:

```bash
cd services/shipping
pso make:dispatch-event invoice.paid --consume-only --from billing \
  --fields "invoiceId:string,total:number,note?:string" --key invoiceId
pso make:dispatch-handler invoice.paid --group shipping
```

```text evidence="expected"
created app/dispatch/invoice_paid.py
overwritten app/main.py
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

```python title="app/dispatch/invoice_paid.py"
"""Consumer of a PSO Dispatch event. Import this module in app/main.py; it registers itself on the application's PSO instance.
Delivery is at least once: make it idempotent."""

from pso.dispatch import ConsumeContext

from app.main import pso


@pso.handler("invoice.paid", group="shipping")
async def on_invoice_paid(payload: dict, ctx: ConsumeContext) -> None:
    pass
```

The command also appends `from app.dispatch import invoice_paid` to the end of `app/main.py`; importing the module is what registers the handler. The consumer group names the subscription: instances of one group share the events, and each group receives every event.

`ctx` gives the `envelope` (its `id`, `type`, `source`, `correlation_id`), the `attempt` number and the `group`. `ctx.verified_source` names the publisher **only when its signature was verified**; never authorize on `envelope.source`. `@pso.handler("invoice.paid", group="shipping", require_verified=True)` refuses events that are not signed by a trusted key.

A handler that returns acknowledges the event; one that raises is retried, then dead-lettered to `<channel>.dlq`. Make it idempotent: the runtime skips an event id it has already processed (`pso_dispatch_duplicates_total`), but only as well as its idempotency store remembers.

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PSO_DISPATCH_ENABLED` / `PSO_DISPATCH_PROVIDER` | from `dispatch/pso.dispatch.json`, else `false` | `redis`, `rabbitmq`, `kafka`; `memory` is a test transport, refused in production |
| `PSO_DISPATCH_RETRY_*`: `MAX_ATTEMPTS`, `INITIAL_DELAY_MS` | `3`, `1000` | attempts include the first |
| `PSO_DISPATCH_RETRY_MODE` / `PSO_DISPATCH_RETRY_DELAYS` | `inline` / empty | `delayed` hands retries to the broker ([Reliability](/dispatch/operate/reliability)) |
| `PSO_DISPATCH_IDEMPOTENCY_STORE` | `redis` with the Redis provider, else `memory` | `memory` is refused in production |
| `PSO_DISPATCH_TRUST_MODE` | `off` | `permissive` or `required`, with `PSO_DISPATCH_SIGNING_KEY` (publisher) and `PSO_DISPATCH_TRUST_KEY_<SERVICE>` (consumer) |
| `PSO_DISPATCH_OUTBOX_ENABLED` | `false` | starts the relay |
| `PSO_DISPATCH_*`: `CONCURRENCY` | `1` | handlers running at once per subscription |

In production an unauthenticated Dispatch stops start-up unless `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true` says it is deliberate.

`/health/ready` includes the broker, and `/metrics` exposes `pso_dispatch_published_total`, `_consumed_total`, `_failed_total`, `_dead_lettered_total`, `_duplicates_total`, `_untrusted_total` and, with the relay, `pso_outbox_relayed_total` and `pso_outbox_gave_up_total`.

## What goes wrong

| You see | Cause and fix |
|---|---|
| log `Dispatch consumers are registered but dispatch is disabled` | handlers exist but `PSO_DISPATCH_ENABLED` is false for this process; they do not run |
| `500`, and the log says `Dispatch is disabled for this service` or `dispatch is disabled` (code `PSO_DISPATCH_DISABLED`) | a route uses `pso.get_dispatch` or the outbox while Dispatch is disabled |
| start-up stops with `DispatchError: "invoice.paid" is not a declared event` (code `PSO_DISPATCH_CONSUMER`) | the handler names an event the service does not declare: add it with `--consume-only` |
| `payload of "invoice.paid" violates its schema` (code `PSO_DISPATCH_SCHEMA`) | the payload does not match the declared schema (a missing required field, a wrong type) |
| events stay in `pso_outbox` | `PSO_DISPATCH_OUTBOX_ENABLED` is not `true`, or the database is not configured for the process |
| the same event is handled twice after a restart | the idempotency store is `memory`; use `redis` |

> [!WARNING]
> `PSO_DISPATCH_IDEMPOTENCY_STORE=database` passes validation, but the Python SDK of this version creates the in-memory store for it. Use `redis` when processed events must survive a restart.

## Common mistakes

- Publishing directly right after `commit()` for an event that must match the data: use the outbox.
- Doing non-idempotent work (sending an e-mail, charging a card) without checking whether the event id was already handled.
- Reading `PSO_DISPATCH_*` variables in code: the runtime has already validated them.
