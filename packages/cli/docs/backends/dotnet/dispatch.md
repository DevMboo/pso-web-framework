---
title: ASP.NET Core Dispatch
description: PSO Dispatch in an ASP.NET Core service - installing a broker provider, declaring events, publishing with IPsoDispatch or the transactional outbox, consuming with IDispatchHandler, and the PSO_DISPATCH_* settings.
order: 6
keywords: [dispatch, IPsoDispatch, IDispatchHandler, AddHandler, IPsoOutbox, outbox, events.json, make:dispatch-event, make:dispatch-handler, redis, rabbitmq, kafka]
related: [dispatch/overview, dispatch/native-runtimes, dispatch/operate/outbox, dispatch/operate/reliability, backends/dotnet/database, backends/dotnet/configuration]
---
PSO Dispatch is the workspace's event system. A .NET service publishes and consumes the same envelope, with the same signatures, idempotency, retries and dead letters as the Node, Spring Boot, Laravel and Python services. A .NET consumer can therefore read what a Spring Boot service published, and the reverse ([Dispatch in the native runtimes](/dispatch/native-runtimes)). The runtime is part of `Pso.AspNetCore`, and each broker transport is a separate package.

A generated service has Dispatch **off**. It has no events declared and no provider installed, and nothing connects to a broker until you enable it.

## 1. Install a provider

```bash
pso dispatch:install redis --service billing      # or rabbitmq, kafka
```

```text evidence="expected"
src/Billing/Billing.csproj: + Pso.Dispatch.Redis (version from Directory.Packages.props)
src/Billing/Program.cs: pso.AddRedisDispatch()
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
```

The package reference is added and `packages.lock.json` is re-locked. The provider is registered on the PSO builder, where the generated `Program.cs` has a `// pso:dispatch-provider` marker for it. `dispatch/pso.dispatch.json` records the choice, which becomes the default of `PSO_DISPATCH_PROVIDER` and `PSO_DISPATCH_ENABLED` for `pso dev` and the infrastructure environments. Turn Dispatch on with `"enabled": true` there, or with `PSO_DISPATCH_ENABLED=true` in an environment. The broker address always comes from the environment.

```csharp title="src/Billing/Program.cs (excerpt, after dispatch:install)"
var pso = builder.AddPso();
pso.AddRedisDispatch();   // or AddRabbitMqDispatch() / AddKafkaDispatch()
```

## 2. Declare the events

Events are declared in `src/Billing/dispatch/billing.events.json`, the same JSON format as every other runtime. The project copies the file next to the binary, where the runtime loads it at start-up. Declare an event this service **publishes**:

```bash
pso make:dispatch-event invoices.issued --service billing \
  --fields "invoiceId:string,orderId:string,total:number" --key orderId
```

Declare an event it **consumes** from another service with `--consume-only`. `--from` names the one publisher it is accepted from:

```bash
pso make:dispatch-event orders.placed --service billing --consume-only --from orders \
  --fields "orderId:string,total:number"
```

```json title="src/Billing/dispatch/billing.events.json (excerpt)"
{
  "events": [
    {
      "name": "invoices.issued",
      "version": 1,
      "channel": "invoices.events",
      "key": "orderId",
      "compatibility": "full",
      "schema": {
        "type": "object",
        "required": ["invoiceId", "orderId", "total"],
        ...
      }
    },
    {
      "name": "orders.placed",
      "version": 1,
      "channel": "orders.events",
      "compatibility": "full",
      "publish": false,
      "from": "orders",
      "schema": {
        "type": "object",
        "required": ["orderId", "total"],
        ...
      }
    }
  ]
}
```

`pso validate` and `pso dispatch:validate` check the declarations across the workspace. For example, a consume-only event whose `from` service doesn't publish it is `PSO_DISPATCH_016`, and `pso dev` refuses to start until it is fixed. The `schema` is enforced on both sides. Publishing an invalid payload throws `PSO_DISPATCH_SCHEMA`, and a received message that doesn't match goes to the dead-letter channel ([event declarations](/dispatch/contracts)).

## 3. Publish

Inject `IPsoDispatch` and publish a declared event by name. The payload is serialized with camelCase names:

```csharp title="src/Billing/Services/InvoiceService.cs (excerpt)"
using Pso.Dispatch;

public sealed class InvoiceService(IPsoDispatch dispatch)
{
    public async Task Issue(Guid invoiceId, Guid orderId, decimal total,
        CancellationToken ct)
    {
        // ... the invoice is saved first ...
        await dispatch.PublishAsync("invoices.issued",
            new { invoiceId = invoiceId.ToString(), orderId = orderId.ToString(), total },
            ct: ct);
    }
}
```

