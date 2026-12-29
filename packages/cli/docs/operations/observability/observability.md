---
title: Runtime telemetry and OpenTelemetry
description: What the orchestrator measures, the authenticated diagnostics endpoint, W3C trace propagation, the opt-in OTLP export and how Studio shows it without inventing numbers.
order: 20
status: implemented
keywords: [telemetry, metrics, tracing, traceparent, opentelemetry, otlp, diagnostics, PSO_DIAGNOSTICS_TOKEN, studio]
related: [studio/overview, operations/observability/health-and-observability, dispatch/operate/security-and-observability, security/protection/rate-limiting]
---
> [!STATUS]
> Implemented and verified for the **TypeScript orchestrator** (real traffic, real OTLP collector endpoints, real Redis, RabbitMQ and Kafka for the dispatch counters, consumer lag and dead-letter depth) and for **Spring Boot services** through `pso-observability-starter`, including opt-in export of OpenTelemetry **logs**. ASP.NET Core, Laravel, FastAPI and Django export opt-in OTLP logs; ASP.NET Core, Laravel and FastAPI print the lag and dead-letter gauges on their Prometheus `/metrics`, like their other metrics. Export uses the **official OpenTelemetry SDK / Micrometer exporters**, except in the experimental Rust runtime, whose exporter is PSO's own and was verified against Jaeger and the OpenTelemetry Collector.
>
> **Not validated:** the Studio **Dispatch backlog** panel in a real browser (its data is checked against a real orchestrator).
>
> **By design:** a Django web process holds no broker connection, so its `/metrics` carries no lag or dead-letter depth; its consumers run in `pso_worker`, which has no HTTP endpoint.

Everything below is measured from real requests. A value that cannot be measured is reported as unavailable, never as zero.

## What is measured

| Signal | Detail |
|---|---|
| HTTP requests | count by status class, duration histogram per declared route (`http.server.request.duration`, seconds, fixed bounds 5 ms to 10 s), in-flight requests, 401/403/429 counts. Unknown paths are one `unmatched` label; routes are the **declared** templates, never raw URLs |
| Upstream calls | latency histogram and outcome per upstream: `ok`, `timeout`, `unavailable`, `tls`, `bad_gateway`, `response_too_large`, `aborted` |
| Rate limiting | provider and allowed/denied/backend-failure counters (absent when limiting is off) |
| Dispatch | publish/consume/retry/dead-letter counters, the broker health seen by the adapter, and the consumer lag and dead-letter depth read from the broker (absent when dispatch is not installed) |
| Lifecycle | `starting`, `ready`, `draining`, `stopped`; shutdown start and in-flight count; a client that disconnects is recorded as 499, not as a success |

A request is recorded when its connection closes, so every exit path (including aborts) is counted exactly once.

## The diagnostics endpoint

`GET /_pso/telemetry` exists **only** when `PSO_DIAGNOSTICS_TOKEN` (32 or more characters) is set; otherwise the path does not exist (`404`). With a token it requires `Authorization: Bearer <token>` (constant-time comparison) and answers `401` otherwise. The token is a secret: set it as a variable or `"${env:NAME}"`; a value written in `pso.config.json` is refused at start-up, and a token shorter than 32 characters stops start-up. The document contains no credentials, payloads, raw paths or client addresses, and the diagnostics calls themselves are not counted.

## Distributed tracing

