---
title: Laravel configuration
description: The PSO environment variables a Laravel service reads, their defaults and checks, the service prefix, request limits and how development and production differ.
order: 2
keywords: [laravel, configuration, environment variables, PSO_SERVICE_PREFIX, PSO_ENV, rate limit, PSO_HTTP_MAX_BODY_BYTES, LOG_CHANNEL, PSO_SECRET_FILES, .env]
related: [backends/laravel/overview, backends/laravel/security, backends/laravel/database, reference/environment-variables, security/transport/secrets, security/protection/rate-limiting]
---
A Laravel service gets its PSO settings from **environment variables only**. There is no `pso.*` file to edit: `pso/laravel` reads the same neutral variables as the ASP.NET Core, FastAPI and Django kits, so the infrastructure engine, Docker Compose and the deployment tooling configure every runtime the same way. Laravel's own `config/*.php` files keep doing what they always do (database connection, cache store, application name), and the generated ones read the PSO variables too.

## When the settings are checked

The `PsoServiceProvider` builds `Pso\Settings\PsoSettings` from the environment when the application boots, before the first request. Every value is validated, and **all** problems are reported together in one `ConfigurationException` (code `PSO_CONFIG_INVALID`). The service does not start with a partial configuration. For example, starting with `PSO_ENV=production` and no JWT settings stops the application with:

```text evidence="expected"
invalid PSO configuration:
 - PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production
```

The messages name variables, never values, so a secret never ends up in a log.

## Identity, environment and prefix

| Variable | Default | Notes |
|---|---|---|
| `PSO_SERVICE_NAME` | the `name` of `config/app.php` | kebab-case; appears in logs, metrics and Dispatch envelopes |
| `PSO_ENV` | `development` | `production` turns on the strict checks below; `config/app.php` maps it to Laravel's `app.env` |
| `PSO_SERVICE_PREFIX` | empty (no prefix) | the path prefix of every route in `routes/api.php` |
| `PORT` | `8080` | the port of `php artisan pso:serve`; `pso dev` passes the workspace port to `artisan serve` |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | read from the request and written on every response |

The **prefix** is applied by the service itself through Laravel's `apiPrefix` (see `bootstrap/app.php` on the [overview](/backends/laravel/overview)). The value is normalized: repeated slashes are collapsed, a leading slash is added and a trailing one removed. `/` or an empty value means no prefix. Segments may contain lower-case letters, digits and `. _ ~ -`; anything else is a start-up error. The orchestrator forwards `/billing/products` unchanged, so the prefix the service applies must be the one `pso.workspace.json` declares. The infrastructure engine writes exactly that value into the service's environment.

## Request limits

