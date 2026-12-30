---
title: Publish and consume an event
description: Publish an event from an orchestrator action, consume it over Redis Streams in the orchestrator and in a backend service (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django), and watch acknowledgement, retries and the dead-letter channel happen, with a failing handler on purpose.
order: 5
keywords: [tutorial, dispatch, producer, consumer, redis, retry, dead letter, acknowledgement, consumer group, spring boot, asp.net core, laravel, fastapi, django, make:dispatch-event, make:dispatch-handler]
related: [dispatch/events-and-consumers, dispatch/contracts, dispatch/installation, dispatch/operate/reliability, dispatch/native-runtimes, dispatch/walkthrough, dispatch/operate/diagnostics]
---

Use Dispatch when the publisher can finish its request before another service completes its work. A broker acknowledgement means
the transport accepted the event. It does not mean a consumer finished its handler. When the caller needs the answer, use
synchronous HTTP instead ([HTTP or Dispatch?](/concepts/choices/http-or-dispatch)).

In this tutorial you build one small flow. `POST /orders` on an orchestrator **publishes** `orders.placed`. A **consumer** in the
same orchestrator handles it and publishes `orders.confirmed`. Then you make the handler fail on purpose, to see retries and the
dead-letter channel. Last, a service in **your backend** consumes the same event in its own consumer group. Pick the backend with
the selector at the top of the page. Steps 1 to 7 are the same for every backend. They use the
[PSO orchestrator](/orchestrator/pso/overview) (`--runtime pso`). In a NestJS or Fastify one the commands, the events and the consumers are
the same; only the controller of step 2 is [written differently](/orchestrator/controllers).

```architecture title="What you will build"
client (client) # curl with a development token
  gw, the orchestrator, a local process (orchestrator) # POST /orders | publishes orders.placed; its consumer publishes orders.confirmed
    Redis 7 (broker) # XADD | one stream per channel: orders.placed, orders.confirmed, orders.placed.dlq
      consumer group gw (orchestrator) # XREADGROUP | OrderPlacedConsumer, steps 3 to 7
      consumer group billing (service) # XREADGROUP | OrdersPlacedHandler in your backend, step 8
```

Every consumer group receives its own copy of each event. Inside one group, each event goes to one instance only. So `gw` and
`billing` both see `orders.placed`, and two replicas of `billing` never handle the same event twice concurrently.

| Checkpoint | What you should know before moving on |
|---|---|
| After step 4 | the contract is valid and locked, and nothing has touched the broker yet |
| After step 6 | `publish` answered before the consumer ran; the consumer acknowledged only after it finished |
| After step 7 | a failing handler is retried 3 times, then its event goes to `orders.placed.dlq` and is acknowledged |
| After step 8 | your backend declares the same event as consume-only, and `pso dispatch:consumers` lists both groups |

The orchestrator part of this tutorial was run end to end against a real Redis 7 by `docs-event-driven.test.ts`. The backend part
was generated with the CLI for each backend, and real delivery between every pair of runtimes was checked over Redis by the
framework's interoperability matrix. The output marked *Verified* comes from those runs.

## Prerequisites

You need Node 24 or newer, Docker (for Redis) and the `pso` CLI. The orchestrator runs alone, as a local process, so the broker is
the only moving part. An application started with `pso infra:init` and `pso docker:up` ([Build your first
application](/tutorials/first-application)) adds Dispatch with the same commands and files.

```bash
pso create workspace lab
cd lab
pso create orchestrator gw --runtime pso --template empty
pso idp:dev init --issuer https://shop.local --audience shop-api
```

`create orchestrator` writes the official modular structure (`src/.app/`, `src/modules/`, `src/shared/`). `--template empty`
leaves out the Product CRUD. `idp:dev init` is the development identity provider: it generates a signing key on this machine
(`idp/keys/<kid>.private.pem`, git-ignored) and its public key, and `pso idp:dev token` signs development tokens with it. It is
refused in production.

## 1. Install the provider

```bash
pso dispatch:install redis --service gw
```

```text evidence="verified"
package.json: + @pso/dispatch
package.json: + ioredis
pso.config.json: dispatch.provider = redis (enabled stays false; secrets are ${env:...} references)
src/dispatch/: modules go here, each with an EVENTS.pso.ts
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
Next: declare your events, then set pso.dispatch.enabled=true (and the broker URL) to activate. See /docs/dispatch/overview.
```

Dispatch stays **disabled** until you enable it, and PSO never starts the broker. Run `npm install` in `gw/` to fetch the two new
dependencies.

| Line | What it means |
|---|---|
| `@pso/dispatch` | the Dispatch runtime: `defineEvents`, `@DispatchConsumer`, the injectable `Dispatch` |
| `ioredis` | the Redis client the provider uses; RabbitMQ and Kafka install their own client instead |
| `pso.config.json` | records the provider; the broker address stays a `${env:...}` reference, never a value in the file |
| `.infra/dispatch/redis.compose.yml` | a Redis for your machine. You start it yourself in step 5 |

## 2. The producer: an action that publishes

A module, a controller and a guarded route, with the generators that keep the three consistent ([routes](/orchestrator/routes)):

```bash
pso make:module orders --service gw
pso make:controller orders --service gw
pso make:route orders place --method POST --path / --guard jwt --scopes orders:write --service gw
```

Replace the generated action body so it publishes. `Dispatch` is built in like `Upstream`: inject it by constructor type, without
listing it in `providers`.

