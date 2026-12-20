---
title: FastAPI services
description: What PSO gives a FastAPI service, the files `pso create service --runtime fastapi` writes, where your code goes and how the service runs in development and in containers.
order: 1
keywords: [fastapi, python, pso-sdk, pso-fastapi, uv, uvicorn, sqlalchemy, alembic, service, runtime, asgi]
related: [backends/fastapi/configuration, backends/fastapi/database, backends/fastapi/security, backends/fastapi/http-client, backends/fastapi/dispatch, backends/fastapi/testing, microservices/runtimes]
prerequisites: [A PSO workspace (pso create workspace), uv 0.13 or newer, or Docker for the pinned toolchain image]
---
> [!STATUS]
> **Distribution:** `pso-sdk`, `pso-fastapi` and `pso-testing` are not on PyPI. They ship as wheels in the CLI's development kit and are copied into each service's `.pso/vendor/python` folder, which `pyproject.toml` points at.

A FastAPI service in a PSO workspace is an ordinary FastAPI application on Python 3.13. You write routers, Pydantic schemas, SQLAlchemy models and Alembic migrations as any FastAPI developer would, and the code is asynchronous from the route down to the database driver. PSO adds two Python packages that give the service the behaviour every PSO runtime shares, so a client or an operator cannot tell it apart from a Spring Boot or ASP.NET Core service:

| Package | What it is | What you use from it |
|---|---|---|
| `pso-sdk` (import `pso`) | the framework-neutral kit shared with Django: settings from the environment, JWT validation, the problem catalog, the async service client, PSO Dispatch, the outbox relay, logs, metrics and tracing | `pso.http.ServiceClient`, `pso.dispatch.Dispatch`, `pso.problems` |
| `pso-fastapi` (import `pso_fastapi`) | the FastAPI integration: one `Pso` object that plugs the kit into the application's lifespan, middleware and dependencies | `Pso`, `require`, `principal`, `public`, `session`, `Outbox`, `ProblemException` |
| `pso-testing` (import `pso_testing`) | test-only helpers and the pytest plugin ([Testing](/backends/fastapi/testing)) | `TestIssuer`, `assert_problem`, `TestDispatch` |

The integration does not replace FastAPI. There is no PSO router, no base class for endpoints and no code generation at build time: `Pso` registers one pure ASGI middleware, a set of exception handlers and three probe routes on the `FastAPI` instance you create.

## What `pso create service` writes

```bash
pso create service billing --runtime fastapi
```

The command renders the template, registers the service in `pso.workspace.json` (port, prefix `/billing`, PostgreSQL, readiness path `/health/ready`), copies the development kit and locks the dependencies with `uv lock`. When `uv` is not installed it runs the same step in the pinned toolchain image (`--toolchain docker`). A fresh service looks like this:

```tree title="services/billing (pso create service billing --runtime fastapi)"
billing/
  pyproject.toml  # generated: exact versions of FastAPI, Pydantic, SQLAlchemy, Alembic, Uvicorn and the PSO wheels
  uv.lock  # generated: the full resolution with hashes; the image build fails when it is stale
  .python-version  # generated: 3.13
  Dockerfile  # generated: uv build stage, non-root runtime, migrations then the production server
  alembic.ini  # generated
  app/
    main.py  # generated: the FastAPI application and the Pso object
    db.py  # generated: the declarative base of your models
    routers/
      products.py  # generated: the reference CRUD API
    schemas/
      product.py  # generated: Pydantic request and response models
    models/
      product.py  # generated: the SQLAlchemy model
    services/
      product_service.py  # generated: business rules, paging, optimistic concurrency
    dispatch/  # generated: empty; Dispatch handlers go here
  migrations/
    env.py  # generated: Alembic on the PSO database settings
    script.py.mako  # generated
    versions/
      0001_create_pso_outbox.py  # generated: the pso_outbox table (every template)
      0002_create_products.py  # generated: the products table
  dispatch/
    billing.events.json  # generated: the Dispatch event contracts, empty at first
  tests/
    conftest.py  # generated: environment, test identity provider, SQLite session
    test_health.py  # generated: the service starts and answers through the PSO pipeline
    test_products.py  # generated: the API through the real pipeline
    test_product_schema.py  # generated: unit tests of the request rules
  .pso/
    vendor/python/  # generated, not committed: the PSO wheels
```

The application module is short because the PSO behaviour lives in the package:

```python title="app/main.py"
"""The billing service: a FastAPI application with the PSO capabilities plugged into its lifespan, middleware and dependencies."""

from pathlib import Path

from fastapi import FastAPI

from pso_fastapi import Pso

from app.routers import products

pso = Pso.from_environment(project_dir=Path(__file__).resolve().parents[1], service="billing")
app = FastAPI(title="billing", lifespan=pso.lifespan, docs_url=None if pso.settings.production else "/docs", redoc_url=None, openapi_url=None if pso.settings.production else "/openapi.json")
pso.install(app)

# every endpoint lives under the service prefix (PSO_SERVICE_PREFIX); the probes /health/* and /metrics stay outside it
app.include_router(products.router, prefix=pso.prefix)
```

- `Pso.from_environment` reads and validates the whole configuration once ([Configuration](/backends/fastapi/configuration)). Every problem is reported together and the process does not start.
- `pso.lifespan` opens the database engine when `PSO_DB_USER` is set, starts Dispatch consumers and the outbox relay, refuses to start when a route declares no access rule, and on shutdown drains requests before it stops consumers and closes connections.
- `pso.install(app)` adds the request pipeline (correlation id, trace context, security headers, body and rate limits, access decision, access log, metrics), RFC 9457 problem handlers, and `/health/live`, `/health/ready` and `/metrics`.
- The interactive documentation (`/docs`, `/openapi.json`) is switched off when `PSO_ENV=production`.

