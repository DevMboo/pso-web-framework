---
title: FastAPI configuration
description: The environment variables a FastAPI service reads through the PSO SDK, their defaults and limits, the service prefix, request limits and how development differs from production.
order: 2
keywords: [fastapi, configuration, environment variables, PSO_ENV, PSO_SERVICE_PREFIX, settings, pso.settings, rate limit, body limit, production]
related: [backends/fastapi/overview, backends/fastapi/security, backends/fastapi/database, reference/environment-variables, infrastructure/local-development]
---
A FastAPI service has no PSO configuration file. Everything comes from environment variables, read once by `Pso.from_environment()` through `pso.settings.load_settings()`. The names are the neutral contract every non-Spring runtime reads, so the infrastructure engine, `pso dev` and your platform configure a FastAPI service exactly as they configure an ASP.NET Core or Django one.

Two rules shape the whole page:

- **Every problem is reported at once, and the process does not start.** A typo in a value never leaves the service half-configured.
- **Secrets never come from a file in the project.** A password arrives as a variable, or as a mounted file named in `PSO_SECRET_FILES`.

## What a bad configuration looks like (expected)

Starting a service with `PSO_ENV=production`, an upper-case prefix, no JWT settings and the in-memory Dispatch transport prints one error with every problem:

```text evidence="expected"
invalid PSO configuration:
 - PSO_SERVICE_PREFIX: invalid prefix '/Billing' (lower-case letters, digits and . _ ~ - separated by /)
 - PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production
 - production requires publisher authentication: set PSO_DISPATCH_TRUST_MODE to "required" (or "permissive" while migrating) with PSO_DISPATCH_SIGNING_KEY on publishers and PSO_DISPATCH_TRUST_KEY_<SERVICE> on consumers. To keep a legacy installation running unauthenticated, set PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true (insecure)
 - PSO_DISPATCH_PROVIDER=memory is a test transport: it is refused in production
 - PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis or database in production
```

The exception is `pso.errors.ConfigurationError` with the code `PSO_CONFIG_INVALID`. Messages name the variable and never print a secret value.

## Service identity and environment

| Variable | Default | Meaning |
|---|---|---|
| `PSO_SERVICE_NAME` | the name passed in `app/main.py` | kebab-case; the Dispatch source, the default consumer group, the `service` field of every log line |
| `PSO_ENV` | `development` | `production` refuses unsafe settings (below) and hides `/docs` and `/openapi.json` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | read by the production server; `pso dev` passes the workspace port to Uvicorn |
| `PSO_SERVICE_PREFIX` | empty (no prefix) | the prefix the service applies itself; `/` means none |
| `PSO_LOG_LEVEL` / `PSO_LOG_FORMAT` | `info` / `json` | `text` for a terminal |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | the header read and echoed on every response |
| `PSO_SECRET_FILES` | empty | `DB_PASSWORD,REDIS_URL`: `/run/secrets/<NAME>` becomes the variable `<NAME>` |

`PSO_ENV=production` turns these into start-up errors: missing JWT settings, `PSO_UPSTREAM_<NAME>_TLS=false`, the `memory` Dispatch provider and idempotency store, an unauthenticated Dispatch, and plain-http introspection or token endpoints.

## The service prefix

The prefix is applied by the application, not by a proxy. `app/main.py` includes every router with `prefix=pso.prefix`, and the probes stay outside it:

```python title="app/main.py (excerpt)"
app.include_router(products.router, prefix=pso.prefix)
```

With `PSO_SERVICE_PREFIX=/billing` the products API answers at `/billing/products` while `/health/ready` and `/metrics` keep their paths, so the platform's probes need no knowledge of the prefix. The value is normalized (`billing/` becomes `/billing`) and validated: lower-case segments of letters, digits and `. _ ~ -`. The orchestrator forwards to the same prefix because both read it from `pso.workspace.json`; the infrastructure engine passes it to containers and to `pso dev --with-dependencies` processes.

Every router you add follows the same pattern: include it with `prefix=pso.prefix`, and never hard-code `/billing` in a route path.

## Request limits

The middleware enforces these before your route runs:

