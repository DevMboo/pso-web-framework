---
title: Laravel and PSO Dispatch
description: Publishing and consuming PSO Dispatch events in a Laravel service - provider installation, event contracts, the transactional outbox, generated handlers, the pso:work worker and its configuration.
order: 6
keywords: [laravel, dispatch, events, outbox, pso:work, Handlers, make:dispatch-event, make:dispatch-handler, redis, rabbitmq, kafka, predis]
related: [dispatch/native-runtimes, dispatch/overview, dispatch/operate/outbox, dispatch/operate/reliability, backends/laravel/database, backends/laravel/testing, concepts/choices/outbox-or-direct-publish]
---
PSO Dispatch carries facts between services: "invoice 2026-0042 was issued" is published once, and every interested service reacts in its own time. A Laravel service uses the same contracts, envelope, signatures, retries, dead letters and idempotency as every other runtime, so a Laravel producer and a Spring, .NET, Python or Node consumer understand each other byte for byte ([Dispatch in the native runtimes](/dispatch/native-runtimes)).

PHP brings one difference. A web request lives only as long as the request, so nothing in it can wait for messages. `pso/laravel` therefore splits the work in two:

- **In the web process**, your code publishes: `Outbox::publish()` inside a database transaction (recommended), or `Dispatcher::publish()` straight to the broker.
- **In a worker process**, `php artisan pso:work` runs the consumers registered with `Handlers` and relays the outbox to the broker. It is the same image and code, started with another command.

## 1. Install a provider

```bash
pso dispatch:install redis --service billing      # or rabbitmq, kafka
```

The command adds the PHP client with an exact version (`predis/predis` 3.8.0 for Redis Streams, `php-amqplib/php-amqplib` 3.7.5 for RabbitMQ, the `rdkafka` extension of the image for Kafka), re-locks `composer.lock` and records the choice in `dispatch/pso.dispatch.json`. Dispatch stays **disabled** until an environment enables it, because a service should not need a broker before it publishes anything.

## 2. Configure it

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DISPATCH_ENABLED` | `false` | turn Dispatch on (`dispatch/pso.dispatch.json` gives the default for `pso dev` and the generated environments) |
| `PSO_DISPATCH_PROVIDER` | none | `redis`, `rabbitmq`, `kafka`, or `memory` (tests only, refused in production) |
| `PSO_DISPATCH_REDIS_URL` / `PSO_DISPATCH_RABBITMQ_URL` / `PSO_DISPATCH_KAFKA_BROKERS` | `REDIS_URL` / `RABBITMQ_URL` / `KAFKA_BROKERS` | the broker address |
| `PSO_DISPATCH_OUTBOX_ENABLED` | `false` | let `pso:work` relay the `pso_outbox` table |
| `PSO_DISPATCH_IDEMPOTENCY_STORE` | `redis` with the Redis provider, else `memory` | where processed event ids are remembered; `memory` is refused in production |
| `PSO_DISPATCH_RETRY_MAX_ATTEMPTS` / `PSO_DISPATCH_RETRY_INITIAL_DELAY_MS` | `3` / `1000` | attempts per message, first back-off |
| `PSO_DISPATCH_RETRY_MODE` / `PSO_DISPATCH_RETRY_DELAYS` | `inline` / empty | `delayed` hands retries to the broker ([reliability](/dispatch/operate/reliability)) |
| `PSO_DISPATCH_TRUST_MODE`, `PSO_DISPATCH_SIGNING_KEY`, `PSO_DISPATCH_TRUST_KEY_<SERVICE>` | `off` | publisher signatures; production requires them unless `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true` |

All of them are checked at boot with the rest of the [configuration](/backends/laravel/configuration). In containers, a service whose environment sets `PSO_DISPATCH_ENABLED=true` also gets a `billing-worker` container that runs `php artisan pso:work`. Under `pso dev` no worker is started for you: run it in a second terminal from `services/billing`.

## 3. Declare the event

Every event a service publishes or consumes is declared in `dispatch/<service>.events.json`, with a JSON schema for its payload. The generator writes the declaration:

```bash
pso make:dispatch-event invoice.issued --service billing \
  --fields "invoiceId:string,orderId:string,total:number" --key invoiceId
```

```json title="dispatch/billing.events.json"
{
  "events": [
    {
      "name": "invoice.issued",
      "version": 1,
      "channel": "invoice.events",
      "key": "invoiceId",
      "compatibility": "full",
      "schema": {
        "type": "object",
        "required": [
          "invoiceId",
          "orderId",
          "total"
        ],
        "properties": {
          "invoiceId": {
            "type": "string"
          },
          "orderId": {
            "type": "string"
          },
          "total": {
            "type": "number"
          }
        }
      }
    }
  ]
}
```

The publisher checks every payload against this schema before it leaves (`PSO_DISPATCH_SCHEMA`), and so does every consumer on arrival. Publishing an event that is not declared fails with `PSO_DISPATCH_UNKNOWN_EVENT`. A published contract is never edited in place: a change is the next `--version`. Then `pso dispatch:lock` records the contract.

## 4. Publish through the outbox

The outbox is the safe default. `Outbox::publish()` writes the event into the `pso_outbox` table **in the current database transaction**, so the invoice and its event commit or roll back together. `pso:work` publishes the row after the commit, and marks it published only once the broker has acknowledged it. The table comes with the package migrations ([database](/backends/laravel/database#migrations)).

```php title="app/Services/InvoiceService.php"
<?php

namespace App\Services;

use App\Models\Invoice;
use Illuminate\Support\Facades\DB;
use Pso\Laravel\Outbox;

