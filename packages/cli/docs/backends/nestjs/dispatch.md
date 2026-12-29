---
title: NestJS and Dispatch
description: PSO Dispatch and PSO Channels do not exist in the experimental NestJS runtime - what each command answers, what happens to the settings, and how a NestJS service can still take part in a workspace that uses events.
order: 6
status: partial
keywords: [nestjs, dispatch, events, outbox, channels, consumer, publish, experimental, limits]
related: [dispatch/overview, dispatch/native-runtimes, backends/nestjs/overview, backends/nestjs/http-client, orchestrator/connections/channels]
---
> [!STATUS]
> **Not implemented:** PSO Dispatch (publishing and consuming events, the transactional outbox) and publishing to PSO Channels in the experimental NestJS runtime. Every command and setting for them is refused with a message.

PSO Dispatch carries events between services over Redis Streams, RabbitMQ or Kafka ([Dispatch overview](/dispatch/overview)). A NestJS service cannot publish or consume them yet. This page says what you will see, and what to do in the meantime.

## What each command answers

`pso dispatch:install`, `pso dispatch:remove`, `pso dispatch:outbox`, `pso make:dispatch-event` and `pso make:dispatch-handler` stop before they write anything:

```text evidence="verified"
error: PSO Dispatch is not available in the experimental NestJS runtime. Nothing was changed
hint: Publish and consume events in a service of another runtime, or call the service over HTTP (pso make:client)
```

`pso channels:enable --service catalog` gives the same answer for PSO Channels:

```text evidence="verified"
error: PSO Channels is not available in the experimental NestJS runtime. Nothing was changed
```

A service that receives `PSO_DISPATCH_ENABLED=true` does not start. An environment that expects events from it would otherwise lose them in silence:

```text evidence="verified"
{"ts":"2026-12-29T01:13:35.470Z","level":"fatal","msg":"invalid service configuration:\n - PSO_DISPATCH_ENABLED=true: PSO Dispatch is not available in the experimental NestJS runtime\nnothing was started","component":"startup"}
```

## Why it is left out

`@pso/dispatch` exists for the Node orchestrator, and it has no transactional outbox by design. A service that owns data needs one: without it, a crash between the database commit and the publication loses the event, or announces a change that never happened. An outbox that works with TypeORM transactions is work of its own, with tests against each broker. Until it exists, the runtime says no.

## What to do instead

| You need | Do this |
|---|---|
| to tell other services that data changed | keep that data in a service of a runtime with the outbox: Spring Boot, ASP.NET Core, Laravel, FastAPI, Django or Rust |
| to react to an event in the NestJS service | consume it in one of those services, and call the NestJS service over HTTP with service credentials. Make the endpoint idempotent, because delivery is at least once |
| to read data of another service | call it from a provider ([Calls to other services](/backends/nestjs/http-client)) |
| to push a change to browsers | publish the channel event from a service that can, or from the orchestrator ([Channels](/orchestrator/connections/channels)) |

A workspace can mix these freely. The other services keep using Dispatch as before, and nothing in `dispatch/` of another service changes because a NestJS service exists.

## Common mistakes

- **Adding a broker client by hand.** An event published without PSO's envelope and signature is refused by every PSO consumer, and publishing after the commit loses events when the process stops in between.
- **Using `@nestjs/microservices` for events.** Its messages are a format of its own: no PSO service reads them, and none of its handlers passes through PSO's access rules. `startService` opens HTTP only.
- **Setting `PSO_DISPATCH_ENABLED` for a whole environment.** Set it per service, so the NestJS one does not receive it.