| Variable | Default | Effect |
|---|---|---|
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` (1 MiB) | a larger `Content-Length` is refused at once; a streamed body is counted as it arrives. Answer: `413` `PSO_HTTP_PAYLOAD_TOO_LARGE` |
| `PSO_RATE_LIMIT_*`: `ENABLED`, `LIMIT`, `WINDOW_SECONDS`, `BURST` | `true`, `600`, `60`, `100` | a token bucket per client address, in this process. Answer: `429` with `Retry-After` |
| `PSO_RATE_LIMIT_*`: `TRUSTED_PROXIES` | empty | proxies whose `X-Forwarded-For` is believed; without it the peer address is the client |

The probes (`/health/live`, `/health/ready`, `/metrics`) are never rate limited. The body limit covers every content type, uploads included: the Python SDK has no separate multipart or per-file limit, and the generated dependencies do not include `python-multipart`, which FastAPI needs for `UploadFile` and form fields. Add it to `pyproject.toml` (and run `uv lock`) when a route accepts uploads, and keep the body limit as the upper bound.

## The other groups

Each group has its own page with its variables:

| Variables | Page |
|---|---|
| `PSO_JWT_*` (issuer, audience, JWKS, algorithms, roles claim, clock skew, revocation, introspection) | [Security](/backends/fastapi/security) |
| `PSO_DB_*` (host, port, name, user, password, `SSLMODE`, `POOL_SIZE`) | [Database](/backends/fastapi/database) |
| `PSO_UPSTREAM_<NAME>*`, `PSO_OAUTH_*` | [HTTP client](/backends/fastapi/http-client) |
| `PSO_DISPATCH_*` | [Dispatch](/backends/fastapi/dispatch) |
| `PSO_TLS_CERT_FILE`, `PSO_TLS_KEY_FILE`, `PSO_TLS_CLIENT_CA_FILE`, `PSO_TLS_CLIENT_AUTH` | [Security](/backends/fastapi/security#inbound-tls-and-mutual-tls) |
| `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `PSO_OTEL_TRACES`, `PSO_OTEL_LOGS` | [Observability](/devops/observability) |
| `PSO_WORKERS`, `PSO_SHUTDOWN_GRACE_SECONDS` | read by `python -m pso_fastapi.serve` only ([Overview](/backends/fastapi/overview#running-it)) |

`OTEL_EXPORTER_OTLP_PROTOCOL` must be `http/protobuf` in the Python SDK: gRPC and `http/json` are refused at start-up.

## Where the values come from

| Situation | Source |
|---|---|
| `pso dev`, workspace without `pso.infra.json` | `services/billing/.env`, `.env.<PSO_ENV>`, the workspace's `.env.<PSO_ENV>`, then the shell; the development identity adds `PSO_JWT_*` |
| `pso dev --with-dependencies` | the same, then `.infra/env/<env>/billing.env` fills what is still unset (`PSO_DB_*`, `PSO_SERVICE_PREFIX`, identity) |
| containers (`pso docker:up`, deployments) | the environment the infrastructure engine renders, secrets as mounted files |

`pso dev:env --service billing` prints every variable the process receives with its source, never a value. Use it before you read code when a setting does not seem to apply.

## Settings in code

The validated settings are a frozen dataclass, available as `pso.settings` in `app/main.py`. Read them instead of `os.environ`, so a value is parsed and validated in one place:

```python title="app/routers/status.py (your code)"
from fastapi import APIRouter, Depends

from pso_fastapi import public

from app.main import pso

router = APIRouter(prefix="/status", tags=["status"])


@router.get("", dependencies=[Depends(public)])
async def status() -> dict[str, str]:
    s = pso.settings
    return {"service": s.service, "environment": s.environment}
```

Because this module imports `pso` from `app.main`, include it at the end of `app/main.py`, after `pso` exists (an import at the top would be circular).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `invalid PSO configuration:` at start-up | read every line: each names the variable to fix |
| routes answer without the prefix | `PSO_SERVICE_PREFIX` is not set for this process (for example `pso dev` without `pso.infra.json`); set it in `services/billing/.env` |
| `PSO_CORS_ALLOWED_ORIGINS` has no effect | the setting is validated (a wildcard is refused) but the FastAPI integration applies no CORS policy ([Security](/backends/fastapi/security#cors)) |
| a value in a project `.env` is ignored in a container | the files are a development mechanism; containers get their variables from the platform |
| `413` for a normal request | the body is over `PSO_HTTP_MAX_BODY_BYTES`; raise it deliberately, per service |

## Common mistakes

- Reading `os.environ` in application code instead of `pso.settings`.
- Hard-coding the prefix in route paths.
- Writing a database password into `.env` files that are committed. Development secrets belong to the infrastructure contract, provisioned with `pso infra:apply` ([Secrets](/security/secrets)).
