---
title: Dispatch rules
description: How assistants must work with PSO Dispatch (events between services).
order: 8
scope: dispatch
base: true
keywords: [ai, dispatch, events, outbox]
---
PSO Dispatch is implemented, **optional and disabled by default**. One event model serves TypeScript (`@pso/dispatch`) and Java (`pso-dispatch-api` + one provider starter); providers are Redis Streams, RabbitMQ and Kafka/Redpanda. Only `pso dispatch:health` does not exist (exit code 2).

Rules:

- Use the CLI to install: `pso dispatch:install <redis|rabbitmq|kafka> --service <name>`, then `pso dispatch:validate`. Never hand-write broker clients, never add `ioredis`, `amqplib`, `kafkajs`, Spring AMQP, Spring Kafka or Spring Data Redis for messaging.
- Declare every event first, with the generator: `pso make:dispatch-event <domain.event> --service <name> --fields "id:string,total:number" [--key id] [--consume-only]` writes the declaration (`EVENTS.pso.ts` + schema in TypeScript, `src/main/resources/dispatch/*.events.json` + a payload record in Java), and `pso make:dispatch-handler <domain.event> --service <name>` writes a declared consumer. A published version is never edited: declare the next `--version`.
- Java package of the generated classes: `application/event/` (package `<base>.application.event`) in a layered service, `events/` only in a 0.1 service. Never create an `events/` package in a layered service; `pso validate` refuses it. The same holds for `pso make:notifier` (Channels publisher): record in `application/event/`, notifier in `application/service/`.
- `pso make:event` / `pso make:listener` are NOT Dispatch: they generate a LOCAL Spring application event and `@EventListener` (same process, not durable). Never use them for an event another service must receive.
- Publish only through `Dispatch.publish(type, payload)` (TypeScript, injected) or `PsoDispatch.publish(type, payload)` (Java). Consume with `@DispatchConsumer("event")` listed in `EVENTS.pso.ts`, or `@PsoEventHandler("event")`.
- Delivery is **at-least-once**. Write idempotent handlers. Never promise or describe exactly-once or ordering across partitions. Retries are in-process with backoff by default (`retry.mode: inline`); `retry.mode: delayed` (opt-in: `dispatch.retry.mode` / `pso.dispatch.retry.mode` / `PSO_DISPATCH_RETRY_MODE`, with `retry.delays`) hands a failed message to the broker for its next attempt, so it may be handled after later messages of the same key. Exhausted and poison messages go to `<channel>.dlq`.
- In an orchestrator `Dispatch.publish` fails after 5 s without the broker (`dispatch.publishTimeout`, `timeoutMs` per call) and the request answers `503`: `PSO_DISPATCH_UNAVAILABLE` = not sent and never will be, safe to repeat; `PSO_DISPATCH_TIMEOUT` = may still be delivered, repeat it with the same `id`. A Spring service does the same (`pso.dispatch.publish-timeout`, `BrokerUnavailableException.mayBeDelivered()`). Do not write another timeout around it, and do not swallow the error.
- Dispatch stays `enabled: false` until the user sets it; secrets are environment references. Never print, log or invent broker URLs, passwords or tokens.
- The transactional outbox exists for Spring services with PostgreSQL (`pso dispatch:outbox`, `Outbox#publish` inside the transaction) and in the ASP.NET Core, Laravel, FastAPI and Django SDKs (`pso dispatch:outbox --service <name>` explains each). There is no TypeScript outbox. The outbox table is `pso_outbox`; an `outbox_event` table found in an older service is a leftover of an earlier template, unused by PSO and no longer generated.
- Tracing: with `com.pso:pso-observability-starter`, Spring Dispatch writes W3C trace context into the envelope (`<channel> publish` producer span, outbox relay span) and continues it in `@PsoEventHandler` (`<channel> process`); the native SDKs do the same. Never copy `traceparent` into payloads, never add another tracing library, never put payload data or exception messages on spans. The Node orchestrator does the same when OTLP trace export is on (`<channel> publish` / `<channel> process`, injected by `@pso/http`): never install a separate OpenTelemetry setup for it and never build `trace` by hand unless continuing an external context.
- Consumer lag and dead-letter depth are sampled from the broker by the runtime (`dispatch.observability.backlogInterval`, default 15s, `0s` = off) and exported as gauges `pso.dispatch.consumer_lag` / `consumer_pending` / `dead_letter_depth` (Prometheus `pso_dispatch_consumer_lag{channel,group}`); Studio shows the orchestrators' values. Never compute lag from the runtime's own counters, and never report an unknown value as 0. Log export over OTLP is opt-in (`PSO_OTEL_LOGS=true`).
- Not implemented: exactly-once. Do not generate code that assumes it.
- Use `pso dispatch:inspect`, `dispatch:events`, `dispatch:consumers`, `dispatch:graph` to read the declared setup (no broker is contacted) and `pso dispatch:doctor` for a connection test.