```typescript title="gw/src/modules/orders/controllers/orders.controller.ts"
import { Controller, RestController, Post, Body, HttpError } from "@pso/http";
import { Dispatch } from "@pso/dispatch";

@Controller()
@RestController("/orders")
export class OrdersController {
  constructor(private readonly dispatch: Dispatch) {}

  @Post("/")
  async place(@Body() body: { orderId?: string; fail?: boolean }) {
    if (typeof body?.orderId !== "string" || body.orderId === "") throw new HttpError(400, "orderId is required");
    const result = await this.dispatch.publish("orders.placed", { orderId: body.orderId, ...(body.fail === true ? { fail: true } : {}) });
    return { accepted: true, eventId: result.id };
  }
}
```

Read it line by line:

- The `if` refuses a body without `orderId` with `400` **before** anything is published. An invalid request never reaches the broker.
- `publish("orders.placed", ...)` checks the payload against the declared schema, wraps it in the standard envelope and writes it to
  Redis (`XADD`). It resolves when Redis acknowledged the write, so the action answers as soon as that happens. It never waits for a
  consumer.
- `result.id` is the event id. Consumers deduplicate on it, and the logs and the dead-letter channel show it.

## 3. The contract and the consumer

Dispatch declarations live in `src/dispatch/<module>/` of the orchestrator, next to `.app/` and `modules/`. This is where
`pso make:dispatch-event` and `make:dispatch-handler` write. Create `gw/src/dispatch/orders/` with three files:

```tree title="What you add under gw/src/dispatch/"
gw/src/dispatch/orders/
  EVENTS.pso.ts  # manual: declares the events and lists the consumers
  schemas/order-placed.schema.ts  # manual: the payload contract of orders.placed
  orders.consumer.ts  # manual: the handler of orders.placed
```

```typescript title="gw/src/dispatch/orders/EVENTS.pso.ts"
import { defineEvents } from "@pso/dispatch";
import { OrderPlacedConsumer } from "./orders.consumer";

export default defineEvents({
  events: [
    { name: "orders.placed", version: 1, channel: "orders.placed", schema: "schemas/order-placed.schema.ts", key: "orderId" },
    { name: "orders.confirmed", version: 1, channel: "orders.confirmed", key: "orderId" },
  ],
  consumers: [OrderPlacedConsumer],
});
```

| Field | In this tutorial | What it decides |
|---|---|---|
| `name` | `orders.placed` | the event type; publishers and consumers in every runtime refer to it by this name |
| `version` | `1` | the contract version. A changed schema gets a new version, never a change under the same one |
| `channel` | `orders.placed` | the Redis stream (the RabbitMQ exchange, or the Kafka topic) |
| `schema` | `schemas/order-placed.schema.ts` | the payload contract, checked on publish and on consume |
| `key` | `orderId` | the payload field that identifies the entity; events of one order stay together |
| `consumers` | `[OrderPlacedConsumer]` | the classes started with the orchestrator. A class not listed here never runs (`PSO_DISPATCH_008`) |

```typescript title="gw/src/dispatch/orders/schemas/order-placed.schema.ts"
export default { type: "object", required: ["orderId"], properties: { orderId: { type: "string" }, fail: { type: "boolean" } } };
```

```typescript title="gw/src/dispatch/orders/orders.consumer.ts"
import { Dispatch, DispatchConsumer } from "@pso/dispatch";

@DispatchConsumer("orders.placed")
export class OrderPlacedConsumer {
  constructor(private readonly dispatch: Dispatch) {}

  async handle(payload: { orderId: string; fail?: boolean }) {
    if (payload.fail) throw new Error("payment provider unavailable");
    await this.dispatch.publish("orders.confirmed", { orderId: payload.orderId });
  }
}
```

`@DispatchConsumer("orders.placed")` subscribes `handle` with the consumer group named after the project, `gw`. A normal return
means success: the message is acknowledged. A thrown error means failure: the message is retried. The `fail` flag exists only so
that you can make the handler fail on demand in step 7.

## 4. Validate and lock the contract

```bash
pso dispatch:validate
pso dispatch:lock
pso validate
```

```text evidence="verified"
INFO    PSO_DISPATCH_UNLOCKED gw (src/dispatch/orders/EVENTS.pso.ts)
        orders.placed v1 is not locked yet
        fix: Run `pso dispatch:lock` to record its contract
```

The first command prints that `INFO` line, which does not fail validation, followed by `valid. Static validation only: event
delivery is verified by running the service against a broker.` The lock records the contract in `pso.dispatch.lock.json`. Commit
it: from now on a changed schema under the same name and version is rejected ([checking Dispatch](/dispatch/operate/diagnostics)).

## 5. Start Redis and the orchestrator

```bash
docker compose -f .infra/dispatch/redis.compose.yml up -d
```

Add to `gw/.env`. The key file name is the one `pso idp:dev init` printed:

```ini title="gw/.env"
PSO_JWT_ISSUER=https://shop.local
PSO_JWT_AUDIENCE=shop-api
PSO_JWT_PUBLIC_KEY_FILE=../idp/keys/<kid>.public.pem
PSO_JWT_ALGORITHMS=ES256
PSO_WORKSPACE=../pso.workspace.json
PSO_DISPATCH_ENABLED=true
REDIS_URL=redis://127.0.0.1:6379
```

```bash
cd gw
npm run dev
```

Check the connection without starting anything else: `pso dispatch:doctor` answers `UP` when Redis answers ([what the answers
mean](/dispatch/operate/diagnostics)).

## 6. Publish an event

