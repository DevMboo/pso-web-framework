---
title: ASP.NET Core configuration
description: The environment variables the PSO kit reads in an ASP.NET Core service, their defaults, the service prefix, request limits, production rules and where the values come from.
order: 2
keywords: [PsoSettings, environment variables, PSO_ENV, PSO_SERVICE_PREFIX, PSO_HTTP_MAX_BODY_BYTES, PSO_RATE_LIMIT, PSO_SECRET_FILES, appsettings.json, configuration]
related: [backends/dotnet/overview, backends/dotnet/security, backends/dotnet/database, reference/environment-variables, operations/local/environment-configuration]
---
The kit's settings come from **environment variables only**. The same `PSO_*` names configure every PSO runtime, so the infrastructure engine writes one environment for a service whatever its language. `builder.AddPso()` reads them once into an immutable `PsoSettings` record. `appsettings.json` holds only logging levels, and secrets never belong in a file the service ships with.

```csharp title="reading the settings in your own code"
// PsoSettings is a singleton: inject it, or read it from the builder before Build()
public sealed class InvoiceService(PsoSettings pso)
{
    public bool InProduction => pso.Production;     // PSO_ENV == "production"
    public string Prefix => pso.Prefix;              // "/billing", or "" without a prefix
}
```

Your own application settings can still use ASP.NET Core configuration (`appsettings.{Environment}.json`, `IOptions<T>`, user secrets) as usual. PSO doesn't read them.

## Start-up validation

`AddPso()` checks every variable before the application starts and collects **all** problems into one `PsoConfigurationException` (`Problems` lists them, `Code` is `PSO_CONFIG_INVALID`). A service never starts half-configured, and a misspelled value is never silently ignored. For example, with an issuer and a JWKS URI but no audience:

```text evidence="expected"
Unhandled exception. Pso.PsoConfigurationException: invalid PSO configuration:
 - PSO_JWT_AUDIENCE is required when JWT validation is configured
```

## Service and environment

| Variable | Default | Meaning |
|---|---|---|
| `PSO_SERVICE_NAME` | the project name in lower case (`billing`) | kebab-case service name; used in logs, metrics, the Dispatch envelope source and the default database name |
| `PSO_ENV` | `development` | `production` switches on the production rules below; the generated `Dockerfile` sets it to `production` |
| `PORT` | `8080` | the Kestrel port (PSO passes the workspace port, 8081 and up) |
| `PSO_SERVICE_PREFIX` | empty (no prefix) | the path every endpoint of `app.MapPsoGroup()` lives under |
| `PSO_SECRET_FILES` | empty | `DB_PASSWORD,REDIS_URL`: each name is read from `/run/secrets/<NAME>` and becomes that variable, unless it is already set |
| `PSO_DB_MIGRATE` | applied | `false` skips the EF Core migrations that `Program.cs` applies at start-up (read through `IConfiguration`) |

### The service prefix

The prefix is applied once, by the route group: `app.MapPsoGroup().MapControllers()`. A controller declares only its own path (`[Route("products")]`), and the service answers at `/billing/products`. The health and metrics endpoints are mapped by `UsePso()` outside the group, so they stay at `/health/ready` whatever the prefix is.

The kit normalizes the value. Repeated slashes collapse, a missing leading slash is added and a trailing slash is removed. `/` or an empty value means no prefix. Segments may hold only lower-case letters, digits and `. _ ~ -`, and `.` or `..` segments are refused. The workspace records the prefix (`"prefix": "/billing"` in `pso.workspace.json`), and the infrastructure engine passes it to the container and to `pso dev --with-dependencies`. The value the orchestrator forwards to and the value the service serves therefore come from one place.

## Request limits

