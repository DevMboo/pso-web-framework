---
title: Health checks and observability
description: Health endpoints, logs and correlation ids in one place, with what each runtime exposes, what a probe returns, and where the deeper guides are.
order: 10
status: implemented
keywords: [health, readiness, liveness, logs, correlation id, observability, opentelemetry, probes]
related: [orchestrator/requests/request-lifecycle, operations/local/development-environment, operations/observability/logging, operations/observability/observability]
---
> [!STATUS]
> Health endpoints, readiness with required dependencies, the Dispatch health of running services, structured logs and metrics are implemented and verified. OpenTelemetry logs, consumer lag and dead-letter depth are listed on [Runtime telemetry](/operations/observability/observability).

## Health

| Service | Endpoints |
|---|---|
| Orchestrator | `GET /health/live`, `GET /health/ready` (framework module; public; exempt from rate limiting) |
| Spring | `GET /actuator/health` with liveness/readiness probes enabled; details never shown |

`pso dev`, `pso services:health`, Docker `HEALTHCHECK` and the deploy `--health-url` check all use them. Verified answer of the orchestrator's readiness endpoint:

```text evidence="expected"
GET /health/ready  ->  200  {"status":"UP","upstreams":1}
```

That body is unchanged for an orchestrator without dependencies. Readiness answers **503** with `{"status":"DOWN", ...}` and `Retry-After: 5` in three cases: start-up has not finished, shutdown has begun, or a **required dependency** of this instance is unavailable. Dependencies are reported under `checks` (the key appears only when there is something to report):

```text evidence="expected"
GET /health/ready  ->  503  {"status":"DOWN","upstreams":1,"checks":{"dispatch":{"status":"DOWN","required":true,"detail":"probe timed out after 2000 ms"}},"state":"ready"}
```

| Dependency (`checks` key) | Present when | Required by default |
|---|---|---|
| `dispatch` | Dispatch is enabled | yes |
| `channels` | Channels use the Redis bus | yes |
| `rateLimit` | rate limiting uses Redis | only with the failure policy `closed` (with `open` requests are still served) |

Probes run in the background (every 5 seconds, each bounded to 2 seconds; `http.readiness.intervalMs` and `http.readiness.timeoutMs`), so a request to `/health/ready` only reads the last result. A dependency is reported `DOWN` after two consecutive failed probes and `UP` again on the first success. To keep an instance in rotation while a dependency is down, list it in `http.readiness.optional` (`PSO_READINESS_OPTIONAL=dispatch,channels`): it is still reported, with `"required":false`. Upstream services are counted, never probed: one unavailable service must not take every gateway instance out of rotation. Liveness (`/health/live`) never looks at dependencies. Details never contain addresses or credentials.

This is what `pso services:health` prints when nothing is running (exit code 1):

```text evidence="expected"
DOWN  catalog            http://127.0.0.1:8081/actuator/health
DOWN  gateway            http://127.0.0.1:3000/health/ready
```