`PublishAsync` returns once the broker acknowledged the message. Every failure is a `DispatchException` with a `Code`:

| Code | Cause |
|---|---|
| `PSO_DISPATCH_UNKNOWN_EVENT` | the event isn't declared in this service |
| `PSO_DISPATCH_NOT_PUBLISHER` | it is declared `publish: false` here |
| `PSO_DISPATCH_SCHEMA` | the payload violates the declared schema |
| `PSO_DISPATCH_ENVELOPE_TOO_LARGE` | the envelope is over 1 MiB |
| `PSO_DISPATCH_PUBLISH_FAILED` | the broker didn't accept it |

`IPsoDispatch` is registered only when Dispatch is enabled. With Dispatch off, a class that requires it can't be constructed, so a class that may run without Dispatch should take it as an optional dependency.

### Transactional outbox

Publishing after `SaveChangesAsync` can lose the event if the process dies in between. Publishing before can announce a change that was never committed. The outbox avoids both: the event is written to `pso_outbox` by the **same** `SaveChangesAsync` as your data, and a relay publishes it after the commit. The generated service is already prepared. `m.AddPsoOutbox()` is in the model, `pso_outbox` is in `InitialCreate`, and `pso.AddPsoDatabase<BillingDbContext>()` registers `IPsoOutbox`.

```csharp title="src/Billing/Services/InvoiceService.cs (with the outbox)"
using Pso.EntityFrameworkCore;

public sealed class InvoiceService(BillingDbContext db, IPsoOutbox outbox)
{
    public async Task Issue(Invoice invoice, Guid orderId, CancellationToken ct)
    {
        db.Invoices.Add(invoice);
        outbox.Add("invoices.issued", new
        {
            invoiceId = invoice.Id.ToString(),
            orderId = orderId.ToString(),
            total = invoice.Total,
        });
        await db.SaveChangesAsync(ct);   // the invoice and the event, in one transaction
    }
}
```

`outbox.Add` validates the event exactly as `PublishAsync` does, and it returns the event id. It needs Dispatch enabled; otherwise it throws `PSO_DISPATCH_DISABLED` and nothing is saved. Set `PSO_DISPATCH_OUTBOX_ENABLED=true` to run the relay in the service. It polls every second, publishes up to 50 rows per pass, and marks a row published only after the broker acknowledged it. Several instances can relay at once (`FOR UPDATE SKIP LOCKED`). Delivery is at least once with the same event id. After 20 failed attempts, a row is marked failed and is no longer retried automatically.

The kit includes an operator command that lists and replays failed rows. It is not in the generated `Program.cs`; to use it, add one line after `builder.Build()`:

```csharp title="src/Billing/Program.cs (your addition)"
var app = builder.Build();
if (await app.RunPsoOutboxCommandAsync(args) is int code)
{
    Environment.ExitCode = code;
    return;
}
```

```bash
dotnet Billing.dll pso:outbox failed --limit 100
dotnet Billing.dll pso:outbox replay --id <event id>     # or --all
```

`pso dispatch:outbox --service billing` prints the outbox steps for the service ([outbox](/dispatch/operate/outbox)).

## 4. Consume

```bash
pso make:dispatch-handler orders.placed --service billing
```

```text evidence="expected"
created src/Billing/Dispatch/OrdersPlacedHandler.cs
overwritten src/Billing/Program.cs
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

The registration is added right after `AddPso()`:

```csharp title="src/Billing/Program.cs (excerpt)"
var pso = builder.AddPso();
pso.AddHandler<Billing.Dispatch.OrdersPlacedHandler, Billing.Dispatch.OrdersPlaced>("orders.placed");
```

The generated handler is a skeleton. Its payload record has one property per declared field, in PascalCase (the JSON stays camelCase); an optional field would be nullable:

```csharp title="src/Billing/Dispatch/OrdersPlacedHandler.cs"
using Pso.Dispatch;

namespace Billing.Dispatch;

/// <summary>The payload of the event (camelCase JSON properties).</summary>
public sealed record OrdersPlaced(string OrderId, decimal Total);

/// <summary>Consumer of a PSO Dispatch event: pso.AddHandler&lt;OrdersPlacedHandler, OrdersPlaced&gt;("orders.placed") in Program.cs. Delivery is at least once: make it idempotent.</summary>
public sealed class OrdersPlacedHandler(ILogger<OrdersPlacedHandler> log) : IDispatchHandler<OrdersPlaced>
{
    public Task HandleAsync(OrdersPlaced payload, ConsumeContext context, CancellationToken ct)
    {
        log.LogInformation("handled {Event} {Id}", context.Envelope.Type, context.Envelope.Id);
        return Task.CompletedTask;
    }
}
```

Then write the handler. Each message is handled in its own DI scope, so a scoped `DbContext` works exactly as in a request:

```csharp title="src/Billing/Dispatch/OrdersPlacedHandler.cs (after your changes)"
using Billing.Data;
using Pso.Dispatch;