| Variable | Default | Meaning |
|---|---|---|
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` (1 MiB) | largest request body. It is checked from `Content-Length` before the endpoint runs and enforced by Kestrel while the body is read; over it, the answer is `413 PSO_HTTP_PAYLOAD_TOO_LARGE` |
| `PSO_RATE_LIMIT_ENABLED` | `true` | the per-client token bucket |
| `PSO_RATE_LIMIT_LIMIT` / `PSO_RATE_LIMIT_WINDOW_SECONDS` | `600` / `60` | sustained rate: 600 requests a minute per client address |
| `PSO_RATE_LIMIT_BURST` | `100` | bucket size: how many requests may arrive at once |
| `PSO_RATE_LIMIT_TRUSTED_PROXIES` | empty | addresses or CIDR ranges whose `X-Forwarded-For` is believed; otherwise the TCP peer is the client |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | the header read and echoed as the correlation id |

A refused request gets `429 PSO_RATE_LIMITED` with `Retry-After` and `RateLimit-Limit`. The probes and `/metrics` are never limited. The buckets live in the process: two replicas each allow the full rate ([rate limiting](/security/protection/rate-limiting)).

Uploads are ordinary request bodies here. The kit has no multipart-specific setting, so `PSO_HTTP_MAX_BODY_BYTES` bounds a `multipart/form-data` request as a whole. Raise it for a service that accepts files, and validate each `IFormFile` (size, type) in your controller. PSO's file storage abstraction exists for Spring Boot only ([limits](/backends/runtimes#limits-and-what-is-not-supported)).

While the service shuts down, it answers new requests with `503 PSO_SERVER_BUSY` and `Retry-After: 1`. `/health/ready` reports `DOWN` so the load balancer stops routing to it, and requests already in flight get up to 30 seconds to finish.

## Logging

| Variable | Default | Meaning |
|---|---|---|
| `PSO_LOG_FORMAT` | `json` | `json`: one redacted JSON object per line (the PSO console formatter); `text`: ASP.NET Core's console format |
| `PSO_LOG_LEVEL` | `info` | `debug`, `info`, `warning` or `error` |

Category levels from `appsettings.json` (`Microsoft.AspNetCore: Warning`, EF Core commands at `Warning`) still apply on top of the minimum level. Every request is logged once (`request {Method} {Path} {Status} {DurationMs}`) with its correlation id. Tracing export is configured with the standard `OTEL_*` variables ([observability](/operations/observability/observability)).

## Groups documented on other pages

| Variables | Page |
|---|---|
| `PSO_JWT_*`, `PSO_CORS_ALLOWED_ORIGINS`, `PSO_TLS_*` | [Security](/backends/dotnet/security) |
| `PSO_DB_*` | [Database](/backends/dotnet/database#connection-settings) |
| `PSO_UPSTREAM_<NAME>*`, `PSO_OAUTH_*` | [HTTP client](/backends/dotnet/http-client#declaring-an-upstream) |
| `PSO_DISPATCH_*` | [Dispatch](/backends/dotnet/dispatch#configuration) |

## Production rules

`PSO_ENV=production` turns several development conveniences into start-up errors:

- `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and `PSO_JWT_JWKS_URI` must be configured.
- `PSO_UPSTREAM_<NAME>_TLS=false` is refused, because service traffic is always TLS.
- With Dispatch enabled: the `memory` provider and the `memory` idempotency store are refused, and an unauthenticated Dispatch (`PSO_DISPATCH_TRUST_MODE=off`) needs an explicit `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true`.
- `TestIssuer` from `Pso.Testing` refuses to run.

There are no profiles as in Spring Boot. `PSO_ENV` is the only switch, and everything else is an explicit variable.

## Where the values come from

| Where the service runs | Its environment |
|---|---|
| a container (`pso dev --docker`, `pso docker:up`) | the generated compose file: `PSO_SERVICE_NAME`, `PSO_SERVICE_PREFIX`, `PORT`, `PSO_TLS_*`, `PSO_DB_*`, and secrets mounted under `/run/secrets` with `PSO_SECRET_FILES` |
| a local process (`pso dev`) | `<workspace>/.env.<env>`, then `services/billing/.env` and `.env.<env>`, then the shell, then `PORT`, `HOST`, `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` from the workspace; with `--with-dependencies`, `.infra/env/<env>/billing.env` fills in what is still missing |
| `dotnet run` by hand | only what you export yourself |
| tests | what the test sets: the generated `ProductsApiTests` sets the variables before the host starts ([Testing](/backends/dotnet/testing)) |

`dotnet run` doesn't read `.env` files, but `pso dev` does. A development file that `pso dev` passes to the local process, pointing at your own PostgreSQL, might look like this. Keep it out of version control; the generated `.dockerignore` already keeps `.env*` out of images. The name and the prefix come from the workspace, so the file holds only the rest:

```bash title="services/billing/.env.development (yours, not committed)"
PSO_DB_HOST=127.0.0.1
PSO_DB_USER=billing
PSO_DB_PASSWORD=change-me-locally
PSO_LOG_FORMAT=text
```

## Common mistakes

- Putting `PSO_*` values in `appsettings.json`. The kit doesn't read them there, and the service starts with defaults.
- Adding the prefix to `[Route]` as well as `PSO_SERVICE_PREFIX`, which serves `/billing/billing/products`.
- Expecting `ASPNETCORE_ENVIRONMENT=Production` to enable the production rules. Only `PSO_ENV=production` does.
- Raising `PSO_HTTP_MAX_BODY_BYTES` for every service because one of them accepts files.

## Next steps

- [Security](/backends/dotnet/security)
- [Environment variables](/reference/environment-variables), the cross-runtime reference
