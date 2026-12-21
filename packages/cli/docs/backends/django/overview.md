---
title: Django services
description: What PSO gives a Django service, what `pso create service --runtime django` generates, where your code goes and how the service runs in development and in containers.
order: 1
keywords: [django, django rest framework, drf, python, pso-sdk, pso-django, pso-testing, uv, gunicorn, runserver, project structure]
related: [backends/runtimes, backends/django/configuration, backends/django/database, backends/django/security, backends/django/http-client, backends/django/dispatch, backends/django/testing]
---
> [!STATUS]
> **Distribution:** the Python packages (`pso-sdk`, `pso-django`, `pso-testing`) are not on PyPI. They ship as wheels with the CLI and are copied into each service's `.pso/vendor/python`.

A Django service in a PSO workspace is an ordinary Django 5.2 LTS project with Django REST framework (DRF). PSO does not replace Django's models, migrations, URL configuration or test client. It adds what every PSO service must do the same way, whatever its runtime: bearer-token validation, deny by default, RFC 9457 problems, correlation ids, rate limits, health probes, metrics, calls to other services by name and PSO Dispatch events.

## The three packages

| Package | Where it is declared | What it does |
|---|---|---|
| `pso-sdk` (module `pso`) | `dependencies` | the runtime-neutral SDK shared with FastAPI: settings (`pso.settings`), JWT validation (`pso.security`), problems (`pso.problems`), the service client (`pso.http`), Dispatch (`pso.dispatch`), the outbox relay (`pso.outbox`) |
| `pso-django` (module `pso_django`) | `dependencies` | the Django side: an application (`pso_django`), the request middleware, the DRF authentication, permissions and exception handler, the database settings, probes, the outbox model and the `pso_worker` / `pso_outbox` commands |
| `pso-testing` (module `pso_testing`) | `dev` dependency group | a test identity provider, structured assertions, an in-memory Dispatch and the pytest plugin ([testing](/backends/django/testing)) |

The SDK is synchronous on the Django side: views are plain DRF views, the outbound client is `pso.http.SyncServiceClient`, and the only asynchronous part is the `pso_worker` process that consumes events.

`pso_django` builds one `PsoService` object when Django is ready (in `PsoConfig.ready()`). It reads the whole PSO environment once and fails start-up with every problem listed if something is wrong. Your code reaches it with `pso_django.apps.service()`.

## Create a service

```bash
pso create service billing --runtime django
```

The command writes the project, registers it in `pso.workspace.json` (runtime `django`, prefix `/billing`, a declared PostgreSQL database, the next free port), copies the PSO wheels into `.pso/vendor/python` and runs `uv lock`. The lock uses an installed `uv` (0.13.0 or newer) or, when there is none, the pinned toolchain image `ghcr.io/astral-sh/uv:0.13.10-python3.13-trixie-slim`. `--toolchain native|docker` chooses explicitly, and `--no-lock` skips the lock (the first `pso build` writes it).

```text evidence="expected"
created    Dockerfile
created    config/settings.py
...
created    products/views.py
created    pyproject.toml
registered "billing" in pso.workspace.json (port 8081)
PSO development kit 4 package(s) -> services/billing/.pso/vendor/python
locked the dependencies (installed tools)
```

```tree title="services/billing"
.dockerignore
.gitignore
.python-version          # 3.13
Dockerfile               # uv build stage, then a non-root runtime image (gunicorn)
manage.py
pyproject.toml           # exact pins; the PSO wheels come from .pso/vendor/python
uv.lock                  # written by uv lock
.pso/
  vendor/python/         # the PSO wheels (not committed)
config/
  __init__.py
  settings.py            # PSO middleware, DRF defaults, database from PSO_DB_*
  test_settings.py       # the test environment: SQLite, a test issuer
  urls.py                # probes at the root, the API under PSO_SERVICE_PREFIX
  wsgi.py
dispatch/
  billing.events.json    # the service's Dispatch event declarations (empty)
products/                # the reference CRUD: one Django application
  __init__.py
  apps.py
  migrations/
    __init__.py
    0001_initial.py
  models.py
  serializers.py
  services.py            # business rules
  urls.py
  views.py
  tests/
    __init__.py
    test_api.py
    test_rules.py
tests/
  __init__.py
  test_health.py         # the service starts and answers through the PSO pipeline
```

`products/` is the reference Product CRUD: the same API, scopes and problems as every other runtime ([database](/backends/django/database) walks through it). It is a working example to copy or delete. `--template empty` leaves it out: `settings.py`, `urls.py` and the `Dockerfile` then do not mention it, and `pso test` runs `tests/test_health.py`.

## Where your code goes

The layout is Django's own: one application per business area, with the usual modules inside it.

