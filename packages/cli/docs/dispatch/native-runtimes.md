---
title: Dispatch in the native runtimes
description: PSO Dispatch in ASP.NET Core, Laravel, FastAPI and Django services. Installing a provider with each ecosystem's own client, the service declaration, environment defaults, handlers, the transactional outbox, and the cross-runtime interoperability that was checked.
order: 13
status: implemented
keywords: [dispatch, dotnet, laravel, fastapi, django, redis, rabbitmq, kafka, outbox, interoperability, worker]
related: [dispatch/overview, dispatch/installation, dispatch/operate/outbox, backends/runtimes]
---
> [!STATUS]
> **Implemented and verified (0.3.0).** `dispatch:install` was run for every native runtime, each service's own tests still passed afterwards, and the interoperability matrix passed 147 of 147 checks: TypeScript, Python, .NET and PHP agents publishing to and consuming from each other on Redis Streams, RabbitMQ and Kafka, with identical canonical bytes, verified signatures and forged events refused (`support/scripts/interop/dispatch-matrix.mjs`).

```bash tech="spring"
pso dispatch:install redis --service catalog        # Spring Boot: the pso-dispatch-redis-starter (see Dispatch installation)
```

```bash tech="dotnet"
pso dispatch:install redis --service billing        # ASP.NET Core: Pso.Dispatch.Redis + pso.AddRedisDispatch() in Program.cs
```

```bash tech="laravel"
pso dispatch:install rabbitmq --service inventory   # Laravel: php-amqplib/php-amqplib (exact version)
```

```bash tech="fastapi"
pso dispatch:install kafka --service intelligence   # FastAPI: pso-sdk[kafka]
```

```bash tech="django"
pso dispatch:install kafka --service reports        # Django: pso-sdk[kafka]
```

The command adds the provider's client the way the ecosystem expects it and re-locks the dependencies with the ecosystem's tool (natively, or in the pinned toolchain image). It also records the choice in **`dispatch/pso.dispatch.json`**:

```json
{ "provider": "redis", "enabled": false }
```

Dispatch stays disabled until you set `"enabled": true` there, or `PSO_DISPATCH_ENABLED=true` in an environment. The declaration becomes the **defaults** of `PSO_DISPATCH_PROVIDER` and `PSO_DISPATCH_ENABLED` for `pso dev` and for the infrastructure environments. A value an environment declares always wins. The broker address comes from the environment (`PSO_DISPATCH_REDIS_URL`, `PSO_DISPATCH_RABBITMQ_URL`, `PSO_DISPATCH_KAFKA_BROKERS`, or the variable named by its secret).

## Events and handlers

The contracts are the same `*.events.json` files every runtime uses: `dispatch/` at the service root, or `src/<Project>/dispatch/` for .NET. `pso dispatch:validate`, `dispatch:events`, `dispatch:consumers` and Studio read them, together with the handlers registered in code:

```java tech="spring"
@PsoEventHandler(value = "orders.placed", group = "catalog")
public void reserve(OrderPlaced event) { /* acknowledged when the method returns */ }
```

```csharp tech="dotnet"
pso.AddHandler<ReserveStock, OrderPlaced>("orders.placed", "billing");
```

```php tech="laravel"
app(Handlers::class)->on('orders.placed', ReserveStock::class, 'inventory');
```

```python tech="fastapi"
@pso.handler("orders.placed", group="intelligence")
```

```python tech="django"
@handler("orders.placed", group="reports")
```

Laravel and Django serve requests in short-lived workers. Their consumers and the outbox relay run in a separate long-running process of the same image (`php artisan pso:work`, `python manage.py pso_worker`). The generated container topology adds it as `<service>-worker` whenever Dispatch is enabled for the service.

## Retries and delayed redelivery

Retries follow the same rules in every runtime ([Reliability](/dispatch/operate/reliability)). By default they run in-process, and the message stays unacknowledged while they do. Broker-side delayed redelivery is opt-in with two environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DISPATCH_RETRY_MODE` | `inline` | `delayed` hands a failed message to the broker for its next attempt, and the consumer moves on |
| `PSO_DISPATCH_RETRY_DELAYS` | empty | `5s,30s,5m`: delays after attempt 1, 2, ... (the last one repeats). Empty means the backoff numbers. Used by the delayed mode only |

The same values in code: `DispatchSettings.RetryMode` / `RetryDelays` (.NET), `retryMode` / `retryDelays` in the `dispatch` settings (Laravel), and `retry_mode` / `retry_delays` on `DispatchSettings` (FastAPI and Django). The existing max-attempts setting still counts every attempt, the first one included. The policy applies to the whole service; per-consumer policies exist only in TypeScript.

The retry queues, topics and streams have the same names in every runtime, and a scheduled retry carries the same headers. A consumer group can therefore move from one runtime to another with retries still pending. Two runtime-specific details:

- The Laravel worker (`pso:work`) moves due Redis retries inside its loop. With the delayed mode its blocking read waits at most 250 ms.
- The Laravel Kafka client has no seek, so a retry that is not yet due is held in memory with its partition paused, and its offset is not committed until it has been handled. It has no admin API either, so the retry topics are created through the broker's `auto.create.topics.enable`. Create them in advance where that is off: `<channel>.<group>.retry-<ms>ms`.

## Transactional outbox

Every SDK writes events to the `pso_outbox` table in the same transaction as the business data, and a relay publishes them after commit. The table is the same in every runtime, and its timestamps are `timestamp without time zone` holding UTC. The .NET SDK maps its `DateTime` values to that type explicitly, because Npgsql refuses a UTC `DateTime` for it. The other SDKs write UTC wall-clock values. `pso dispatch:outbox --service <name>` explains the one step each runtime needs: an EF Core migration, the Laravel or Django migration that ships with the package, or an Alembic revision.

## What can go wrong

| You see | Cause and fix |
|---|---|
| `already has the redis client` | a service uses one provider. Run `pso dispatch:remove --service <name>` first |
| `PSO_DISPATCH_007` on a handler | the handler names an event that no `*.events.json` of the service declares |
| the lock file could not be updated | neither the tool nor Docker was available. `pso build --service <name>` updates it later, and `pso doctor` shows what is missing |
| no consumer runs in a Laravel or Django service | the consumers live in the worker process (`pso:work` / `pso_worker`). Check that Dispatch is enabled for the environment, so the topology adds `<service>-worker` |