namespace Billing.Dispatch;

public sealed record OrdersPlaced(string OrderId, decimal Total);

public sealed class OrdersPlacedHandler(
    BillingDbContext db, ILogger<OrdersPlacedHandler> log) : IDispatchHandler<OrdersPlaced>
{
    public async Task HandleAsync(
        OrdersPlaced payload, ConsumeContext context, CancellationToken ct)
    {
        // Envelope.Id is stable across redeliveries; the runtime deduplicates on it
        log.LogInformation("order {OrderId} placed by {Source}", payload.OrderId,
            context.VerifiedSource ?? "(unverified)");
        await db.SaveChangesAsync(ct);
    }
}
```

When `HandleAsync` returns, the message is acknowledged. When it throws, the message is retried (3 attempts by default, with backoff) and then moved to `<channel>.dlq` with the reason. `AddHandler` also takes a consumer `group` (default: the service name), a `concurrency`, and `requireVerified: true`, which accepts only messages whose publisher signature verified. Use `context.VerifiedSource`, never `Envelope.Source`, for any decision that depends on who sent the message.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DISPATCH_ENABLED` | `false` | master switch (default taken from `dispatch/pso.dispatch.json` under `pso dev`) |
| `PSO_DISPATCH_PROVIDER` | none | `redis`, `rabbitmq`, `kafka`, or `memory` (in-process, tests only, refused in production) |
| `PSO_DISPATCH_REDIS_URL` / `PSO_DISPATCH_RABBITMQ_URL` / `PSO_DISPATCH_KAFKA_BROKERS` | `REDIS_URL` / `RABBITMQ_URL` / `KAFKA_BROKERS` | the broker address of the chosen provider |
| `PSO_DISPATCH_KAFKA_SSL` | `false` | TLS to Kafka |
| `PSO_DISPATCH_CONCURRENCY` | `1` | parallel handlers per consumer |
| `PSO_DISPATCH_RETRY_MAX_ATTEMPTS` / `PSO_DISPATCH_RETRY_INITIAL_DELAY_MS` | `3` / `1000` | attempts (the first one included) and the first backoff; it doubles up to 30 s |
| `PSO_DISPATCH_RETRY_MODE` / `PSO_DISPATCH_RETRY_DELAYS` | `inline` / empty | `delayed` hands retries to the broker ([native runtimes](/dispatch/native-runtimes#retries-and-delayed-redelivery)) |
| `PSO_DISPATCH_IDEMPOTENCY_STORE` | `redis` with the Redis provider, else `memory` | where processed event ids are remembered (24 h); `memory` is refused in production |
| `PSO_DISPATCH_IDEMPOTENCY_REDIS_URL` | the Redis URL | a separate Redis for the idempotency store |
| `PSO_DISPATCH_OUTBOX_ENABLED` | `false` | runs the outbox relay |
| `PSO_DISPATCH_TRUST_MODE` | `off` | `permissive` or `required`: publisher signatures ([security](/dispatch/operate/security-and-observability)) |
| `PSO_DISPATCH_SIGNING_KEY` / `PSO_DISPATCH_TRUST_KEY_<SERVICE>` | none | this service's signing key; the verification key of each publisher |
| `PSO_DISPATCH_ALLOW_UNAUTHENTICATED` | none | `true` lets production run with `TRUST_MODE=off` (insecure, for migrations) |

`PSO_DISPATCH_IDEMPOTENCY_STORE` also accepts `database`. However, `Pso.EntityFrameworkCore` registers no database store: unless you register your own `IIdempotencyStore`, the runtime falls back to the in-memory one. Use `redis` in production.

With Dispatch enabled, `/health/ready` includes a `dispatch` check on the broker connection, and `/metrics` adds `pso_dispatch_published_total`, `pso_dispatch_consumed_total`, `pso_dispatch_failed_total`, `pso_dispatch_dead_lettered_total`, `pso_dispatch_duplicates_total` and `pso_dispatch_untrusted_total`.

## Common mistakes

- Adding a field to the declaration without adding it to the record. The handler never sees it; add the property, or regenerate the handler with `--force`.
- Publishing with `PublishAsync` right after `SaveChangesAsync` where losing the event matters. Use the outbox.
- A handler that isn't idempotent. Redelivery after a crash is normal.
- Declaring the event only in the consumer. The publisher must declare it too (`PSO_DISPATCH_016`).

## Next steps

- [Testing](/backends/dotnet/testing#testing-dispatch): the real runtime on the in-memory provider
- [Dispatch reliability](/dispatch/operate/reliability)