```bash
TOKEN=$(pso idp:dev token --scopes orders:write --audience shop-api)
curl -i -X POST http://127.0.0.1:3000/orders -H "authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{"orderId":"o-100"}'
```

The orchestrator runs on plain HTTP here, so Windows `curl.exe` needs no extra option. Behind the TLS edge of a full application it
needs `--ssl-no-revoke` ([first application](/tutorials/first-application)).

```json evidence="verified"
{"accepted":true,"eventId":"c6568cf7-2d50-41ab-89e5-dc3d70f1b664"}
```

The status is `201` and the body carries the id of the published event (yours differs). What happened, in order:

```flow title="The life of one orders.placed event"
[Publish] POST /orders | token and orders:write checked -> place() -> Dispatch.publish | schema checked, envelope written with XADD -> 201 | the consumer may not have run yet # publishing and handling are independent
[Consume] group gw reads it | XREADGROUP -> handle(payload) -> publish orders.confirmed -> XACK | only now acknowledged
```

1. The orchestrator verified the token and the `orders:write` scope, and ran `place`.
2. `Dispatch.publish` wrote the event, wrapped in the standard envelope, to the Redis stream `orders.placed`.
3. The consumer group `gw` read it and called `handle`, which published `orders.confirmed`.
4. Only then was the message **acknowledged**.

Look at what the consumer produced:

```bash
docker compose -f .infra/dispatch/redis.compose.yml exec redis redis-cli XRANGE orders.confirmed - +
```

```json evidence="verified"
{"envelopeVersion":1,"id":"b77e95fe-b89d-44e2-ba95-829fb883ec31","type":"orders.confirmed","version":1,"source":"gw","occurredAt":"2026-11-25T05:18:33.326Z","correlationId":"b42a1458-c146-4841-a57b-b91c50a107e6","contentType":"application/json","payload":{"orderId":"o-100"}}
```

This is the value of the `envelope` field of the stream entry. Every runtime writes and reads this same envelope:

| Field | Value above | Meaning |
|---|---|---|
| `envelopeVersion` | `1` | the version of the envelope format itself |
| `id` | `b77e95fe-...` | the event id: the key for deduplication, logs and replays |
| `type`, `version` | `orders.confirmed`, `1` | the declared event and the contract version it follows |
| `source` | `gw` | the publishing project. Never authorize on it; trust is checked with signatures ([security](/dispatch/operate/security-and-observability)) |
| `occurredAt` | an ISO-8601 instant in UTC | when the event was published |
| `correlationId` | the id of the HTTP request | the same id as in the logs of the request that caused it |
| `payload` | `{"orderId":"o-100"}` | the data, checked against the schema |

And the consumer group has nothing left to do:

```bash
docker compose -f .infra/dispatch/redis.compose.yml exec redis redis-cli XINFO GROUPS orders.placed
```

```json evidence="verified"
{"name":"gw","consumers":1,"pending":0,"last-delivered-id":"1795583913322-0","entries-read":1,"lag":0}
```

(Shown as JSON for readability; `redis-cli` prints the same pairs as a list.) `pending 0` and `lag 0` mean the message was
acknowledged: the consumer finished before the broker was told so.

An invalid request never reaches the broker: `{}` answers `400` (`orderId is required`), and the stream `orders.placed` still has
one entry. The test checks both.

## 7. Make the handler fail

```bash
curl -s -X POST http://127.0.0.1:3000/orders -H "authorization: Bearer $TOKEN" -H "content-type: application/json" -d '{"orderId":"o-fail","fail":true}'
```

The publish succeeds (`201`), because publishing and handling are independent. The orchestrator terminal shows the handler failing
and being retried in-process, while the message stays **unacknowledged**:

```text evidence="verified"
2026-11-25 05:18:34.846 WARN  consumer failed  event=orders.placed id=fcbc689d-1641-4e38-ab23-a25d2b7dde1f attempt=1 error=Error
2026-11-25 05:18:35.059 WARN  consumer failed  event=orders.placed id=fcbc689d-1641-4e38-ab23-a25d2b7dde1f attempt=2 error=Error
2026-11-25 05:18:35.466 WARN  consumer failed  event=orders.placed id=fcbc689d-1641-4e38-ab23-a25d2b7dde1f attempt=3 error=Error
```

The run used `PSO_CFG_dispatch__retry__initialDelay=200ms` and `maxDelay=400ms` to keep the gaps short. The defaults are 3
attempts, 1 s initial delay and 30 s maximum. The log names the event type, the id and the attempt. It shows the error class, not
the message, because messages can contain secrets.

After the third attempt, the original message is moved to `orders.placed.dlq`, with headers that say why, and only then
acknowledged:

```flow title="A handler that keeps failing"
[Retry] attempt 1 throws -> wait 1 s | doubles each time, at most 30 s -> attempt 2 throws -> attempt 3 throws
-> copy to orders.placed.dlq | h:x-pso-reason, h:x-pso-attempts -> XACK the original # nothing is replayed automatically
```

```bash
docker compose -f .infra/dispatch/redis.compose.yml exec redis redis-cli XRANGE orders.placed.dlq - +
```

The entry's fields include `h:x-pso-reason` = `handler-failed:Error` and `h:x-pso-attempts` = `3`; the test checks both values.
`orders.confirmed` still has one entry, because a failed handler publishes nothing.

## 8. Consume it in your backend

A backend service reacts to the same `orders.placed` in its own consumer group. Here it is called `billing`. It declares the event
as **consume-only**, naming the publisher with `--from gw`, so `pso dispatch:validate` can check that both sides agree on the
contract.

### Create the service and its consumer