class InvoiceService
{
    public function __construct(private readonly Outbox $outbox)
    {
    }

    public function issue(string $orderId, string $total): Invoice
    {
        return DB::transaction(function () use ($orderId, $total): Invoice {
            $invoice = Invoice::query()
                ->create(['order_id' => $orderId, 'total' => $total]);
            // stored in the same transaction; pso:work sends it after the commit
            $this->outbox->publish('invoice.issued', [
                'invoiceId' => $invoice->id,
                'orderId' => $orderId,
                'total' => (float) $total, // the schema says number
            ]);
            return $invoice;
        });
    }
}
```

`publish()` outside `DB::transaction()` throws `PSO_DISPATCH_OUTBOX_TRANSACTION`: an outbox event without the data's transaction would lose its point. The relay locks rows with `FOR UPDATE SKIP LOCKED` on PostgreSQL, so several workers can relay safely. A row that fails 20 times is marked failed:

```bash
php artisan pso:outbox-failed                 # id, channel, attempts, error class, when
php artisan pso:outbox-replay <event-id>      # or --all, once the cause is fixed
```

Delivery is **at least once**. A crash between the broker's acknowledgement and the row update publishes the same event id again, which consumers deduplicate.

**Direct publishing.** `app(\Pso\Dispatch\Dispatcher::class)->publish('invoice.issued', $payload)` sends at once and returns a `PublishResult`. Use it only for events that may be lost when the broker is down ([outbox or direct publish?](/concepts/choices/outbox-or-direct-publish)). With Dispatch disabled, resolving the dispatcher throws `PSO_DISPATCH_DISABLED`.

## 5. Consume an event

The consuming service declares the event as consume-only, naming its publisher, then generates the handler:

```bash
pso make:dispatch-event invoice.issued --consume-only --service shipping \
  --fields "invoiceId:string,orderId:string,total:number" --key invoiceId
pso make:dispatch-handler invoice.issued --service shipping --group shipping
```

```text evidence="expected"
created app/Dispatch/InvoiceIssuedHandler.php
overwritten app/Providers/AppServiceProvider.php
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

`--from` defaults to the only workspace service that publishes the event (here `billing`). A message whose envelope names any other source is refused when publisher trust is on. The handler is registered in the provider's `boot()`:

```php title="app/Providers/AppServiceProvider.php"
...
    /** PSO Dispatch consumers are registered here: $this->app->make(\Pso\Laravel\Handlers::class)->on('orders.placed', ReserveStock::class); */
    public function boot(): void
    {
        $this->app->make(\Pso\Laravel\Handlers::class)->on('invoice.issued', \App\Dispatch\InvoiceIssuedHandler::class, 'shipping');
    }
}
```

Fill in the generated class. It is resolved from the container for each message, so constructor injection works as in a controller. The payload is the decoded JSON object, and `ConsumeContext` carries the `envelope` (id, type, version, correlation id), the `attempt`, the `group` and `verifiedSource`, which is set only when the publisher's signature verified:

```php title="app/Dispatch/InvoiceIssuedHandler.php"
<?php

namespace App\Dispatch;

use App\Models\Shipment;
use Pso\Dispatch\ConsumeContext;

/** Prepares the shipment of an invoiced order. Delivery is at least once: idempotent. */
class InvoiceIssuedHandler
{
    public function handle(object $payload, ConsumeContext $ctx): void
    {
        // the order id is unique in shipments: a redelivered event finds its row
        Shipment::query()->firstOrCreate(
            ['order_id' => $payload->orderId],
            ['invoice_id' => $payload->invoiceId, 'status' => 'pending'],
        );
    }
}
```

When the method returns, the message is acknowledged and its id remembered for the group, so a duplicate is skipped. When it throws, it is retried with back-off and then dead-lettered. Consumers run only in `pso:work`, never in a web request.

## 6. Run and check

```bash
php artisan pso:work                 # consumers + outbox relay; Ctrl+C stops it
php artisan pso:work --no-consumers  # relay only
php artisan pso:work --once          # one relay pass and one poll, then exit
pso dispatch:validate                # contracts and handlers, statically
```

```text evidence="expected"
INFO    PSO_DISPATCH_UNLOCKED billing (dispatch/billing.events.json)
        invoice.issued v1 is not locked yet
        fix: Run `pso dispatch:lock` to record its contract
...
valid. Static validation only: event delivery is verified by running the service against a broker.
```

On `SIGTERM` the worker takes no new deliveries, finishes the message in progress and exits; whatever was not acknowledged is redelivered by the broker. `php artisan pso:dispatch-backlog` shows consumer lag and dead-letter depth, which the worker also samples into `/metrics`.

## Common mistakes

| Symptom | Cause and fix |
|---|---|
| events are published but nobody reacts | no `pso:work` is running; under `pso dev` start it yourself, in containers check `PSO_DISPATCH_ENABLED` so the `-worker` container exists |
| `pso:work` exits with "Dispatch is disabled" | `PSO_DISPATCH_ENABLED` is not `true` in that environment |
| outbox rows stay pending | `PSO_DISPATCH_OUTBOX_ENABLED=true` is missing, or `pso:work` runs with `--no-relay` |
| `PSO_DISPATCH_OUTBOX_TRANSACTION` | `Outbox::publish()` was called outside `DB::transaction()` |
| `PSO_DISPATCH_SCHEMA` on publish | the payload does not match the declared schema (a decimal sent as a string where `number` is declared, for example) |
| a consumer runs twice for one event | expected under at-least-once delivery; make the handler idempotent |
| `memory forgets processed events on restart` at boot in production | set `PSO_DISPATCH_IDEMPOTENCY_STORE=redis` |
