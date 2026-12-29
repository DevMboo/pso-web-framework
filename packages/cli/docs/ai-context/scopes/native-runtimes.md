---
title: "Task: work with a native backend runtime"
description: Exact rules for ASP.NET Core, Laravel, FastAPI and Django services in a PSO workspace.
order: 41
scope: native-runtimes
base: false
requires: [microservices]
keywords: [ai, task, dotnet, laravel, fastapi, django, runtime]
---
- Create with `pso create service <name> --runtime dotnet|laravel|fastapi|django`. Spring Boot is the default and needs no flag. The orchestrator is always Node. The runtime is stored in `pso.workspace.json`; `pso build|test|dev --service <name>` and `make:*` pick it up automatically.
- Use the ecosystem's own conventions: .NET (controllers, EF Core migrations with `dotnet ef`, xUnit, `Directory.Packages.props` versions), Laravel (controllers, Form Requests, API Resources, Eloquent, migrations, PHPUnit), FastAPI (routers, Pydantic schemas, SQLAlchemy 2, Alembic, pytest), Django (apps via `pso make:app`, DRF view sets and serializers, migrations, pytest-django).
- Never add floating versions. Pin exact versions and keep the lock file (`packages.lock.json`, `composer.lock`, `uv.lock`) committed. PSO packages come from `.pso/vendor/<ecosystem>`: do not replace them with copied code.
- Configuration is the neutral PSO environment (`PSO_JWT_*`, `PSO_DB_*`, `PSO_TLS_*`, `PSO_DISPATCH_*`, `PSO_SECRET_FILES`). Do not hard-code secrets or read them from other variables.
- Endpoints are deny by default: declare the scopes required by each route with the SDK (`[RequireScopes]`, `RequireScopes` middleware, `require(...)` dependency, DRF permission). Errors are RFC 9457 Problem Details from the SDK; do not hand-roll error bodies.
- Tools run natively or in the pinned toolchain image (`--toolchain`, `pso doctor`). Never instruct the user to install a global runtime as a side effect.
- Dispatch: `pso dispatch:install <provider> --service <name>`, `pso make:dispatch-event <name> [--consume-only]` and `pso make:dispatch-handler <name>` (generated and registered in the runtime), then enable it in `dispatch/pso.dispatch.json`. Laravel and Django consume in the worker process (`pso:work`, `pso_worker`).
- Tracing is in the SDK: set `OTEL_EXPORTER_OTLP_ENDPOINT` to export (server, client, Dispatch producer/consumer spans, W3C traceparent, trace ids in logs); never add another tracing library or record bodies, headers or tokens on spans.
- Channels (browsers): `pso channels:enable --service <name>` (after `dispatch:install`) writes the `channels.publish` contract; publish with the SDK (`outbox.AddChannelEvent` / `IPsoChannels.PublishAsync`, `$outbox->publishChannel`, `publish_channel`, Rust `dispatch.store_channel` / `dispatch.publish_channel`), durable through the outbox for data changes. The channel must list the service with `--publisher`. Never open a socket or call the orchestrator from a service.
- The PSO packages of each runtime ship with the CLI in `node_modules/@pso/cli/dependency/` (`dotnet/nuget`, `php/composer`, `python/wheels`, with `kit.json` holding their SHA-256); the CLI copies the ones a service needs into `.pso/vendor/<ecosystem>`. `PSO_SDK_DIR` points at another kit. In the framework repository the kit is built into `dependency/` by `node support/scripts/build-sdks.mjs`.