```bash tech="spring"
pso create service billing --template empty
pso dispatch:install redis --service billing
pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields "orderId:string,fail?:boolean" --key orderId
pso make:dispatch-handler orders.placed --service billing
```

```bash tech="dotnet"
pso create service billing --runtime dotnet --template empty
pso dispatch:install redis --service billing
pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields "orderId:string,fail?:boolean" --key orderId
pso make:dispatch-handler orders.placed --service billing
```

```bash tech="laravel"
pso create service billing --runtime laravel --template empty
pso dispatch:install redis --service billing
pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields "orderId:string,fail?:boolean" --key orderId
pso make:dispatch-handler orders.placed --service billing
```

```bash tech="fastapi"
pso create service billing --runtime fastapi --template empty
pso dispatch:install redis --service billing
pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields "orderId:string,fail?:boolean" --key orderId
pso make:dispatch-handler orders.placed --service billing
```

```bash tech="django"
pso create service billing --runtime django --template empty
pso dispatch:install redis --service billing
pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields "orderId:string,fail?:boolean" --key orderId
pso make:app billing --service billing     # an empty Django service has no application for handlers.py yet
pso make:dispatch-handler orders.placed --service billing
```

The options of `make:dispatch-event` say:

| Option | Meaning |
|---|---|
| `--consume-only` | this service receives the event and never publishes it (`"publish": false`) |
| `--from gw` | the publisher; `dispatch:validate` compares this declaration with the one in `gw` |
| `--channel orders.placed` | the same stream as the publisher. Without it, the channel would default to `orders.events` |
| `--fields "orderId:string,fail?:boolean"` | the schema; `?` makes a field optional |
| `--key orderId` | the same key as the publisher |

The output, from the run made for this page:

```text tech="spring" evidence="verified"
$ pso dispatch:install redis --service billing
pom.xml: + pso-dispatch-redis-starter
application.yml: pso.dispatch.provider = redis (enabled stays false)
application.yml: + pso.dispatch.redis (values come from environment variables)
pom.xml: + pso-dispatch-test (test scope: the in-process adapter for this service's tests)
application-test.yml: pso.dispatch.provider = memory (the tests of this service run without a broker)
src/main/resources/dispatch/billing.events.json: the (empty) event declarations
Next: declare your events, then set pso.dispatch.enabled=true (and the broker URL) to activate. See /docs/dispatch/overview.

$ pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields orderId:string,fail?:boolean --key orderId
updated    src/main/resources/dispatch/billing.events.json
created    src/main/java/com/pso/billing/application/event/OrdersPlacedEvent.java

$ pso make:dispatch-handler orders.placed --service billing
created    src/main/java/com/pso/billing/application/event/OrdersPlacedHandler.java

next: implement OrdersPlacedHandler.on, then `pso dispatch:validate` and `pso dispatch:consumers`
```

```text tech="dotnet" evidence="verified"
$ pso dispatch:install redis --service billing
src/Billing/Billing.csproj: + Pso.Dispatch.Redis (version from Directory.Packages.props)
src/Billing/Program.cs: pso.AddRedisDispatch()
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
packages.lock.json: re-locked (toolchain image mcr.microsoft.com/dotnet/sdk:10.0.404-noble)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields orderId:string,fail?:boolean --key orderId
overwritten src/Billing/dispatch/billing.events.json

$ pso make:dispatch-handler orders.placed --service billing
created src/Billing/Dispatch/OrdersPlacedHandler.cs
overwritten src/Billing/Program.cs
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

```text tech="laravel" evidence="verified"
$ pso dispatch:install redis --service billing
composer.json: + predis/predis 3.8.2
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
composer.lock: re-locked (toolchain image pso-toolchain-php:c47ad8ca9f28e5bc)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields orderId:string,fail?:boolean --key orderId
overwritten dispatch/billing.events.json

$ pso make:dispatch-handler orders.placed --service billing
created app/Dispatch/OrdersPlacedHandler.php
overwritten app/Providers/AppServiceProvider.php
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

```text tech="fastapi" evidence="verified"
$ pso dispatch:install redis --service billing
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields orderId:string,fail?:boolean --key orderId
overwritten dispatch/billing.events.json

$ pso make:dispatch-handler orders.placed --service billing
created app/dispatch/orders_placed.py
overwritten app/main.py
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

```text tech="django" evidence="verified"
$ pso dispatch:install redis --service billing
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso make:dispatch-event orders.placed --service billing --consume-only --from gw --channel orders.placed --fields orderId:string,fail?:boolean --key orderId
overwritten dispatch/billing.events.json

$ pso make:app billing --service billing
created    billing/__init__.py
created    billing/apps.py
created    billing/migrations/__init__.py
created    billing/models.py
created    billing/tests/__init__.py
created    billing/urls.py
updated    Dockerfile
updated    config/settings.py
updated    config/urls.py

$ pso make:dispatch-handler orders.placed --service billing
created billing/handlers.py
next: implement the handler (delivery is at least once: make it idempotent), then pso dispatch:validate
```

These are the files that take part in consuming the event:

```tree tech="spring" title="services/billing (the files of the consumer)"
services/billing/
  pom.xml  # changed: pso-dispatch-redis-starter, and pso-dispatch-test for the tests
  src/main/resources/application.yml  # changed: pso.dispatch.provider = redis, enabled stays false
  src/main/resources/application-test.yml  # changed: the memory provider for the tests
  src/main/resources/dispatch/billing.events.json  # generated: the consume-only declaration
  src/main/java/com/pso/billing/application/event/
    OrdersPlacedEvent.java  # generated: the payload record
    OrdersPlacedHandler.java  # generated: the @PsoEventHandler method you implement
