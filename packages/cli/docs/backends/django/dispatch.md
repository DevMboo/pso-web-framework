---
title: Django Dispatch
description: Publishing PSO Dispatch events from a Django service through the transactional outbox, consuming them in the pso_worker process, the generated declarations and handlers, and the configuration.
order: 6
keywords: [django, dispatch, events, outbox, pso_outbox, pso_worker, handler, make:dispatch-event, make:dispatch-handler, redis, rabbitmq, kafka, sync_to_async]
related: [dispatch/native-runtimes, dispatch/operate/outbox, dispatch/contracts, dispatch/operate/reliability, backends/django/testing, concepts/choices/outbox-or-direct-publish]
---
A Django service publishes and consumes PSO Dispatch events with the same envelope, signatures, schemas, retries and dead letters as every other runtime, so a Spring Boot or ASP.NET Core service can consume what it publishes and the other way round ([Dispatch in the native runtimes](/dispatch/native-runtimes)).

Django serves requests in short, synchronous workers, so the work is split in two processes of the same image:

| Process | Does | Holds a broker connection |
|---|---|---|
| the web process (`runserver`, gunicorn) | writes events to the `pso_outbox` table, in the transaction of the data | no |
| `python manage.py pso_worker` | relays the outbox to the broker, and runs the consumers of the apps' `handlers.py` | yes |

Because the web process never talks to the broker, a broker outage does not fail a request or `/health/ready`: events wait in the table until the worker can send them.

## Install a provider

```bash
pso dispatch:install redis --service billing     # or rabbitmq, kafka
```

```text evidence="expected"
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
```

The command adds the broker client as an extra of `pso-sdk`, re-locks with `uv`, and records the choice in `dispatch/pso.dispatch.json`. Dispatch stays off until you set `"enabled": true` there or `PSO_DISPATCH_ENABLED=true` in an environment. The file's values become the defaults of `PSO_DISPATCH_PROVIDER` and `PSO_DISPATCH_ENABLED` for `pso dev` and the infrastructure environments; an environment's own value wins.

| Variable | Meaning |
|---|---|
| `PSO_DISPATCH_ENABLED` / `PSO_DISPATCH_PROVIDER` | on or off; `redis`, `rabbitmq`, `kafka` (`memory` for tests, refused in production) |
| `PSO_DISPATCH_REDIS_URL`, `_RABBITMQ_URL`, `_KAFKA_BROKERS` | the broker address, usually a secret |
| `PSO_DISPATCH_TRUST_MODE`, `PSO_DISPATCH_SIGNING_KEY`, `PSO_DISPATCH_TRUST_KEY_<SERVICE>` | publisher authentication; production refuses `off` unless `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true` |
| `PSO_DISPATCH_RETRY_MAX_ATTEMPTS`, `PSO_DISPATCH_RETRY_MODE`, `PSO_DISPATCH_RETRY_DELAYS` | consumer retries ([reliability](/dispatch/operate/reliability)) |
| `PSO_DISPATCH_IDEMPOTENCY_STORE` | `memory`, `redis` or `database`; production refuses `memory` |

## Declare an event

Every event a service publishes or consumes is declared in `dispatch/<service>.events.json`, the same contract file every runtime uses:

```bash
pso make:dispatch-event products.created --service billing \
  --fields "productId:string,sku:string,price:string" --key productId
```

```json title="dispatch/billing.events.json"
{
  "events": [
    {
      "name": "products.created",
      "version": 1,
      "channel": "products.events",
      "key": "productId",
      "compatibility": "full",
      "schema": {
        "type": "object",
        "required": [
          "productId",
          "sku",
          "price"
        ],
        "properties": {
          "productId": {
            "type": "string"
          },
          "sku": {
            "type": "string"
          },
          "price": {
            "type": "string"
          }
        }
      }
    }
  ]
}
```

The payload is checked against the schema when it is published, so a wrong payload fails in the code that produced it, not in a consumer. A declaration is never edited in place once published: declare `--version 2` for a change.

## Publish through the outbox

Publish where the data changes, inside the same `transaction.atomic()`:

```python title="products/services.py"
from pso_django.dispatch import outbox
...
def create(data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            product = Product.objects.create(**data)
            # stored in the same transaction: no event for a product that was not saved
            event = {"productId": str(product.id), "sku": product.sku,
                     "price": f"{product.price:.2f}"}
            outbox.publish("products.created", event, key=str(product.id))
            return product
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None
```

`outbox.publish(type, payload, *, key=None, causation_id=None)` validates the payload, builds the signed envelope with the request's correlation id and trace context, stores it as a row of `pso_outbox` and returns the event id. Nothing is sent yet. If the transaction rolls back, the row disappears with the product, so there is never an event for data that does not exist, and never data without its event ([outbox or direct publish](/concepts/choices/outbox-or-direct-publish)).

Two rules are enforced:

- `outbox.publish()` outside `transaction.atomic()` raises `DispatchError` (`PSO_DISPATCH_OUTBOX_TRANSACTION`): the event must commit with the data.
- Dispatch must be enabled in the web process too (it needs the declarations to validate and sign). With Dispatch off, the call raises `PSO_DISPATCH_DISABLED`. Tests enable it with the memory provider ([testing](/backends/django/testing#test-events)).

The table comes from the `pso_django` application's migration, so `manage.py migrate` creates it; it is the same `pso_outbox` table as in the other runtimes.

`outbox.publish_channel(channel, type, payload)` stores a [Channels](/orchestrator/connections/channels) event for browsers the same way. `pso_django.dispatch.publish(type, payload)` publishes at once, outside any transaction, from a background event loop of the web process; use it only for events that may be lost when the broker is down.

## Consume

Consumers are functions in an application's `handlers.py`. Declare the event as the consumer sees it, then generate the handler:

```bash
pso make:dispatch-event prices.changed --service billing --consume-only --from pricing \
  --fields "sku:string,price:string" --key sku
pso make:dispatch-handler prices.changed --service billing
```

```python title="products/handlers.py"
"""PSO Dispatch consumers of the products application, run by python manage.py pso_worker. Delivery is at least once: make them idempotent."""

from pso.dispatch import ConsumeContext
from pso_django.dispatch import handler


@handler("prices.changed")
def on_prices_changed(payload: dict, ctx: ConsumeContext) -> None:
    pass
```

`--from pricing` records the only publisher this service accepts the event from when publisher authentication is on. `--group <name>` on `make:dispatch-handler` writes `@handler("prices.changed", group="<name>")`; the default consumer group is the service name. `pso_worker` imports every installed application's `handlers.py`, the way Django finds `admin.py`.

### Use the ORM from a handler

`pso_worker` runs consumers on an asyncio event loop. Django refuses ORM calls made directly on an event loop (`SynchronousOnlyOperation: You cannot call this from an async context`), so the generated `def` handler cannot query the database as it is. Make the handler `async` and run the database work in Django's thread with `sync_to_async`:

```python title="products/handlers.py"
"""PSO Dispatch consumers of the products application, run by pso_worker."""

from decimal import Decimal

from asgiref.sync import sync_to_async
from django.db import transaction
from django.db.models import F
from django.utils import timezone

from products.models import Product
from pso.dispatch import ConsumeContext
from pso_django.dispatch import handler


def apply_price(payload: dict) -> int:
    """Sets the price of one SKU. Setting it twice gives the same row: safe to redeliver."""
    with transaction.atomic():
        return Product.objects.filter(sku=payload["sku"]).update(
            price=Decimal(payload["price"]),
            updated_at=timezone.now(),
            version=F("version") + 1,
        )


@handler("prices.changed")
async def on_prices_changed(payload: dict, ctx: ConsumeContext) -> None:
    # the worker runs consumers on an event loop: the ORM must run in a worker thread
    await sync_to_async(apply_price, thread_sensitive=True)(payload)
```

Keep the rule in a plain function (`apply_price`) so a test can call it with a database and without a broker.

`ctx` carries `envelope` (id, type, version, source, correlation id), `attempt`, `group` and `verified_source`: the publisher, only when its signature was verified. Decide on `verified_source`, never on `envelope.source`, when the publisher matters.

Delivery is at least once. A handler that returns acknowledges the event; one that raises is retried with backoff and, after the last attempt, the event goes to the dead-letter channel. Write handlers so that a second delivery changes nothing: set values rather than add to them, or record `ctx.envelope.id` and skip ids already seen.

## Run the worker

```bash
uv run python manage.py pso_worker                 # consumers and the outbox relay
uv run python manage.py pso_worker --no-consumers  # relay only
uv run python manage.py pso_worker --no-relay      # consumers only
```

The worker needs the same environment as the web process, and refuses to start when Dispatch is disabled. It stops on SIGTERM or Ctrl+C: no new deliveries, handlers in progress finish within the shutdown timeout, and what was not acknowledged is redelivered by the broker. `pso dev` does not start it; run it in a second terminal. In container environments where Dispatch is enabled, the generated topology adds `billing-worker`, the same image with `python manage.py pso_worker`.

The relay sends pending rows in batches, oldest first, with their original event id, and retries a row with backoff. A row it gives up on is marked failed:

```bash
uv run python manage.py pso_outbox failed            # given-up rows, without payloads
uv run python manage.py pso_outbox replay --id <event-id>
uv run python manage.py pso_outbox replay --all
```

`replay` makes the rows pending again; the worker then publishes them with their original id, so consumers that deduplicate stay correct ([outbox](/dispatch/operate/outbox#replay-failed-rows)).

## Check the declarations

```bash
pso dispatch:validate
```

It reads every `*.events.json` and the handlers registered in code, and reports, for example, a handler for an event no declaration names.

## Limits

- A synchronous handler that uses the ORM fails with `SynchronousOnlyOperation` (see [above](#use-the-orm-from-a-handler)); the generated handler is synchronous.
- `pso dispatch:outbox --service billing` refuses a Django service with a hint that says `pso_django.dispatch.outbox()`; `outbox` is an object: call `outbox.publish(...)`.
- With more than one Django application, `pso make:dispatch-handler` cannot choose one (it has no `--app`): write the handler in the application's `handlers.py` by hand.
- Exactly-once delivery is not provided in any runtime ([limits](/backends/runtimes#limits-and-what-is-not-supported)).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `PSO_DISPATCH_DISABLED` from `outbox.publish` | Dispatch is off for the web process: enable it in `dispatch/pso.dispatch.json` or the environment |
| `must run inside transaction.atomic()` | wrap the data change and the publish in one `transaction.atomic()` |
| `payload of "..." violates its schema` | the payload does not match the declaration; fix the code, or declare a new version |
| rows stay in `pso_outbox` | no `pso_worker` runs, or it cannot reach the broker (its log says which) |
| no consumer runs | the worker is not running, or the app has no `handlers.py` the worker can import |
| `is declared as consume-only in this service` | the service tried to publish an event it declared with `--consume-only` |