| Variable | Default | Effect |
|---|---|---|
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` (1 MiB) | a request whose `Content-Length` is larger is refused with `413 payload_too_large` before routing |
| `PSO_RATE_LIMIT_ENABLED` | `true` | token-bucket limit per client address |
| `PSO_RATE_LIMIT_LIMIT` / `PSO_RATE_LIMIT_WINDOW_SECONDS` | `600` / `60` | sustained rate |
| `PSO_RATE_LIMIT_BURST` | `100` | bucket size |
| `PSO_RATE_LIMIT_TRUSTED_PROXIES` | empty | proxies whose `X-Forwarded-For` is believed; otherwise the socket address counts |
| `PSO_RATE_LIMIT_STORE` / `PSO_METRICS_STORE` | the default cache store | the Laravel cache store that holds the buckets and the request metrics |

A rejected request gets `429` with `Retry-After` and `RateLimit-Limit`. `/health/live`, `/health/ready` and `/metrics` are never limited. PHP runs each request in a short-lived worker, so the buckets cannot live in memory. They are kept in a Laravel cache store that every worker shares. The template's default is Laravel's `database` store, created by the generated `create_cache_table` migration. Point `PSO_RATE_LIMIT_STORE` at a `redis` store when several instances must share one limit ([local or distributed rate limit?](/concepts/choices/local-or-distributed-rate-limit)).

**Uploads.** Laravel reads `multipart/form-data` natively, and the kit adds no upload switch of its own. The body limit above applies when the client sends a `Content-Length`. Beyond that, PHP's own `post_max_size` and `upload_max_filesize` apply: a body over `post_max_size` becomes a `413` problem. The generated image does not change those `php.ini` values, so raise them in your own image layer if you accept large files.

## Logging and observability

| Variable | Default | Effect |
|---|---|---|
| `LOG_CHANNEL` | Laravel's default | set it to `pso` for the PSO channel: JSON lines on stderr, redacted, with service, correlation id and trace context. The image sets it |
| `PSO_LOG_LEVEL` | `info` | level of the `pso` channel |
| `PSO_LOG_FORMAT` | `json` | `json` or `text` |
| `PSO_OTEL_TRACES`, `PSO_OTEL_LOGS`, `OTEL_EXPORTER_OTLP_ENDPOINT` | off | OTLP export of traces and logs ([observability](/operations/observability/observability)) |

Every request except the probes writes one access-log line (`method`, `path`, `status`, `durationMs`). Under `pso dev` without `LOG_CHANNEL=pso`, Laravel writes to `storage/logs/laravel.log` instead of the terminal, so set it in the development values below.

## Secrets

`PSO_SECRET_FILES=PSO_DB_PASSWORD,REDIS_URL` makes the kit read `/run/secrets/<NAME>` for each listed name that is not already set. This is how the generated containers receive passwords: as mounted files, never as a value in the image or the compose file. Laravel's configuration files are read before any service provider runs, so they use the helper `Pso\Settings\Secrets::value()`, as the generated `config/database.php` does for the password ([database](/backends/laravel/database)). An unreadable listed file stops the start. See [secrets](/security/transport/secrets).

## Development and production

`PSO_ENV=production` changes what is accepted:

- `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and `PSO_JWT_JWKS_URI` are required.
- `PSO_UPSTREAM_<NAME>_TLS=false` is refused, and plain `http` to a token or introspection endpoint is refused even on loopback.
- An enabled Dispatch needs publisher authentication (or the explicit `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true`), the `memory` provider is refused, and the `memory` idempotency store is refused.
- `config/app.php` forces `debug` off. Errors are problems without internal details in every environment anyway.

### Development values

`pso dev` assembles each service's environment from, lowest priority first: `<workspace>/.env.development`, `services/billing/.env`, `services/billing/.env.development`, the environment `pso dev` runs in, and finally `PORT`, `HOST`, `PSO_SERVICE`, `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` from the workspace file (a `.env` file cannot replace these). With an infrastructure contract (`pso.infra.json`), the file `.infra/env/<env>/billing.env` written by `pso infra:apply` also supplies `PSO_DB_*`. `pso dev:env --service billing` lists every variable and where it comes from, without values.

Without an infrastructure contract, give the service the database settings the containers would get:

```dotenv title="services/billing/.env"
LOG_CHANNEL=pso
PSO_LOG_FORMAT=text
PSO_DB_HOST=127.0.0.1
PSO_DB_PORT=5432
PSO_DB_USER=billing
PSO_DB_PASSWORD=change-me-locally
```

These files are a development mechanism. When `PSO_ENV` is `production`, none of them is read.

## Common mistakes

| Symptom | Cause and fix |
|---|---|
| `invalid PSO configuration:` at boot | read the listed variables; every problem is in the one message |
| routes answer without the prefix | `PSO_SERVICE_PREFIX` is not set (see development values) |
| `PSO_SERVICE_PREFIX: invalid prefix` | upper-case letters, spaces or `..` in the prefix |
| `PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted` | list the origins; see [CORS](/backends/laravel/security#cors) |
| no log lines in the terminal | `LOG_CHANNEL` is not `pso` |
| rate limits differ between instances | each instance uses a local cache store; set `PSO_RATE_LIMIT_STORE` to a shared one |
| `PSO_SECRET_FILES: /run/secrets/... cannot be read` | the secret is not mounted in this environment |

The full list of variables shared by every runtime is on [environment variables](/reference/environment-variables).