```

```tree tech="dotnet" title="services/billing (the files of the consumer)"
services/billing/
  dispatch/pso.dispatch.json  # generated: provider redis, enabled false
  src/Billing/
    Billing.csproj  # changed: Pso.Dispatch.Redis
    Program.cs  # changed: pso.AddRedisDispatch() and pso.AddHandler<...>("orders.placed")
    dispatch/billing.events.json  # generated: the consume-only declaration
    Dispatch/OrdersPlacedHandler.cs  # generated: the payload record and the IDispatchHandler you implement
```

```tree tech="laravel" title="services/billing (the files of the consumer)"
services/billing/
  composer.json  # changed: predis/predis
  dispatch/pso.dispatch.json  # generated: provider redis, enabled false
  dispatch/billing.events.json  # generated: the consume-only declaration
  app/Dispatch/OrdersPlacedHandler.php  # generated: the handler you implement
  app/Providers/AppServiceProvider.php  # changed: registers the handler for orders.placed
```

```tree tech="fastapi" title="services/billing (the files of the consumer)"
services/billing/
  pyproject.toml  # changed: pso-sdk[redis]
  dispatch/pso.dispatch.json  # generated: provider redis, enabled false
  dispatch/billing.events.json  # generated: the consume-only declaration
  app/dispatch/orders_placed.py  # generated: the @pso.handler function you implement
  app/main.py  # changed: imports the handler module, which registers it
```

```tree tech="django" title="services/billing (the files of the consumer)"
services/billing/
  pyproject.toml  # changed: pso-sdk[redis]
  dispatch/pso.dispatch.json  # generated: provider redis, enabled false
  dispatch/billing.events.json  # generated: the consume-only declaration
  billing/  # generated by make:app: the Django application that holds the handlers
    handlers.py  # generated: the @handler function you implement
  config/settings.py  # changed by make:app: "billing" in INSTALLED_APPS
```

### The declaration

The declaration file is the same in every backend: `src/main/resources/dispatch/billing.events.json` in Spring Boot,
`src/Billing/dispatch/billing.events.json` in ASP.NET Core and `dispatch/billing.events.json` in the others.

```json title="services/billing/.../dispatch/billing.events.json"
{
  "events": [
    {
      "name": "orders.placed",
      "version": 1,
      "channel": "orders.placed",
      "key": "orderId",
      "compatibility": "full",
      "publish": false,
      "from": "gw",
      "schema": {
        "type": "object",
        "required": [
          "orderId"
        ],
        "properties": {
          "orderId": {
            "type": "string"
          },
          "fail": {
            "type": [
              "boolean",
              "null"
            ]
          }
        }
      }
    }
  ]
}
```

`"publish": false` makes a publish of `orders.placed` from `billing` fail. `"compatibility": "full"` means that a later version must
stay readable by old and new consumers alike. An optional field (`fail?`) accepts `null` as well, because a Java `Boolean` or a C#
`bool?` serializes a missing value as `null`.

### The generated handler

This is the code the generator wrote, as it is:

```java tech="spring" title="services/billing/src/main/java/com/pso/billing/application/event/OrdersPlacedHandler.java"
package com.pso.billing.application.event;

import com.pso.dispatch.ConsumeContext;
import com.pso.dispatch.PsoEventHandler;
import org.springframework.stereotype.Component;

/**
 * Consumer of the PSO Dispatch event "orders.placed" (declared in src/main/resources/dispatch/billing.events.json): a DISTRIBUTED event that arrives through the
 * configured broker, possibly more than once and possibly from another service. Delivery is at least once: make the work
 * idempotent (ctx.envelope().id() identifies the event). An exception triggers the configured retries, then the dead letter channel.
 * It is not a Spring @EventListener: local application events are a different mechanism (`pso make:listener`).
 */
@Component
public class OrdersPlacedHandler {

    @PsoEventHandler("orders.placed")
    public void on(OrdersPlacedEvent event, ConsumeContext ctx) {
        // idempotent work; ctx.attempt() is 1 on the first try
    }
}
```

```csharp tech="dotnet" title="services/billing/src/Billing/Dispatch/OrdersPlacedHandler.cs"
using Pso.Dispatch;

namespace Billing.Dispatch;

/// <summary>The payload of the event (camelCase JSON properties).</summary>
public sealed record OrdersPlaced(string OrderId, bool? Fail);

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

```php tech="laravel" title="services/billing/app/Dispatch/OrdersPlacedHandler.php"
<?php

namespace App\Dispatch;

use Pso\Dispatch\ConsumeContext;

/**
 * Consumer of a PSO Dispatch event, run by php artisan pso:work. Register it in AppServiceProvider::boot():
 *   $this->app->make(\Pso\Laravel\Handlers::class)->on('orders.placed', OrdersPlacedHandler::class);
 * Delivery is at least once: make it idempotent.
 */
class OrdersPlacedHandler
{
    public function handle(object $payload, ConsumeContext $ctx): void
    {
    }
}
```

```python tech="fastapi" title="services/billing/app/dispatch/orders_placed.py"
"""Consumer of a PSO Dispatch event. Import this module in app/main.py; it registers itself on the application's PSO instance.
Delivery is at least once: make it idempotent."""

from pso.dispatch import ConsumeContext

from app.main import pso


@pso.handler("orders.placed")
async def on_orders_placed(payload: dict, ctx: ConsumeContext) -> None:
    pass
```