## Where your code goes

| You add | Put it in | Generator |
|---|---|---|
| an endpoint module (`APIRouter`) | `app/routers/` | `pso make:controller <name> --service billing` |
| request and response models | `app/schemas/` | `pso make:dto <name> --service billing` |
| a table mapping | `app/models/` (subclass `app.db.Base`) | `pso make:entity <name> --service billing` |
| business rules over a session | `app/services/` | `pso make:service <name> --service billing` |
| an ASGI middleware | `app/middleware/` | `pso make:middleware <name> --service billing` |
| a Dispatch consumer | `app/dispatch/` | `pso make:dispatch-handler <event> --service billing` |
| a typed client of another service | `app/clients/` | `pso make:client <service> --service billing` |
| a schema change | `migrations/versions/` | Alembic ([Database](/backends/fastapi/database)) |

A generated router is a starting point that already declares its access rule. You include it yourself, under the prefix:

```python title="app/routers/refunds.py"
"""Refunds endpoints. Include it in app/main.py: app.include_router(refunds.router, prefix=pso.prefix)."""

from fastapi import APIRouter, Depends

from pso_fastapi import require

router = APIRouter(prefix="/refunds", tags=["refunds"])


@router.get("", dependencies=[Depends(require("refunds:read"))])
async def list_refunds() -> list[dict[str, str]]:
    return []
```

Generators that have no meaning in FastAPI stop before writing anything and name the native equivalent. `pso make:repository`, for example, answers that the SQLAlchemy session already is the repository.

## Running it

| Goal | Command | What runs |
|---|---|---|
| development, with reload | `pso dev --service billing` | `uv run uvicorn app.main:app --reload` on the workspace port |
| development, with PostgreSQL and the identity provider in containers | `pso dev --service billing --with-dependencies` (needs `pso.infra.json`) | the same process, plus `.infra/env/<env>/billing.env` |
| tests | `pso test --service billing` | `uv run pytest` with the PSO category marker |
| a compile check | `pso build --service billing` | `uv sync --locked`, then `compileall` over `app` |
| the production image | `pso docker:build`, then `pso docker:up` | `alembic upgrade head`, then `python -m pso_fastapi.serve app.main:app` |

`--toolchain native|docker` (or `PSO_TOOLCHAIN`) chooses between the `uv` on your machine and the pinned image `ghcr.io/astral-sh/uv:0.13.10-python3.13-trixie-slim`; `pso doctor` shows which one a workspace uses. PSO does not install `uv` or Docker; `uv` itself selects (and, with its default settings, downloads) a Python 3.13 interpreter for the project.

The production server is not the development reloader. `pso_fastapi.serve` starts Uvicorn without the `Server` header, with inbound TLS and mutual TLS from `PSO_TLS_*`, `PSO_WORKERS` processes (default 1) and a graceful shutdown of `PSO_SHUTDOWN_GRACE_SECONDS` (default 20). The image runs as user `10001` with `PSO_ENV=production`.

## How it fits the workspace

The service owns its endpoints under its prefix and checks every token itself. The orchestrator forwards public routes to it by name and may check scopes early, but that check is a convenience: the FastAPI dependencies are the authoritative boundary ([Security](/backends/fastapi/security)). Another service reaches it by name through `PSO_UPSTREAM_BILLING` ([HTTP client](/backends/fastapi/http-client)), and events travel through PSO Dispatch with the same envelope as every other runtime ([Dispatch](/backends/fastapi/dispatch)).

## What you will see (expected)

`pso dev --service billing` in a workspace without `pso.infra.json` gives the service a development identity and starts Uvicorn. The JSON lines are the PSO logger; the `INFO:` lines are Uvicorn's own:

```text evidence="expected"
[pso] billing: development identity: PSO_JWT_ALGORITHMS, PSO_JWT_AUDIENCE, PSO_JWT_ISSUER, PSO_JWT_JWKS_URI
[pso] billing: no database configured (PSO_DB_HOST is not set): its data endpoints fail until one is. Start the workspace's PostgreSQL with `pso dev --with-dependencies`, or set PSO_DB_HOST, PSO_DB_PORT, PSO_DB_NAME, PSO_DB_USER and PSO_DB_PASSWORD in the service's .env
[billing] INFO:     Uvicorn running on http://0.0.0.0:8081 (Press CTRL+C to quit)
[billing] {"ts": "...", "level": "info", "logger": "pso", "message": "service started", "service": "billing", "prefix": "/billing", "tls": false, "dispatch": "disabled"}
Ready:
  billing            http://127.0.0.1:8081      READY/UP
```

## Limits and what goes wrong

- **`--template empty`** leaves out the product router, schema, model, service, the `0002` revision and their tests; `app/main.py` and `migrations/env.py` do not mention them. The service starts, keeps the `pso_outbox` revision, and `pso test` runs `test_health.py`.
- **No database at level 0.** Without `pso.infra.json`, `pso dev` gives the service no `PSO_DB_*` settings (it says so at start, as above), so every products request answers `500` and the log names `pso_sessions`. Use `--with-dependencies` ([Database](/backends/fastapi/database)). The name and the prefix come from the workspace in every mode.
- A route without `require(...)`, `principal` or `public` stops the application at start-up. This is deliberate ([Security](/backends/fastapi/security)).
- What no runtime of this version generates is listed in [Runtimes: limits](/microservices/runtimes#limits-and-what-is-not-supported).