A service that runs in a container (`pso docker:up`) publishes no port on your machine. When its port does not answer,
`services:health` reports the health check of the workspace's running container instead (`UP catalog container shop-local-catalog-1
(Docker health check) healthy`), and names a stopped container next to `DOWN`. See [Local debugging](/tutorials/local-debugging).

| Probe | Use it for | Do not use it for |
|---|---|---|
| liveness (`/health/live`) | "restart me if I am stuck" | checking dependencies: a down upstream must not restart the gateway |
| readiness (`/health/ready`) | "send me traffic" | slow checks: it is called often |

## Logs

The orchestrator logs one line per request (timestamp, level, correlation id, trace id, method, path, status, duration) plus start-up and security events, as readable coloured text on a terminal and as JSON elsewhere; Spring services use Spring Boot's console pattern locally and structured JSON in `prod`/`staging`. Tokens, keys and secrets are redacted. See the full guide: [Logging](/operations/observability/logging).

## Correlation ids

A client-supplied `x-correlation-id` is **accepted when it is well-formed** (8 to 64 characters of `A-Z a-z 0-9 . _ -`) and replaced by a generated UUID when it is not. The orchestrator returns it in the response (header and error body) and sends it to the upstream service, so one request can be followed across logs. Spring services apply the same rule and put it in the logging context.

## Metrics and traces

The orchestrator has request and upstream metrics, W3C trace propagation and an opt-in OpenTelemetry export (OTLP over protobuf by default, or JSON) with the official SDK; Spring services get the same through `pso-observability-starter`, which is off unless an OTLP endpoint is configured. Studio shows what was measured and says "not instrumented" or "unavailable" instead of showing zeros. See [Runtime telemetry](/operations/observability/observability). Dispatch keeps in-process counters and adapter health ([Dispatch observability](/dispatch/operate/security-and-observability)).

## Dispatch health of the running services

`pso dispatch:doctor` validates the configuration and connects to each broker **from your machine**. `pso dispatch:health` asks the **running services** instead: is your adapter connected, and what have you published, consumed, retried and dead-lettered? Each runtime answers on an endpoint it already serves:

| Runtime | State from | Counters from |
|---|---|---|
| orchestrator | `GET /health/ready` (`checks.dispatch`) | `GET /_pso/telemetry`, with the service's own `PSO_DIAGNOSTICS_TOKEN` in the environment (counters, consumer lag and dead-letter depth) |
| Spring Boot | `GET /actuator/health/dispatch` (the `dispatch` health component) | not over HTTP: Micrometer meters `pso.dispatch.*`, exported through OpenTelemetry |
| ASP.NET Core, FastAPI, Django | `GET /health/ready` (`checks.dispatch`) | `GET /metrics` (`pso_dispatch_*_total`; ASP.NET Core and FastAPI also the `pso_dispatch_consumer_lag` / `pso_dispatch_dead_letter_depth` gauges) |
| Laravel | not over HTTP: the web process holds no broker connection, the dispatch worker does | - |

```text evidence="expected"
$ pso dispatch:health
UP           gateway (node, redis): redis: PONG
             counters: set PSO_DIAGNOSTICS_TOKEN (the service's own) to read the counters from /_pso/telemetry
DOWN         orders (spring-boot, redis): the adapter reports the broker unreachable
             counters: Spring exports the counters as Micrometer meters (pso.dispatch.*) through OpenTelemetry, not over HTTP
UNREACHABLE  billing (fastapi, redis): no answer on 127.0.0.1:8083/health/ready (ECONNREFUSED); is the service running?

Consumer lag and dead-letter depth are what the service last read from its broker (lag: not yet received by the group; dead-letter depth: messages held in <channel>.dlq). Spring services export them as metrics only.
```

With the token, an orchestrator's row also lists `lag <n>  <channel> / <group>` (with `pending <n>` on Redis) and `dead-letter depth <n>  <channel>.dlq` from its last broker sample, or why there is none (sampling off, first sample pending); a native service's row lists the same from its `/metrics` gauges.

The exit code is `1` when a service is `DOWN` or unreachable, `0` otherwise. `NOT-EXPOSED` (a Spring service whose starter predates the `dispatch` component, or `management.health.dispatch.enabled=false`; a Laravel service) and `DISABLED` are reported, never counted as healthy or failed. A value a service does not report is shown as `-`, never as `0`. The command reads services on this machine, at the addresses `pso services:health` uses.

In Spring the `dispatch` component is part of `/actuator/health`, like the dispatch check of the other runtimes' readiness: a service whose broker is unreachable reports `DOWN`. Switch it off with `management.health.dispatch.enabled=false`.

OTLP logs export (opt-in, `PSO_OTEL_LOGS=true`), consumer lag and dead-letter depth: see [Runtime telemetry](/operations/observability/observability). Sampling policies beyond the sampling probability setting are not implemented.

## A minimal production setup

1. Probes: liveness and readiness on the paths above.
2. Logs: `PSO_LOG_FORMAT=json` for the orchestrator, the `prod` profile for Spring, shipped from stdout.
3. Metrics and traces: set `OTEL_EXPORTER_OTLP_ENDPOINT` to your collector.
4. Alerts: `ERROR`/`FATAL` logs, readiness failing, dead-letter channels non-empty.

## Common mistakes

- Pointing a liveness probe at a path that checks the database.
- Alerting on `4xx`: they are mostly client mistakes; alert on `5xx` and on latency.
- Dropping the correlation id in your own HTTP clients.

## Next steps

- [Logging](/operations/observability/logging)
- [Runtime telemetry](/operations/observability/observability)
- [Studio](/studio/overview)