```python tech="django" title="services/billing/billing/handlers.py"
"""PSO Dispatch consumers of the billing application, run by python manage.py pso_worker. Delivery is at least once: make them idempotent."""

from pso.dispatch import ConsumeContext
from pso_django.dispatch import handler


@handler("orders.placed")
def on_orders_placed(payload: dict, ctx: ConsumeContext) -> None:
    pass
```

And this is where the generator registered it:

```java tech="spring" title="nothing to register"
// @Component makes OrdersPlacedHandler a bean; the starter finds every @PsoEventHandler method of the beans when the application starts.
```

```csharp tech="dotnet" title="services/billing/src/Billing/Program.cs (the two Dispatch lines)"
pso.AddHandler<Billing.Dispatch.OrdersPlacedHandler, Billing.Dispatch.OrdersPlaced>("orders.placed");
pso.AddRedisDispatch(); // pso:dispatch-provider (the provider of this service; settings come from PSO_DISPATCH_*)
```

```php tech="laravel" title="services/billing/app/Providers/AppServiceProvider.php"
<?php

namespace App\Providers;

use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
    }

    /** PSO Dispatch consumers are registered here: $this->app->make(\Pso\Laravel\Handlers::class)->on('orders.placed', ReserveStock::class); */
    public function boot(): void
    {
        $this->app->make(\Pso\Laravel\Handlers::class)->on('orders.placed', \App\Dispatch\OrdersPlacedHandler::class);
    }
}
```

```python tech="fastapi" title="services/billing/app/main.py (last line)"
from app.dispatch import orders_placed  # noqa: E402,F401 - registers the Dispatch consumer on the application's PSO instance
```

```python tech="django" title="services/billing/config/settings.py (after make:app)"
INSTALLED_APPS = [
    "django.contrib.contenttypes",
    "rest_framework",
    "pso_django",
    "billing",
]
```

In Django, `pso make:app` adds the new application to `INSTALLED_APPS` (and its folder to the `Dockerfile`). It matters here:
`pso dispatch:consumers` lists `billing/handlers.py` either way, but the worker imports `handlers.py` only from installed
applications. Without that line, no consumer runs.

### Implement it

The handler below does the same as the orchestrator's: it fails on demand, so you can watch the retries in your backend too.
Otherwise it records the work, with the event id and the attempt from the context.

```java tech="spring" title="services/billing/src/main/java/com/pso/billing/application/event/OrdersPlacedHandler.java"
package com.pso.billing.application.event;

import com.pso.dispatch.ConsumeContext;
import com.pso.dispatch.PsoEventHandler;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

@Component
public class OrdersPlacedHandler {

    private static final Logger log = LoggerFactory.getLogger(OrdersPlacedHandler.class);

    @PsoEventHandler("orders.placed")
    public void on(OrdersPlacedEvent event, ConsumeContext ctx) {
        if (Boolean.TRUE.equals(event.fail())) {
            throw new IllegalStateException("payment provider unavailable");   // retried, then orders.placed.dlq
        }
        log.info("invoice for order {} (event {}, attempt {})", event.orderId(), ctx.envelope().id(), ctx.attempt());
    }
}
```

```csharp tech="dotnet" title="services/billing/src/Billing/Dispatch/OrdersPlacedHandler.cs"
using Pso.Dispatch;

namespace Billing.Dispatch;

/// <summary>The payload of orders.placed, as dispatch/billing.events.json declares it (camelCase JSON properties).</summary>
public sealed record OrdersPlaced(string OrderId, bool? Fail);

public sealed class OrdersPlacedHandler(ILogger<OrdersPlacedHandler> log) : IDispatchHandler<OrdersPlaced>
{
    public Task HandleAsync(OrdersPlaced payload, ConsumeContext context, CancellationToken ct)
    {
        if (payload.Fail == true) throw new InvalidOperationException("payment provider unavailable"); // retried, then orders.placed.dlq
        log.LogInformation("invoice for order {OrderId} (event {Id}, attempt {Attempt})", payload.OrderId, context.Envelope.Id, context.Attempt);
        return Task.CompletedTask;
    }
}
```

```php tech="laravel" title="services/billing/app/Dispatch/OrdersPlacedHandler.php"
<?php

namespace App\Dispatch;

use Illuminate\Support\Facades\Log;
use Pso\Dispatch\ConsumeContext;

class OrdersPlacedHandler
{
    public function handle(object $payload, ConsumeContext $ctx): void
    {
        if ($payload->fail ?? false) {
            throw new \RuntimeException('payment provider unavailable'); // retried, then orders.placed.dlq
        }
        Log::info('invoice for order', ['orderId' => $payload->orderId, 'event' => $ctx->envelope->id, 'attempt' => $ctx->attempt]);
    }
}
```

```python tech="fastapi" title="services/billing/app/dispatch/orders_placed.py"
"""Consumer of orders.placed. Delivery is at least once: make it idempotent."""

import logging

from pso.dispatch import ConsumeContext

from app.main import pso

log = logging.getLogger(__name__)


@pso.handler("orders.placed")
async def on_orders_placed(payload: dict, ctx: ConsumeContext) -> None:
    if payload.get("fail"):
        raise RuntimeError("payment provider unavailable")  # retried, then orders.placed.dlq
    log.info("invoice for order %s (event %s, attempt %s)", payload["orderId"], ctx.envelope.id, ctx.attempt)
```