The orchestrator implements W3C Trace Context. A valid incoming `traceparent` is continued; an invalid or all-zero one starts a new trace. The trace is returned in the response `traceparent`, forwarded to upstream services with a **new child span id** (the caller's own span id is never forwarded), and written as `traceId` in the structured request log. Spring services receive the header; whether they propagate it further depends on their own instrumentation.

## OpenTelemetry export (opt-in)

Nothing leaves the process by default. Setting the standard `OTEL_EXPORTER_OTLP_ENDPOINT` enables a push of **metrics and spans** over OTLP/HTTP (`/v1/metrics`, `/v1/traces`), and of **logs** (`/v1/logs`) when `PSO_OTEL_LOGS=true` is set too, with the official `@opentelemetry/sdk-metrics`, `sdk-trace-base`, `sdk-logs` and `exporter-*-otlp-*` packages (optional dependencies of `@pso/http`, loaded only when an endpoint is set; a missing package is a start-up error that names it). Spans carry the same trace and span ids that were put in the `traceparent` headers, so the exported tree matches what crossed the wire: server span, then one client span per upstream call.

With trace export on, **Dispatch is traced in the orchestrator too**, with the span names and attributes of the other runtimes (`messaging.system=pso-dispatch`, `messaging.operation.type`, `messaging.destination.name`, `messaging.consumer.group.name`, `messaging.message.id`, `pso.event.type`, `pso.dispatch.attempt`):

| Span | When | Parent |
|---|---|---|
| `<channel> publish` (PRODUCER) | `Dispatch.publish` | the `trace` passed to `publish` if any, else the consumer span of the handler that publishes, else the server span of the request being handled, else a new trace |
| `<channel> process` (CONSUMER, one per attempt) | a `@DispatchConsumer` runs | the context in the envelope's `trace` (a new trace when the message has none) |

The envelope carries the producer span's `traceparent` (and the parent's `tracestate`), so a consumer in any runtime continues the trace. A consumer span records `pso.dispatch.outcome`: `ack`, `retry`, `dead_letter`, `dropped` (dead letters off) or `requeued` (the dead-letter write failed). A failed publication or attempt is an error span with `error.type` set to the error code or exception type, never its message. Payloads and metadata values never become span data. An unsampled parent is propagated with its flag and not exported. Without trace export (`PSO_OTEL_TRACES=false` or no endpoint) the dispatch runtime gets no tracer at all: no span is created and the envelope carries only a `trace` the application passes. A tracing failure never changes delivery. The orchestrator has no transactional outbox, so there is no relay span. Dispatch consumers start shortly before the exporter, so spans that end in that window are not exported.

