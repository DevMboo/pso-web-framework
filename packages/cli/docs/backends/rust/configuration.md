---
title: Rust configuration
description: The environment variables a Rust service reads, their defaults, what production refuses, and what happens to a setting of a capability the experimental runtime does not have yet.
order: 2
keywords: [rust, configuration, environment, PSO_ENV, PSO_SERVICE_PREFIX, PSO_DB, PSO_JWT, OTEL_EXPORTER_OTLP_ENDPOINT, PSO_OTEL_LOGS, secrets, experimental]
related: [backends/rust/overview, backends/rust/security, backends/rust/database, reference/environment-variables, operations/local/local-development]
---
A Rust service is configured by the same environment variables as every PSO runtime. `Service::run` reads them once, at start, and checks all of them before the service opens a port. When something is wrong it lists every problem together and the process exits with code 1. A service that started has a valid configuration.

## What a bad configuration looks like

A production service without the JWT settings does not start:

```text evidence="verified"
PSO: the service cannot start: the configuration is not valid:
  - PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production
```

## Service identity and environment

| Variable | Default | Meaning |
|---|---|---|
| `PSO_SERVICE_NAME` | the name given to `Service::new` (the template passes the service's name) | the kebab-case name, in logs and in the database's `application_name` |
| `PSO_ENV` | `development` | `development` or `production`. Production requires the JWT settings |
| `PSO_SERVICE_PREFIX` | none | the path every endpoint is served under (`/catalog`). `pso dev` and the infrastructure engine set it from the workspace |
| `HOST` | `0.0.0.0` | the address the server binds |
| `PORT` | `8080` | the port. `pso dev` sets the workspace port |

The prefix is canonical: lower-case letters, digits and `. _ ~ -`, separated by `/`. The probes (`/health/live`, `/health/ready`) and `/metrics` stay outside it.

## Database

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DB_HOST` | `localhost` | the PostgreSQL host |
| `PSO_DB_PORT` | `5432` | its port |
| `PSO_DB_NAME` | the service name, with `_` for `-` | the database |
| `PSO_DB_USER` | none | the user |
| `PSO_DB_PASSWORD` | none | the password (`DB_PASSWORD` is accepted too) |
| `PSO_DB_SSLMODE` | `prefer` | `disable`, `prefer`, `require`, `verify-ca` or `verify-full` |
| `PSO_DB_POOL_SIZE` | `10` | the most sessions open at once (1 to 1000) |

The service applies its migrations at start, so it needs a database it can reach ([Database](/backends/rust/database)).

## Security

| Variable | Default | Meaning |
|---|---|---|
| `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` | none | the exact `iss`, the required `aud`, the HTTPS JWKS endpoint. Without them every protected route answers `401`; in production they are required |
| `PSO_JWT_ALGORITHMS` | `ES256,RS256` | the accepted algorithms, asymmetric only (ES512 is not available in this runtime yet) |
| `PSO_JWT_ROLES_CLAIM` | `roles` | the dotted claim path of the roles |
| `PSO_JWT_CLOCK_SKEW_SECONDS` | `30` | the tolerance on `exp` and `nbf` (0 to 300) |
| `PSO_JWT_JWKS_CA_FILE`, `PSO_JWT_JWKS_PRIVATE_HOSTS` | none | a private authority of the identity provider, and `host:port` approvals for a JWKS endpoint on a private network |
| `PSO_TLS_CERT_FILE`, `PSO_TLS_KEY_FILE` | none | inbound TLS (set both) |
| `PSO_TLS_CLIENT_CA_FILE`, `PSO_TLS_CLIENT_AUTH` | none | mutual TLS: `require` needs the client authority |
| `PSO_CORS_ALLOWED_ORIGINS` | none | the browser origins allowed to call the service directly (no wildcard). Leave it empty: browsers go through the orchestrator ([Security](/backends/rust/security#cors)) |

[Security](/backends/rust/security) explains each of them.

## Request limits, logs and the rest

| Variable | Default | Meaning |
|---|---|---|
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` | the largest request body; a larger one gets `413` before it is read |
| `PSO_RATE_LIMIT_ENABLED`, `PSO_RATE_LIMIT_LIMIT`, `PSO_RATE_LIMIT_WINDOW_SECONDS`, `PSO_RATE_LIMIT_BURST` | `true`, `600`, `60`, `100` | the per-client rate limit; the probes are never limited |
| `PSO_RATE_LIMIT_TRUSTED_PROXIES` | none | the proxies whose forwarded client address is believed |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | the header that carries the correlation id |
| `PSO_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` |
| `PSO_LOG_FORMAT` | `json` | `json` (one object per line) or `text` |

## Traces and log export

Every request, call to another service and Dispatch publication or attempt is a span with W3C trace ids, so `traceparent` propagates and each log line of a request carries `traceId` and `spanId`. Spans are **sent** to an OpenTelemetry collector over OTLP/HTTP only when an endpoint is set; without one nothing leaves the process and no collector is needed. The variables are those of every runtime ([Observability](/operations/observability/observability)):

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | the collector (`http://collector:4318`): spans go to `<endpoint>/v1/traces`. No credentials or query in the URL; in production a remote collector must use `https://` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` | `http/protobuf` or `http/json`; gRPC is not supported |
| `OTEL_EXPORTER_OTLP_HEADERS` | none | `name=value,name2=value2` sent with every request (the collector's credentials: a secret, never logged; values may be percent-encoded) |
| `OTEL_EXPORTER_OTLP_CERTIFICATE` | the system's | the authority of an `https` collector with its own |
| `OTEL_SERVICE_NAME` | the service name | the resource's `service.name` |
| `PSO_OTEL_TRACES` | `true` | `false` sends no spans (log export only) |
| `PSO_OTEL_LOGS` | `false` | `true` also sends every printed log line, redacted, to `<endpoint>/v1/logs`; any other value than `true` or `false` stops the start |

Spans and log records wait in bounded queues (2048 each) and are sent every second, at most 512 per request, within 5 seconds; at shutdown the queues are sent within 5 seconds. An unreachable or failing collector costs the batch, never a request: the first failure is logged once (`warn`, logger `pso.otel`, with a code such as `status_503` or `unavailable`), and so is the recovery. The health and metrics endpoints are not traced, and a trace that arrives unsampled (flag `00`) is continued but not recorded. Metrics stay on the Prometheus `/metrics` endpoint; they are not pushed over OTLP.

The exporter is PSO's own code (crate `pso-otel`: the protobuf and JSON encodings of OTLP), over the HTTP/1.1 and TLS of the service client; it is not the OpenTelemetry Rust SDK.

## Secrets in files

`PSO_SECRET_FILES` lists variable names whose values are read from `/run/secrets/<NAME>`, the way Docker and the infrastructure engine mount secrets. `PSO_SECRET_FILES=PSO_DB_PASSWORD` reads the password from `/run/secrets/PSO_DB_PASSWORD`, A variable that is already set in the environment keeps its value; the file fills it only when it is unset or empty. A name that is not letters, digits and `_`, or a file that cannot be read, stops the start with that name in the message.

## What the experimental runtime refuses

A setting of a capability this runtime does not have yet stops the start. It is never accepted and silently ignored, because a service that seems configured one way but behaves another is worse than one that does not start:

```text evidence="verified"
PSO: the service cannot start: the configuration is not valid:
  - PSO_JWT_ALGORITHMS: ES512 (P-521) is not available in the experimental Rust runtime yet
```

[Security](/backends/rust/security) says what to use instead. The revocation list (`PSO_JWT_REVOCATION_*`) and token introspection (`PSO_JWT_INTROSPECTION_*`) are read like every other setting: [Security](/backends/rust/security#revocation-list-and-token-introspection) lists them.

The services this one calls (`PSO_UPSTREAM_<NAME>`) and its service credentials (`PSO_OAUTH_*`) are read like every other setting: [Calls to other services](/backends/rust/http-client) lists them.

## The settings file of the service

A new Rust service has `services/<name>/.env.development`: every variable of this page, grouped as above, each with its default and a one-line explanation, all commented out. It is the place to look for what can be configured, and the place to change it in development: remove the `# ` in front of a line, for example `PSO_LOG_FORMAT=text`, and restart `pso dev`.

- It is committed, so it never holds a secret. The database password and keys go in the sibling `services/<name>/.env`, which the service's `.gitignore` excludes.
- `pso dev` and `pso security:check` read it in development only. A production process never reads it: its values come from the platform and from `.infra/env/<env>/<name>.env`. `cargo run` alone does not read it either.
- It has a lower priority than the environment `pso dev` runs in, and a higher one than `services/<name>/.env`. A file cannot change `PORT`, `HOST`, `PSO_SERVICE_NAME` or `PSO_SERVICE_PREFIX`: the workspace declares them.
- Setting the JWT variables in it replaces the development identity `pso dev` would give the service.

## Where the values come from

- **`pso dev`** sets the name, the prefix and the port from `pso.infra.json` or the workspace. It adds a development identity when no JWT settings are given, then the service's own `services/<name>/.env` and `services/<name>/.env.development`. The first lines of its output say which sources it used.
- **`pso dev --with-dependencies`** and the containers read `.infra/env/<env>/<name>.env`, which the infrastructure engine writes.
- **Tests** build their settings with `pso_testing::settings`: the process environment plus the overrides the test gives ([Testing](/backends/rust/testing)).

## Settings in code

Handlers do not read the environment. What they need comes through the state built in `src/app/state.rs` from the `Context`, which carries the validated settings (`context.settings`), the database pool (`context.db`), the logger (`context.logger`), the client of the services it calls (`context.services`) and Dispatch when it is enabled (`context.dispatch`):

```rust title="src/app/state.rs"
/// What every request handler receives.
#[derive(Debug)]
pub struct State {
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
    /// The services this one calls, by name (`PSO_UPSTREAM_<NAME>`):
    /// `state.services.get("inventory", "/products/1").caller(&req).send().await?.json()?`.
    pub services: ServiceClient,
    /// PSO Dispatch when `PSO_DISPATCH_ENABLED=true`: `publish` sends an event now; `store` puts it in the transactional outbox,
    /// in the transaction that changes the data.
    pub dispatch: Option<Dispatch>,
}

impl State {
    /// The state of the started service.
    pub fn new(context: Context) -> State {
        State { db: context.db, services: context.services, dispatch: context.dispatch }
    }
}
```

Add a field to `State` and fill it in `State::new` for anything the handlers share.

## Common mistakes

- **Expecting a default database password or user.** There is none. An empty `PSO_DB_USER` cannot log in, and the start fails at the migrations.
- **Setting `PSO_ENV=production` on a developer machine** without the JWT settings. It is refused, as above. Leave `PSO_ENV` unset in development.
- **A prefix with upper-case letters or a trailing space.** It is refused with the rule it broke. In Git Bash, `PSO_SERVICE_PREFIX=/catalog` is rewritten into a Windows path before the program sees it; use `MSYS_NO_PATHCONV=1` there, or let `pso dev` set the prefix.