```python tech="django" title="services/billing/billing/handlers.py"
"""PSO Dispatch consumers of the billing application, run by python manage.py pso_worker."""

import logging

from pso.dispatch import ConsumeContext
from pso_django.dispatch import handler

log = logging.getLogger(__name__)


@handler("orders.placed")
def on_orders_placed(payload: dict, ctx: ConsumeContext) -> None:
    if payload.get("fail"):
        raise RuntimeError("payment provider unavailable")  # retried, then orders.placed.dlq
    log.info("invoice for order %s (event %s, attempt %s)", payload["orderId"], ctx.envelope.id, ctx.attempt)
```

The ASP.NET Core generator writes the payload record from the declaration: one property per declared field, in PascalCase, and the
optional `fail` as `bool?`. The JSON stays camelCase.

What the handler receives is the same in every backend:

| Backend | The payload | The context |
|---|---|---|
| Spring Boot | the record `OrdersPlacedEvent(String orderId, Boolean fail)` | `ctx.envelope().id()`, `ctx.attempt()` |
| ASP.NET Core | the record you declare, deserialized from camelCase JSON | `context.Envelope.Id`, `context.Attempt` |
| Laravel | an `object` (`$payload->orderId`) | `$ctx->envelope->id`, `$ctx->attempt` |
| FastAPI | a `dict` | `ctx.envelope.id`, `ctx.attempt` |
| Django | a `dict` | `ctx.envelope.id`, `ctx.attempt` |

