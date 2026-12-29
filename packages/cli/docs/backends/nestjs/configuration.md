---
title: NestJS configuration
description: The environment variables a NestJS service reads, their defaults, what stops the start, where the values come from in development and production, and what the experimental runtime does not export.
order: 2
status: partial
keywords: [nestjs, configuration, environment, PSO_ENV, PSO_SERVICE_PREFIX, PSO_DB, PSO_JWT, OTEL_EXPORTER_OTLP_ENDPOINT, secrets, experimental]
related: [backends/nestjs/overview, backends/nestjs/security, backends/nestjs/database, reference/environment-variables, operations/local/local-development]
---
> [!STATUS]
> **Not implemented:** the export of spans, metrics and logs over OTLP in the experimental NestJS runtime. The trace id is still in every log line and in the calls to other services, and `/metrics` is served.

A NestJS service is configured by the same environment variables as every PSO runtime. `startService` reads them once and checks all of them before it opens a port. When something is wrong it lists every problem together, by variable name and never with the value, and the process exits with code 1.

## What a bad configuration looks like

A production service without an identity provider does not start:

```text evidence="verified"
{"ts":"2026-12-29T01:13:33.320Z","level":"fatal","msg":"invalid service configuration:\n - PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production\nnothing was started","component":"startup"}
```

## Service identity and environment

| Variable | Default | Meaning |
|---|---|---|
| `PSO_SERVICE_NAME` | none | the kebab-case name, required. `pso dev` and the infrastructure engine set it |
| `PSO_ENV` | `development` | `production` requires the JWT settings and TLS to other services |
| `PSO_SERVICE_PREFIX` | none | the path every endpoint is served under (`/catalog`). `pso dev` and the infrastructure engine set it from the workspace |
| `HOST` | `0.0.0.0` | the address the server binds; `pso dev` uses `127.0.0.1` |
| `PORT` | `8080` | the port. `pso dev` sets the workspace port |

The probes (`/health/live`, `/health/ready`) and `/metrics` stay outside the prefix.

## Database

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DB_HOST`, `PSO_DB_PORT` | `localhost`, `5432` | the PostgreSQL server |
| `PSO_DB_NAME` | the service name, with `_` for `-` | the database |
| `PSO_DB_USER`, `PSO_DB_PASSWORD` | none | the login (`DB_PASSWORD` is accepted too) |
| `PSO_DB_SSLMODE` | `prefer` | `disable`, `prefer`, `require`, `verify-ca` or `verify-full` |
| `PSO_DB_POOL_SIZE` | `10` | the most sessions open at once (1 to 1000) |

A service without SQL files in `migrations/` and without `PSO_DB_HOST` has no database, and nothing connects ([Database](/backends/nestjs/database)).

## Security

| Variable | Default | Meaning |
|---|---|---|
| `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` | none | the exact `iss`, the required `aud`, the HTTPS JWKS endpoint. Without them every protected route answers `401`; in production they are required |
| `PSO_JWT_ALGORITHMS` | `ES256,RS256` | the accepted algorithms, asymmetric only |
| `PSO_JWT_ROLES_CLAIM` | `roles` | the dotted claim path of the roles |
| `PSO_JWT_CLOCK_SKEW_SECONDS` | `30` | the tolerance on `exp` and `nbf` (0 to 300) |
| `PSO_JWT_JWKS_CA_FILE`, `PSO_JWT_JWKS_PRIVATE_HOSTS` | none | a private authority of the identity provider, and `host:port` approvals for a JWKS endpoint on a private network |
| `PSO_TLS_CERT_FILE`, `PSO_TLS_KEY_FILE` | none | inbound TLS (set both) |
| `PSO_TLS_CLIENT_CA_FILE`, `PSO_TLS_CLIENT_AUTH` | none | mutual TLS: `require` needs the client authority |
| `PSO_CORS_ALLOWED_ORIGINS` | none | the browser origins allowed to call the service directly. Leave it empty: browsers go through the orchestrator |

[Security](/backends/nestjs/security) explains each of them, with the revocation list and token introspection.

## Request limits and logs

| Variable | Default | Meaning |
|---|---|---|
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` | the largest request body; a larger one gets `413` |
| `PSO_RATE_LIMIT_ENABLED`, `PSO_RATE_LIMIT_LIMIT`, `PSO_RATE_LIMIT_WINDOW_SECONDS`, `PSO_RATE_LIMIT_BURST` | `true`, `600`, `60`, `100` | the rate limit per client address; the probes are never limited |
| `PSO_RATE_LIMIT_TRUSTED_PROXIES` | none | the proxies whose forwarded client address is believed |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | the header that carries the correlation id |
| `PSO_LOG_LEVEL`, `PSO_LOG_FORMAT` | `info`, `json` | the lowest level printed, and one JSON object per line or `text` |

The rate limit counts in the process: two replicas each allow the whole limit.

## Traces and logs

Each request continues the caller's `traceparent` or starts a trace. The trace id is in the request's log line and travels with the calls to other services. The service sends nothing to a collector. The infrastructure engine may give every service of a workspace the collector's address, so that address does not stop the start; it gives one warning:

```text evidence="verified"
{"ts":"2026-12-29T01:15:41.798Z","level":"warn","msg":"OTEL_EXPORTER_OTLP_*: the export over OTLP is not available in the experimental NestJS runtime; nothing is exported (/metrics and the logs are served)","component":"telemetry"}
```

`GET /metrics` gives the request counts and durations in the Prometheus format, by declared route and never by raw path.

## Secrets in files

`PSO_SECRET_FILES` lists variable names whose values are read from `/run/secrets/<NAME>`, the way Docker and the infrastructure engine mount secrets. `PSO_SECRET_FILES=PSO_DB_PASSWORD` reads the password from `/run/secrets/PSO_DB_PASSWORD`. A file that cannot be read stops the start.

## Where the values come from

- **`services/<name>/.env.development`** lists every variable of these pages, commented out, with its default. Remove the `# ` in front of a line to change it in development. It is committed, so it never holds a secret.
- **`services/<name>/.env`** holds the secrets of your machine, such as the database password. The service's `.gitignore` excludes it.
- **`pso dev`** reads both, sets the name, prefix and port from the workspace, and adds a development identity when no JWT settings are given. The first lines of its output say which sources it used.
- **In production** neither file is read. The values come from the platform, or from `.infra/env/<env>/<name>.env`, which the infrastructure engine writes.

## Settings in code

A controller or service does not read `process.env`: PSO has already validated what the runtime needs. For a setting of your own, read it in one provider of the module, check it in the constructor and inject that provider. A constructor that throws stops the start, so a bad value never reaches a request.

## Common mistakes

- **Expecting a default database user or password.** There is none.
- **`npm start` without variables.** It does not read the `.env` files; use `pso dev`.
- **Setting `PSO_ENV=production` on your machine** without the JWT settings. It is refused, as above.
- **A prefix in Git Bash.** `PSO_SERVICE_PREFIX=/catalog` is rewritten into a Windows path before the program sees it; use `MSYS_NO_PATHCONV=1` there, or let `pso dev` set the prefix.