| Variable | Meaning |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http(s)://collector:4318`; no credentials in the URL; in production a remote endpoint must be `https://` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` (default, per the specification) or `http/json`; gRPC is not supported |
| `OTEL_EXPORTER_OTLP_HEADERS` | `name=value,name2=value2` (for example an API key; never logged) |
| `OTEL_SERVICE_NAME` | resource `service.name` (default: the service name: `PSO_SERVICE`, else the `name` of the project's `package.json`, else its directory; in a container the directory is `/app`, so the package name is used) |
| `PSO_OTEL_EXPORT_INTERVAL_MS` | export period, 500 to 600000 (default 10000) |
| `PSO_OTEL_TRACES=false` | export metrics only |
| `PSO_OTEL_LOGS=true` | export the log lines too (opt-in; any value other than `true` or `false` stops start-up) |

Metric names: `http.server.request.duration`, `http.server.active_requests`, `pso.upstream.request.duration`, `pso.upstream.requests`, `pso.auth.failures`, `pso.ratelimit.decisions` (only when rate limiting is configured), `pso.dispatch.{published,publish_failures,consumed,handler_failures,retries,dead_lettered,duplicates}` (only when dispatch is installed), and the gauges `pso.dispatch.consumer_lag`, `pso.dispatch.consumer_pending` (attributes `messaging.destination.name`, `messaging.consumer.group.name`) and `pso.dispatch.dead_letter_depth` (`messaging.destination.name` = `<channel>.dlq`) from the last broker sample ([below](#dispatch-consumer-lag-and-dead-letter-depth)): a subsystem that is not configured, or a value the broker did not give, exports no data point, never a zero. Span buffering is bounded (1000 spans), shutdown flushes with a 5 s deadline, and export failures never affect requests. Sampling follows the incoming sampled flag; other sampling policies are not implemented.

### OpenTelemetry logs (opt-in)

With an endpoint **and** `PSO_OTEL_LOGS=true`, every line the logger prints is also sent as an OTLP log record (`@opentelemetry/sdk-logs` with `exporter-logs-otlp-proto` or `-http`, optional dependencies of `@pso/http` like the others). The record is the line as printed: the **same redacted** message and fields (tokens, JWTs, credentials in URLs, sensitive keys are replaced before anything is printed or exported), the fields as attributes (objects as their JSON text), the OpenTelemetry severity (`trace` 1, `debug` 5, `info` 9, `warn` 13, `error` 17, `fatal` 21) and the trace and span ids: those written in the line (`traceId`, `spanId`; the `request` line carries the server span), else those of the request being handled, else those of the Dispatch consumer span of the handler that logs. `PSO_LOG_LEVEL` applies to both: a line that is not printed is not exported. The buffer is bounded (2048 records), shutdown flushes with a 5 s deadline, and an export failure never affects logging. Without `PSO_OTEL_LOGS=true` the logger builds no record and nothing is buffered. The printed JSON lines stay as they are, so a collector that already reads stdout does not need this.

## Dispatch consumer lag and dead-letter depth

The runtime asks the **broker** (it never estimates from its own counters), in the background on its own timer, for every channel and consumer group the service consumes:

| Value | Redis Streams | RabbitMQ | Kafka |
|---|---|---|---|
| lag: not yet received by the group | `XINFO GROUPS` `lag` | ready messages of the group's queue | end offset minus committed offset, summed over the partitions (a partition never committed counts from its first retained offset) |
| pending: received, not acknowledged | `XINFO GROUPS` `pending` | not reported | not reported |
| dead-letter depth: messages held in `<channel>.dlq` | `XLEN` | ready messages of the dead-letter queue | end minus start offsets (records still retained) |

PSO never consumes the dead-letter channel itself, so the depth is what waits for a person. Sampling never runs on the message path: each broker question has a deadline, a sample is skipped while an earlier question is still unanswered (an unreachable broker never piles up requests), and a value that could not be read is `null` with the reason (the error code or type, never its message), never a zero. A service that only publishes has an empty sample.

| Setting | Meaning |
|---|---|
| `dispatch.observability.backlogInterval` (`PSO_DISPATCH_BACKLOG_INTERVAL`) | how often (default `15s`; `0s` = off; otherwise 1 s to 1 h) |
| `dispatch.observability.backlogTimeout` (`PSO_DISPATCH_BACKLOG_TIMEOUT`) | deadline of one broker question (default `2s`, or the interval when shorter; 100 ms to 30 s, not longer than the interval) |
| `dispatch.observability.enabled=false` | no sampling at all |

The last sample is in the diagnostics document (`dispatch.backlog`: `provider`, `sampledAt`, `consumers[]` with `channel`, `group`, `lag`, `pending`, `deadLetters[]` with `deadLetterChannel`, `depth`; `null` when not sampled, `{"sampledAt": null}` before the first sample), in the OTLP gauges above, in Studio and in `pso dispatch:health`. The values are as old as the last sample. Spring and the native SDKs sample the same values with the same rules and settings (see their sections below).

## ASP.NET Core, Laravel, FastAPI and Django services (0.3.0)

Tracing is part of each native SDK (`Pso.AspNetCore`, `pso/laravel`, `pso-sdk` with `pso-fastapi` / `pso-django`), built on the official OpenTelemetry SDKs (.NET 1.21, PHP 1.18, Python 1.45). It reads the same variables as the orchestrator: `OTEL_EXPORTER_OTLP_ENDPOINT` turns export on (spans go to `<endpoint>/v1/traces`), plus `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` and `PSO_OTEL_TRACES`. **Without an endpoint nothing is sent and no collector is needed**: spans are still created, so W3C `traceparent` propagates and log lines carry the trace id. A remote endpoint must be `https://` in production. An unreachable collector costs a dropped batch, never a request.

| Span | .NET | Laravel | FastAPI / Django |
|---|---|---|---|
| incoming request (SERVER, child of the caller's `traceparent`) | ASP.NET Core instrumentation | PSO request middleware | PSO middleware |
| outgoing call (CLIENT, `traceparent` injected) | HttpClient instrumentation | `ServiceClient` | `ServiceClient` |
| Dispatch publish (PRODUCER) and delivery (CONSUMER) | `Pso.Dispatch` activity source | `Dispatcher` | `Dispatch` |

The producer span travels in the envelope's `trace` member, so a consumer in **any** runtime continues the trace of the request that published the event. Through the transactional outbox, the envelope keeps the trace of the request that wrote the event. Spans record the method, the route template, the path, the status, the peer service and the event type and channel. They never record bodies, headers, query strings or credentials, and health and metrics requests are not traced. Laravel exports after the response is sent, and the `pso:work` worker exports as it goes.

**Logs** (opt-in, as in the orchestrator): with an endpoint and `PSO_OTEL_LOGS=true` each SDK also sends its log lines to `<endpoint>/v1/logs` through its official OpenTelemetry logs SDK (.NET logging provider, PHP logs SDK through a Monolog handler on the `pso` channel, Python `LoggerProvider` with a logging handler). The same redaction as the printed lines is applied before export, the level filter is the one of the printed lines, and records carry the severity and the trace and span ids of the current request or Dispatch span. Without the flag nothing is installed. Laravel exports them with the traces (after the response, and by the worker as it goes).

**Consumer lag and dead-letter depth** are sampled with the rules of the orchestrator (`PSO_DISPATCH_BACKLOG_INTERVAL`, default `15s`, `0s` = off; `PSO_DISPATCH_BACKLOG_TIMEOUT`, default `2s` or the interval when shorter) and printed on the service's Prometheus `/metrics` as `pso_dispatch_consumer_lag{channel,group}`, `pso_dispatch_consumer_pending{channel,group}` (Redis only) and `pso_dispatch_dead_letter_depth{channel="<channel>.dlq"}`; a value the broker did not give has no line. ASP.NET Core and FastAPI sample in the process that consumes (the .NET lines also carry the `service` label of its other series). Laravel samples in the `pso:work` worker, between messages, and the web `/metrics` serves the worker's last sample; `php artisan pso:dispatch-backlog [--json] [--cached]` asks the broker now (or prints the worker's sample). PHP asks one question after another within one deadline, so an unreachable broker pauses the worker loop for about one timeout per interval. Django does not print these gauges: its consumers run in `pso_worker`, which has no HTTP endpoint, and its web process holds no broker connection, so scraping it never asks the broker. These SDKs export the gauges in Prometheus text only, not over OTLP.

## Rust services (experimental)

A Rust service creates the same spans: the incoming request (SERVER, a child of the caller's `traceparent`, named `<method> <route template>`), each call of `pso::ServiceClient` (CLIENT, its span id sent in `traceparent`), and Dispatch's `<channel> publish` (PRODUCER) and `<channel> process` (CONSUMER, one per attempt, with `pso.dispatch.attempt` and `pso.dispatch.outcome`). It reads the same variables, `PSO_OTEL_LOGS` included, and accepts `http/protobuf` (default) and `http/json`. The exporter is PSO's own code (crate `pso-otel`), not an OpenTelemetry SDK: it encodes OTLP itself and sends it over the service client's HTTP/1.1 and TLS. Spans and log records wait in bounded queues (2048) and are sent every second; shutdown sends what is left within 5 seconds. Spans of a generated service, in both encodings, were read back from Jaeger, and log records from the OpenTelemetry Collector. Metrics stay on Prometheus `/metrics` and are not exported over OTLP. Details: [Rust configuration](/backends/rust/configuration#traces-and-log-export).

## NestJS services (experimental)

A NestJS service continues the caller's `traceparent`, writes the trace id in its log lines and sends it to the services it calls. It serves `/metrics` with the names of the other runtimes. It exports nothing over OTLP: a collector's address gives one warning at start ([NestJS configuration](/backends/nestjs/configuration#traces-and-logs)).

## Spring Boot services

Add `com.pso:pso-observability-starter`. It brings Micrometer Tracing with the OpenTelemetry bridge and the official OTLP exporters, and maps the same variables (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`, `PSO_OTEL_EXPORT_INTERVAL_MS`) onto Spring Boot's `management.otlp.*` properties at the lowest precedence. **Without an endpoint both exporters are switched off** (Boot would otherwise push to `localhost:4318`), while W3C `traceparent` propagation stays on. `PsoHttpClient` calls are observed (client span, `http.client.requests`, `traceparent` to the remote), inbound requests produce server spans and `http.server.requests`, and dispatch/operate/outbox counters (`pso.dispatch.*`, `pso.outbox.*`, `pso.dispatch.broker.up`, `pso.ratelimit.decisions`) are Micrometer meters exported with the rest. The resource carries `service.name` from `pso.service.name`.

**Logs** (opt-in): with an endpoint and `PSO_OTEL_LOGS=true` the starter maps `management.otlp.logging.endpoint` (`<endpoint>/v1/logs`) and its headers, and attaches the OpenTelemetry Logback appender (`opentelemetry-logback-appender-1.0`) to the root logger, so no `logback-spring.xml` is needed; an appender the application configured itself is reused. Every exported record goes through `PsoLogRedaction` (body and string attributes, MDC included) before the exporter sees it; trace and span ids come from the active span. Otherwise `management.otlp.logging.export.enabled=false` and nothing is bridged.

**Consumer lag and dead-letter depth**: the Redis, RabbitMQ and Kafka adapters answer the same broker questions as the orchestrator's, sampled on one daemon thread (`pso.dispatch.observability.backlog-interval`, default `15s`, `0s` = off; `backlog-timeout`, default `2s` or the interval when shorter; `PSO_DISPATCH_BACKLOG_INTERVAL` / `_TIMEOUT` also work; off with `pso.dispatch.observability.enabled=false`). They are the Micrometer gauges `pso.dispatch.consumer_lag` and `pso.dispatch.consumer_pending` (tags `channel`, `group`) and `pso.dispatch.dead_letter_depth` (tag `channel` = `<channel>.dlq`), exported with the other meters (Prometheus: `pso_dispatch_consumer_lag{channel,group}`). A gauge exists only while its value is known: an unknown value is removed, never reported as 0.

With the starter, **Dispatch is traced like in the native SDKs** (0.3.0), on the tracer Spring Boot configured:

| Span | When | Parent |
|---|---|---|
| `<channel> publish` (PRODUCER) | `PsoDispatch.publish` | the current span (the request, or the handler that publishes) |
| `<channel> publish` (PRODUCER, `pso.outbox=true`) | the outbox relay sends a stored event | the context stored with the event: the span that called `Outbox.publish` |
| `<channel> process` (CONSUMER, one per attempt) | a `@PsoEventHandler` runs | the context in the envelope's `trace` (a new trace when the message has none) |

The envelope carries the producer span's `traceparent` (and `tracestate`), so a consumer in any runtime continues the trace, and a Spring consumer continues a trace started in .NET, PHP, Python or a browser request. While a handler runs its span is current: its log lines carry the trace id and its `PsoHttpClient` calls are children of it. A failed attempt is marked as an error with the exception type only (never its message). The outbox stores the context when the event is stored and the relay sends the stored bytes unchanged, so publisher signatures still verify. Messages, signatures, delivery and retries are the same with and without the starter: without it the envelope simply has no `trace` field, and a tracing failure never changes delivery. Studio does not read Spring services' telemetry (only the orchestrator's diagnostics endpoint): use your collector.

## What Studio shows

Studio's **Observability** page has a *Runtime telemetry* panel. For each service it asks the diagnostics endpoint (Studio reads the same `PSO_DIAGNOSTICS_TOKEN` from its own environment; the token never goes to the browser) and shows one of six states:

| State | Meaning |
|---|---|
| Healthy | the service answered, readiness is UP and no degradation rule matched |
| Degraded | the service answered and at least one rule matched (the panel lists which) |
| Unavailable | the service did not answer on its port |
| Not configured | the service runs but its diagnostics endpoint is off |
| Not instrumented | the service has no PSO telemetry (Spring services) |
| Unknown | Studio has no token, or the tokens differ, or the answer was not understood |

Degradation rules: state other than `ready`, readiness not UP, 5xx at 5% or more of at least 20 requests, rate-limit backend failures, a dispatch broker reported down, or an upstream failing in half or more of at least 10 calls (client aborts do not count). Numbers (requests, 5xx, rate limited, average latency) appear only for services that answered; every other row says why there are none. The table also shows, per service that answered, the dispatch counters (published, consumed, retries, dead letters), the broker health from the adapter's own probe and the total consumer lag and dead-letter depth of the last broker sample, or "not installed"; the API additionally carries upstream and shutdown details. A **Dispatch backlog** panel (on the Observability page and on the Dispatch page) lists, per service, channel and group, the lag, the pending count (Redis), the dead-letter depth and when it was sampled; a value the broker did not give is `n/a` with the reason, and a service that does not sample says why (sampling off, first sample pending, or a runtime without it). Only orchestrators are read: Spring and native services export these values to your collector or their `/metrics`.

## What you see (verified)

With `PSO_DIAGNOSTICS_TOKEN` set, the telemetry of a gateway that served a few requests includes Dispatch counters when Dispatch is enabled; the verified dispatch section from a real run is on [Walkthrough](/dispatch/walkthrough). The log side of the same requests is in [Logging](/operations/observability/logging): one `request` line per request with the status, duration, correlation id and trace id.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `/_pso/telemetry` is `404` | diagnostics are off by default: set `PSO_DIAGNOSTICS_TOKEN` (32 or more characters) |
| `401` from it | wrong or short token |
| nothing arrives at the collector | export is off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set; check the endpoint is safe and reachable |
| traces do not connect across services | send a W3C `traceparent`; the orchestrator continues and forwards it |
| no logs arrive at the collector | log export is opt-in: set `PSO_OTEL_LOGS=true` with the endpoint; lines below `PSO_LOG_LEVEL` are neither printed nor exported |
| consumer lag shows `n/a` or "not measured" | the broker did not answer within `backlogTimeout` (the reason is shown), or sampling is off (`backlogInterval` `0s`, `dispatch.observability.enabled=false`) |
| dead-letter depth keeps growing | messages wait in `<channel>.dlq`: PSO never replays them; fix the cause and republish deliberately ([Reliability](/dispatch/operate/reliability)) |

## Common mistakes

- Using the diagnostics token as a general API key.
- Alerting on raw counters without rates.
- Expecting metrics from a service that is not instrumented (Studio says "not instrumented").

## Next steps

- [Logging](/operations/observability/logging)
- [Health checks and observability](/operations/observability/health-and-observability)
