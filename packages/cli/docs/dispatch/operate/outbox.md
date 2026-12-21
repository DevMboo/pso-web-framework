---
title: Transactional outbox
description: Store the event in the same database transaction as your data and relay it afterwards, in every backend runtime.
order: 20
status: implemented
keywords: [outbox, transactional outbox, pso_outbox, relay, skip locked, dispatch:outbox]
related: [dispatch/operate/reliability, dispatch/installation, backends/spring/persistence]
---
> [!STATUS]
> Implemented and verified for **Spring Boot with a JDBC database** (against a real PostgreSQL and Redis) and, since 0.3.0, in the native kits: **ASP.NET Core** (EF Core), **Laravel**, **FastAPI** (SQLAlchemy) and **Django**, each in its own SDK.
>
> Rows marked failed can be listed and replayed in every runtime (see [Replay failed rows](#replay-failed-rows)); a replay publishes the original event again and is written to the log.
>
> **Not validated:** replay for Laravel, Django and FastAPI under automated tests runs on SQLite; Spring Boot and ASP.NET Core replay are tested on a real PostgreSQL.
>
> **By design:** there is no TypeScript outbox ([why](/concepts/why/why-no-typescript-outbox)); delivery is at least once, as with any outbox.

Without an outbox, "save the order, then publish `orders.created`" can lose the event if the process dies in between. The outbox closes that gap: the event is inserted into `pso_outbox` inside the same transaction as the business change, and a relay publishes it afterwards.

```bash tech="spring"
pso database:enable postgresql --service orders-service
pso dispatch:install redis --service orders-service
pso dispatch:outbox --service orders-service     # migration V<n>__pso_outbox.sql + pso.dispatch.outbox.enabled=true
```

```text tech="dotnet" unavailable
The outbox is part of the PSO SDK. The generated service already has it: modelBuilder.AddPsoOutbox() in the DbContext and its migration; pso.AddPsoDatabase<YourDbContext>()
registers IPsoOutbox, and the relay runs when PSO_DISPATCH_OUTBOX_ENABLED=true. pso dispatch:outbox --service billing checks it and changes nothing.
Install a provider with: pso dispatch:install redis --service billing
```

```text tech="laravel" unavailable
The outbox is part of the PSO SDK. The pso_outbox migration ships with pso/laravel (php artisan migrate creates it); inject Pso\Laravel\Outbox and call publish() inside
DB::transaction(); php artisan pso:work relays it. pso dispatch:outbox --service inventory says so and changes nothing.
Install a provider with: pso dispatch:install rabbitmq --service inventory
```

```text tech="fastapi" unavailable
The outbox is part of the PSO SDK. pso_fastapi's Outbox writes to pso_outbox with your SQLAlchemy session; the generated first Alembic revision creates the table
(pso.outbox.TABLE_SQL), and the relay runs in the application's lifespan. pso dispatch:outbox --service intelligence checks that a revision creates it.
Install a provider with: pso dispatch:install kafka --service intelligence
```

```text tech="django" unavailable
The outbox is part of the PSO SDK. The generated service has "pso_django" in INSTALLED_APPS (its migration creates pso_outbox); python manage.py pso_worker relays it.
pso dispatch:outbox --service reports checks that line. Install a provider with: pso dispatch:install kafka --service reports
```

`pso dispatch:outbox` changes Spring Boot services. For the native runtimes it checks the piece the SDK's outbox needs (the `AddPsoOutbox()` call, the Alembic revision, `pso_django` in `INSTALLED_APPS`), prints how to publish and exits `0`; it exits `1` only when that piece is missing, with what to add.

In a layered service the event is published from the transactional service in `application/service/`, with its payload record
from `application/event/` (`pso make:dispatch-event orders.created --fields "orderId:string"`):

```java tech="spring" title="orders-service/src/main/java/com/pso/orders/application/service/OrderService.java"
package com.pso.orders.application.service;

import com.pso.orders.application.dto.request.CreateOrderRequest;
import com.pso.orders.application.dto.response.OrderResponse;
import com.pso.orders.application.event.OrdersCreatedEvent;
import com.pso.orders.application.mapper.OrderMapper;
import com.pso.orders.infrastructure.persistence.OrderRepository;
import com.pso.spring.autoconfigure.dispatch.Outbox;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
@RequiredArgsConstructor
public class OrderService {

    private final OrderRepository repository;
    private final OrderMapper mapper;
    private final Outbox outbox;

    @Transactional
    public OrderResponse create(CreateOrderRequest request) {
        OrderResponse created = mapper.toResponse(repository.saveAndFlush(mapper.toEntity(request)));
        outbox.publish("orders.created", new OrdersCreatedEvent(created.id().toString()));   // rolls back with the order
        return created;
    }
}
```

```csharp tech="dotnet" title="Services/OrderService.cs"
using Pso.EntityFrameworkCore;

public sealed class OrderService(OrdersDbContext db, IPsoOutbox outbox)
{
    public async Task<OrderResponse> CreateAsync(CreateOrderRequest request, CancellationToken ct)
    {
        var order = Order.From(request);
        db.Orders.Add(order);
        outbox.Add("orders.created", new { orderId = order.Id.ToString() });   // saved by the same SaveChangesAsync
        await db.SaveChangesAsync(ct);                                          // rolls back with the order
        return OrderResponse.Of(order);
    }
}
```

```php tech="laravel" title="app/Services/OrderService.php"
use Illuminate\Support\Facades\DB;
use Pso\Laravel\Outbox;

class OrderService
{
    public function __construct(private readonly Outbox $outbox)
    {
    }

    public function create(array $data): Order
    {
        return DB::transaction(function () use ($data) {
            $order = Order::query()->create($data);
            $this->outbox->publish('orders.created', ['orderId' => $order->id]);   // rolls back with the order
            return $order;
        });
    }
}
```

```python tech="fastapi" title="app/services/order_service.py"
from pso.dispatch import Dispatch
from pso_fastapi import Outbox
from sqlalchemy.ext.asyncio import AsyncSession


async def create(session: AsyncSession, dispatch: Dispatch, body: OrderRequest) -> Order:
    order = Order(**body.model_dump())
    session.add(order)
    await session.flush()
    await Outbox(session, dispatch).publish("orders.created", {"orderId": str(order.id)})   # in the session's transaction
    await session.commit()                                                                  # rolls back with the order
    return order
```

```python tech="django" title="orders/services.py"
from django.db import transaction
from pso_django.dispatch import outbox


def create(data: dict) -> Order:
    with transaction.atomic():
        order = Order.objects.create(**data)
        outbox.publish("orders.created", {"orderId": str(order.pk)})   # rolls back with the order
    return order
```

The outbox stores events only while Dispatch is enabled (`pso.dispatch.enabled: true`, also in the test profile): otherwise
`Outbox.publish` throws `PSO_DISPATCH_DISABLED` and the transaction is not completed. [The outbox tutorial](/tutorials/transactional-outbox)
does this on a generated CRUD service and runs its tests.

`Outbox.publish` applies the same checks as `PsoDispatch.publish` (declared, publishable, schema, size) at insert time, so an invalid event fails in your transaction, not later.

## Relay behavior

- Rows are read with `FOR UPDATE SKIP LOCKED`, so several instances can run relays at once without sending a row twice concurrently.
- A row is marked published only **after** the broker acknowledged it. A crash between the acknowledgement and the update republishes the row with the **same event id**: still at-least-once, so consumers deduplicate on the id.
- A broker failure records `attempts`, `last_error` (the error class, never a message with credentials) and a backoff; after `max-attempts` the row gets `failed_at` and is left for you to inspect. It is never deleted automatically, and never retried by itself: once the cause is fixed you [replay it](#replay-failed-rows).
- Published rows older than `retention` are deleted; pending and failed rows are never deleted.

Settings: `pso.dispatch.outbox.{enabled, poll-interval, batch-size, max-attempts, retry-backoff, retention}`. Enabling the outbox without a database, or without dispatch, stops start-up with the command to run.

Services created before 2026-11-14 may contain an `outbox_event` table from an earlier service template; it is unrelated, not used by the relay and no longer generated ([what to do with it](/backends/spring/persistence)).

## Verify failure recovery

In a test environment, publish an event inside a transaction that you deliberately roll back: neither the business row nor the `pso_outbox` row should remain. Then commit with the broker unavailable. The row should remain pending while relay attempts fail; after broker recovery, the relay can publish it. Observe the event id in the consumer and apply a unique constraint or equivalent idempotent business operation so a repeated publication has no second effect.

If rows accumulate, check `pso.dispatch.enabled`, broker connectivity with `pso dispatch:doctor`, and the outbox attempt and error-class columns. A row marked failed is retained for an operator to investigate; nothing replays it automatically. After fixing the cause, [replay it](#replay-failed-rows) with the command of your runtime. The [step-by-step outbox tutorial](/tutorials/transactional-outbox) follows this recovery path.

## Replay failed rows

A replay makes failed rows pending again: `attempts` back to 0, `last_error` and `failed_at` cleared, due now. The stored envelope is not
touched, so the relay publishes the row as usual, **with its original event id**: still at least once, and consumers still deduplicate on
the id. Only rows that are failed and not published are touched. You replay either every failed row (`--all`) or the ids you name; an id
that is not failed (unknown, still pending or already published) is reported and left as it is, and the command then ends with a
non-zero exit code. The list of failed rows shows the id, channel, attempts, error class and time, never the payload, and every replay
writes one warning log line with the ids and counts.

The commands read and write the database only: run them in the service's container (same image, same `PSO_DB_*` environment). They open
no network endpoint, and there is no schema change: the existing `pso_outbox` columns are enough.

```bash tech="spring"
# Spring Boot has no console commands: call the Outbox bean from your own operator code (a test, a one-off job, a protected admin task)
#   outbox.failed(100)                         -> List<Outbox.FailedEvent>: id, channel, attempts, lastError, createdAt, failedAt
#   outbox.replayFailed(List.of("<event id>")) -> Outbox.ReplayResult(replayed, skipped)
#   outbox.replayFailed()                      -> every failed row
# or switch on the psooutbox actuator endpoint (off by default, see below) and call it:
curl -H "Authorization: Bearer $TOKEN" https://orders.internal/actuator/psooutbox
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"ids":"<event id>,<event id>"}' https://orders.internal/actuator/psooutbox
```

```bash tech="dotnet"
# once, in Program.cs right after `var app = builder.Build();`:
#   if (await app.RunPsoOutboxCommandAsync(args) is int code) { Environment.ExitCode = code; return; }
dotnet Billing.dll pso:outbox failed
dotnet Billing.dll pso:outbox replay --id <event id> --id <event id>
dotnet Billing.dll pso:outbox replay --all
```

```bash tech="laravel"
php artisan pso:outbox-failed
php artisan pso:outbox-replay <event id> <event id>
php artisan pso:outbox-replay --all
```

```bash tech="fastapi"
python -m pso_fastapi.outbox failed
python -m pso_fastapi.outbox replay --id <event id> --id <event id>
python -m pso_fastapi.outbox replay --all
```

```bash tech="django"
python manage.py pso_outbox failed
python manage.py pso_outbox replay --id <event id> --id <event id>
python manage.py pso_outbox replay --all
```

A replay of one failed id and one id that was already published prints, in every runtime that has a command:

```text evidence="expected"
replayed 1 failed outbox event(s): 0b7c4e0e-3c2a-4d4f-9a51-6f1f2b8f1d20
not replayed (not failed: unknown, pending or already published): 5d1f9a8e-7b44-4c1e-8f0a-2a9c6e3b7f11
```

The same operation is a library call, for an operator task or a test:

```java tech="spring"
Outbox.ReplayResult result = outbox.replayFailed(List.of(eventId));   // outbox.replayFailed() replays every failed row
```

```csharp tech="dotnet"
var result = await scope.ServiceProvider.GetRequiredService<IPsoOutboxAdmin>().ReplayFailedAsync([eventId]);   // null: every failed row
```

```php tech="laravel"
$result = app(\Pso\Laravel\Outbox::class)->replayFailed([$eventId]);   // null: every failed row; ['replayed' => [...], 'skipped' => [...]]
```

```python tech="fastapi"
result = await pso.outbox_store().replay_failed([event_id])   # None: every failed row; result.replayed, result.skipped
```

```python tech="django"
from pso_django.dispatch import outbox

result = outbox.replay_failed([event_id])   # None: every failed row; result.replayed, result.skipped
```

On Spring Boot the `psooutbox` actuator endpoint is **off by default**: it exists only after you grant its access, and is reachable over
HTTP only if you also expose it. Once exposed it sits behind the service's JWT authentication like any other path, so expose it only where
the callers are operators (for example on a management port that is not published), or keep using the library call:

```yaml title="application.yml of a Spring Boot service (operator environment only)"
management:
  endpoint:
    psooutbox:
      access: unrestricted
  endpoints:
    web:
      exposure:
        include: health,psooutbox
```

The replay is covered by tests in every runtime that has an outbox, against the database their existing outbox tests use (PostgreSQL for
Spring Boot; SQLite and PostgreSQL for ASP.NET Core; SQLite for Laravel, FastAPI and Django): a failed row is replayed and published once
with its original id, a replay by id touches only that row, rows that are not failed are refused and left unchanged.

## What to look at when it misbehaves

| Symptom | Look at | Resolve |
|---|---|---|
| events are not published after a commit | `pso_outbox` rows: `published_at` is null and `attempts` is growing | restore the broker; the relay retries with backoff and records the error class in `last_error` |
| a row has `failed_at` set | the row reached `pso.dispatch.outbox.max-attempts` | inspect the error (the `failed` command lists it); fix the cause; then [replay it](#replay-failed-rows). It is never deleted automatically |
| the same event arrives twice | a crash between the broker acknowledgement and the row update | consumers deduplicate on the event id (at-least-once) |
| `outbox.publish` throws in your transaction | the event is undeclared, consume-only, violates its schema or is too large | fix the declaration or payload; the transaction rolls back, as intended |
| the table keeps growing | `retention` removes **published** rows only | pending rows stay until published; failed rows stay until you replay them (or delete them yourself, knowingly) |

A step-by-step exercise (commit while the broker is down, then restore it) is in [Make an event follow a database commit](/tutorials/transactional-outbox); the decision of whether you need it is [outbox or direct publish?](/concepts/choices/outbox-or-direct-publish).

## Next steps

- [Transactional outbox tutorial](/tutorials/transactional-outbox)
- [Reliability](/dispatch/operate/reliability)