**Idempotency.** Delivery is at least once: a crash after the work but before the acknowledgement delivers the event again, with
the same id. The handler above only logs, so a second run is harmless. A handler that writes must make the second run a no-op:
store `envelope.id` in a table with a unique constraint in the same transaction as the work, or rely on a unique business key
(one invoice per `orderId`). With the Redis provider, the idempotency store also skips ids that the group already processed, until
its retention ends. Treat it as an optimization: correctness belongs in the handler ([reliability](/dispatch/operate/reliability#idempotency)).

### Check both consumers without a broker

Studio's **Dispatch** page draws the declared topology: who publishes each event and who consumes it. It is read from the source
files, so it is there before any broker runs:

![PSO Studio Dispatch page: the event topology with gw publishing orders.placed and orders.confirmed and billing consuming orders.placed, and the providers table with redis for gw and billing, disabled and not checked](@/assets/screenshots/tutorial-dispatch.png)

*PSO Studio, Dispatch page, for this tutorial's workspace with a FastAPI `billing` service. **Check broker connections** makes a real connection attempt with the services' adapters.*

```bash
pso dispatch:validate
pso dispatch:consumers
```

`dispatch:validate` compares the consume-only declaration with the publisher's, and prints `valid.` as in step 4. `dispatch:consumers`
lists every consumer of the workspace with its group:

```text tech="spring" evidence="verified"
orders.placed                gw  OrderPlacedConsumer  group gw  (src/dispatch/orders/orders.consumer.ts)
orders.placed                billing  on  group billing  (src/main/java/com/pso/billing/application/event/OrdersPlacedHandler.java)
```

```text tech="dotnet" evidence="verified"
orders.placed                gw  OrderPlacedConsumer  group gw  (src/dispatch/orders/orders.consumer.ts)
orders.placed                billing  Billing.Dispatch.OrdersPlacedHandler  group billing  (src/Billing/Program.cs)
```

```text tech="laravel" evidence="verified"
orders.placed                gw  OrderPlacedConsumer  group gw  (src/dispatch/orders/orders.consumer.ts)
orders.placed                billing  \App\Dispatch\OrdersPlacedHandler  group billing  (app/Providers/AppServiceProvider.php)
```

```text tech="fastapi" evidence="verified"
orders.placed                gw  OrderPlacedConsumer  group gw  (src/dispatch/orders/orders.consumer.ts)
orders.placed                billing  on_orders_placed  group billing  (app/dispatch/orders_placed.py)
```

```text tech="django" evidence="verified"
orders.placed                gw  OrderPlacedConsumer  group gw  (src/dispatch/orders/orders.consumer.ts)
orders.placed                billing  on_orders_placed  group billing  (billing/handlers.py)
```

Two groups, `gw` and `billing`, so each one receives every `orders.placed`. The orchestrator's group does not change when
`billing` is added.

### Run it against the broker

Enable Dispatch for `billing` and give it the address of the Redis from step 5. Where the consumers run depends on the backend:

| Backend | Where the consumers run |
|---|---|
| Spring Boot | inside the application, started with it |
| ASP.NET Core | inside the application, as a hosted service |
| Laravel | in a worker process, `php artisan pso:work`, which also relays the outbox |
| FastAPI | inside the application, in its lifespan |
| Django | in a worker process, `python manage.py pso_worker`, which also relays the outbox |

```bash tech="spring"
export PSO_DISPATCH_ENABLED=true            # pso.dispatch.enabled
export REDIS_URL=redis://127.0.0.1:6379      # read by pso.dispatch.redis.url in application.yml
pso dev --service billing
```

```bash tech="dotnet"
export PSO_DISPATCH_ENABLED=true
export PSO_DISPATCH_REDIS_URL=redis://127.0.0.1:6379
pso dev --service billing
```

```bash tech="laravel"
export PSO_DISPATCH_ENABLED=true
export PSO_DISPATCH_REDIS_URL=redis://127.0.0.1:6379
pso dev --service billing
# in a second terminal, with the same variables: pso dev does not start the worker
cd services/billing && php artisan pso:work
```

```bash tech="fastapi"
export PSO_DISPATCH_ENABLED=true
export PSO_DISPATCH_REDIS_URL=redis://127.0.0.1:6379
pso dev --service billing
```

```bash tech="django"
export PSO_DISPATCH_ENABLED=true
export PSO_DISPATCH_REDIS_URL=redis://127.0.0.1:6379
pso dev --service billing
# in a second terminal, with the same variables: pso dev does not start the worker
cd services/billing && uv run python manage.py pso_worker
```

Instead of the environment variable, you can set `"enabled": true` in `dispatch/pso.dispatch.json` (in Spring Boot,
`pso.dispatch.enabled: true` in a profile). In container environments where Dispatch is enabled, Laravel and Django services also
get a `billing-worker` container: the same image, started with the worker command.

Now repeat the requests of steps 6 and 7. `billing` logs `invoice for order o-100` once. For `o-fail`, it fails three times, like
the orchestrator, and its copy of the event also ends in `orders.placed.dlq`. Run `XINFO GROUPS orders.placed` again: it now shows
two groups, `gw` and `billing`, each with its own `pending` and `lag`.

### Proof that every runtime reads every other

The framework's interoperability matrix publishes the same events from each runtime and consumes them in each other runtime, over
one Redis, with signed envelopes. The brokers and agents run in a private Docker network. These lines come from its run for this
page: the orchestrator's runtime (`ts`) publishing to every backend, and every backend refusing an envelope with a forged source:

```output evidence="verified"
PASS redis: ts publishes it.order-placed
PASS redis: ts -> ts it.order-placed
PASS redis: ts -> spring it.order-placed
PASS redis: ts -> dotnet it.order-placed
PASS redis: ts -> laravel it.order-placed
PASS redis: ts -> fastapi it.order-placed
PASS redis: ts -> django it.order-placed
PASS redis: spring refuses a forged source (django-agent)
PASS redis: dotnet refuses a forged source (django-agent)
PASS redis: laravel refuses a forged source (django-agent)
PASS redis: fastapi refuses a forged source (django-agent)
PASS redis: django refuses a forged source (django-agent)
```

The full run, with every producer and consumer pair, is in the evidence of this page. In that run, 89 checks passed and 2 failed:
the start-up check of the ASP.NET Core agent and its first publish, both without detail. The same agent then received every event
and published the second one. [Dispatch in the native runtimes](/dispatch/native-runtimes) describes what the matrix covers.

## What you should take from it

| Question | Answer, from the run above |
|---|---|
| when does `publish` resolve? | when Redis accepted the write, not when the consumer finished |
| when is a message acknowledged? | after the handler succeeded, or after it was moved to the dead-letter channel |
| what if the handler keeps failing? | retries with backoff, then `<channel>.dlq`; nothing is lost and nothing is replayed automatically |
| what if the process dies mid-handler? | the message is not acknowledged and is delivered again: delivery is **at least once**, so make handlers idempotent |
| who receives an event? | every consumer group once; inside a group, one instance |
| what does `pso dispatch:validate` prove? | the declarations agree with each other; it does not touch the broker |

## Variations

| You want | Do |
|---|---|
| another broker | `pso dispatch:remove --service gw`, then `pso dispatch:install rabbitmq` or `kafka` ([choosing](/concepts/choices/redis-rabbitmq-or-kafka)), and the same in each service |
| the event to follow a database commit | publish it from the service through the [transactional outbox](/tutorials/transactional-outbox) |
| durable deduplication | a unique constraint on the event id or a business key in your handler's database |
| to test a handler without a broker | the memory provider and `TestDispatch` of your backend's testing library ([Spring Boot](/backends/spring/dispatch), [ASP.NET Core](/backends/dotnet/testing), [Laravel](/backends/laravel/testing), [FastAPI](/backends/fastapi/testing), [Django](/backends/django/testing)) |
| to see all counters and a poison message | [the walkthrough](/dispatch/walkthrough) |

## What can go wrong

| What you see | Why | What to do |
|---|---|---|
| the consumer never runs | it is not listed in `consumers` of `EVENTS.pso.ts` (`PSO_DISPATCH_008`) | add the class to `consumers` |
| Django: `pso_worker` starts but `billing` never handles the event | the application is not in `INSTALLED_APPS`, so its `handlers.py` is never imported | add `"billing"` to `INSTALLED_APPS` |
| Django: `make:dispatch-handler` says `No Django application yet` | a service created with `--template empty` has no application | `pso make:app billing --service billing` (it registers the application) |
| ASP.NET Core: a field of the payload is always `null` | the record was written before the field was declared | add the property to the record (PascalCase; the JSON name stays camelCase), or regenerate the handler with `--force` |
| Laravel: `warning: the lock file could not be updated now` after `dispatch:install` | Composer could not resolve or download the client library (no network, or a registry it cannot reach) | fix the network and run `pso build --service billing`, which locks again |
| Laravel or Django: events are published but `billing` does nothing | no worker runs; `pso dev` does not start it | start `php artisan pso:work` or `python manage.py pso_worker` |
| `dispatch:validate` reports a difference between `gw` and `billing` | the consume-only schema or channel differs from the publisher's | declare it with the same `--channel`, `--fields` and `--key` |
| `.dlq` channels grow and nobody notices | nothing monitors them | alert on the dead-lettered counter ([observability](/dispatch/operate/security-and-observability)) |

## Common mistakes

- Assuming a successful publish means the work was done.
- No monitoring of `.dlq` channels.
- A handler with side effects that is not idempotent.
- Declaring the event in the consumer with another channel than the publisher's: the consumer then reads a stream nobody writes.
- Authorizing on `envelope.source`: only a verified signature proves who published.