| You write | Generator | File it writes |
|---|---|---|
| a new business area (a Django application) | `pso make:app invoices --service billing` | `invoices/` with `apps.py`, `models.py`, `urls.py`, `migrations/`, `tests/` |
| endpoints (a DRF view set) | `pso make:controller invoices --service billing` | `<app>/views_invoices.py` |
| request and response shapes (a serializer) | `pso make:dto invoice --service billing` | `<app>/serializers_invoice.py` |
| a table (a model, then a migration) | `pso make:entity invoice --service billing` | `<app>/models_invoice.py` |
| business rules (plain functions) | `pso make:service invoice --service billing` | `<app>/services_invoice.py` |
| a request hook (after `PsoMiddleware`) | `pso make:middleware audit --service billing` | `<app>/middleware.py` |
| an event consumer | `pso make:dispatch-handler <event> --service billing` | `<app>/handlers.py` |
| a client of another service | `pso make:client orders --service billing` | `clients/orders.py` |

`<app>` is the only application of the service (`products` in a new one). Each generated file says in its docstring where to register it: a view set in the app's `urls.py`, a model imported in `models.py`, a middleware in `MIDDLEWARE`.

`pso make:app` also registers the new application: it adds it to `INSTALLED_APPS`, includes its `urls.py` under the service prefix in `config/urls.py` and adds a `COPY <app> <app>` line to the `Dockerfile`, each only when it is not there yet (the output lists them as `updated`). The other generators write files only. The `clients/` folder that `pso make:client` creates still needs its own `COPY clients clients` line in the `Dockerfile`.

`pso make:repository` is refused: the Django model manager already is the repository, so query it from a service function.

## Run it

`pso dev` starts the service with Django's development server (`python manage.py runserver 0.0.0.0:<port>`, with reload), after `uv sync --locked`. Without an installed `uv` it runs the same command in the toolchain image, publishes the port on `127.0.0.1` only, and rewrites `localhost` in the PSO variables to the Docker host.

Two settings have no default and must reach the process: `PSO_SERVICE_NAME` (the start-up fails without it) and a PostgreSQL database (`/health/ready`, which `pso dev` waits for, answers `503` until the database answers). `pso dev` always passes the name and the prefix from `pso.workspace.json`. The database comes from a workspace with an infrastructure contract (`pso infra:init`):

```bash
pso infra:init
pso infra:apply
pso dev --service billing --with-dependencies   # billing-db in Docker, then billing
```

In a workspace without `pso.infra.json`, `pso dev` says at start that no database is configured. Give it in the service's own `services/billing/.env`, which `pso dev` reads ([environment files](/operations/local/environment-configuration)):

```ini title="services/billing/.env (yours: add .env to .gitignore)"
PSO_DB_HOST=127.0.0.1
PSO_DB_USER=billing
PSO_DB_PASSWORD=change-me
```

`runserver` does not apply migrations. Run them once, with the same variables, before the first request ([database](/backends/django/database#apply-migrations)).

The container image is the production path. `pso docker:build` copies the PSO wheels into the build context and builds the `Dockerfile`. The image runs `python manage.py migrate --noinput` and then `python -m pso_django.serve config.wsgi:application`: gunicorn configured from the PSO environment (port, TLS and mutual TLS from `PSO_TLS_*`, `PSO_WORKERS` processes, default 2, and a graceful timeout of `PSO_SHUTDOWN_GRACE_SECONDS`, default 20). It runs as user 10001. When Dispatch is enabled, the generated topology adds a `billing-worker` container of the same image running `python manage.py pso_worker` ([dispatch](/backends/django/dispatch)).

## How it fits the workspace

The orchestrator routes `/billing/**` to the service under its declared prefix and forwards the caller's token on guarded routes. The service validates that token again: the orchestrator's check is an early filter, not the service's security ([security integration](/backends/security-integration)). Other services reach it by name through `PSO_UPSTREAM_BILLING`, and it reaches them the same way ([HTTP client](/backends/django/http-client)).

| Command | What it runs for a Django service |
|---|---|
| `pso build --service billing` | `uv sync --locked`, then `manage.py check --deploy --fail-level ERROR` with the test settings |
| `pso test --service billing` | `uv run pytest` with the category marker ([testing](/backends/django/testing)) |
| `pso dev` | `manage.py runserver` |
| `pso docker:build` | the image above |

## Common mistakes

- Starting the service outside PSO (a bare `manage.py` command) without `PSO_SERVICE_NAME`: start-up stops with `PSO_SERVICE_NAME must be the kebab-case service name`. `pso dev` and `pso make:migration` set it.
- Adding an application or `clients/` and forgetting the `Dockerfile`: tests pass locally, and the image fails with `ModuleNotFoundError`.
- Moving `PsoMiddleware` from the first position of `MIDDLEWARE`, or replacing the DRF defaults: Django's system checks stop the service (`pso.E001` to `pso.E004`, see [security](/backends/django/security#the-system-checks)).

## Limits

- With more than one application, `pso make:controller`, `make:dto`, `make:service` and `make:dispatch-handler` cannot choose one (they refuse `--app`); `make:entity` and `make:middleware` accept `--app <name>`.
- What PSO does not generate for any runtime is listed in [Backend runtimes](/backends/runtimes#limits-and-what-is-not-supported).
