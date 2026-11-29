---
title: Backend runtimes
description: Spring Boot stays the default; ASP.NET Core, Laravel, FastAPI and Django services are created, built, tested, run and deployed by the same CLI, each with its ecosystem's own tools and practices, behind the same PSO security, observability and messaging contracts.
order: 20
status: implemented
keywords: [runtime, spring boot, dotnet, asp.net core, laravel, php, fastapi, django, python, toolchain, sdk, nuget, composer, uv]
related: [microservices/project-structure, microservices/persistence, dispatch/overview, reference/environment-variables]
---
> [!STATUS]
> **Implemented and verified (0.3.0).** Each runtime is created, built and tested through the CLI. A heterogeneous Docker stack (edge, Node orchestrator, the four native services with mutual TLS, PostgreSQL, the development identity provider) passed its end-to-end checks, and Dispatch interoperability was checked between Node, Spring Boot, ASP.NET Core, Laravel, FastAPI and Django on Redis, RabbitMQ and Kafka (every producer to every consumer, plus refused forged publishers). The same five runtimes ran behind Keycloak and PSO Edge with the Angular and Vue shells in real Chrome, and were deployed to an isolated Linux host over SSH with mutual TLS, verification and rollback.

A workspace can mix runtimes. The **orchestrator is always the Node orchestrator**, and **Spring Boot is the default** for services: `--runtime` is optional and a workspace created with 0.2 keeps working unchanged.

```bash
pso create service orders                      # Spring Boot (default)
pso create service billing --runtime dotnet    # ASP.NET Core (.NET 10 LTS)
pso create service inventory --runtime laravel # Laravel 13 on PHP 8.4
pso create service intelligence --runtime fastapi
pso create service reports --runtime django    # Django 5.2 LTS + Django REST framework
```

An unknown runtime is refused before any file is written. The runtime is recorded in `pso.workspace.json`, so `pso build`, `pso test`, `pso dev`, the `make:*` generators, Docker and the infrastructure commands find it on their own.

## What each runtime is built with

| Runtime | Framework | Packages and lock | Data | Tests | Production server |
|---|---|---|---|---|---|
| `spring-boot` | Spring Boot (Java 21+) | Maven | JPA / Flyway | JUnit | the Spring Boot jar |
| `dotnet` | ASP.NET Core, .NET 10 LTS | NuGet, central package management, `packages.lock.json` | EF Core + migrations (Npgsql) | xUnit v3 | Kestrel, non-root |
| `laravel` | Laravel 13, PHP 8.4 | Composer, `composer.lock` | Eloquent + migrations | PHPUnit | FrankenPHP, non-root |
| `fastapi` | FastAPI, Python 3.13 | `pyproject.toml` + `uv.lock` | SQLAlchemy 2 + Alembic | pytest | Uvicorn, non-root |
| `django` | Django 5.2 LTS + DRF | `pyproject.toml` + `uv.lock` | Django ORM + migrations | pytest-django | Gunicorn, non-root |

Every direct dependency is pinned to an exact version and the full resolution is locked. No floating versions are generated. Each runtime gets the same reference Product CRUD as the Spring template, with the same API, the same Problem Details and the same scopes, so a client cannot tell them apart.

## Tools: installed, or the pinned toolchain image

The CLI uses the ecosystem's own tool (`dotnet`, `php` + `composer`, `uv`) when it is installed and new enough. Otherwise it runs the same command in a pinned toolchain image (Docker), with the project mounted. **PSO never installs a language runtime or changes your system.** Choose explicitly with `--toolchain native|docker` or `PSO_TOOLCHAIN`. `pso doctor` shows, for every runtime, which tools it found and what will be used:

```text evidence="expected"
missing dotnet     not found  (dotnet: .NET SDK (build, test, EF Core migrations), >= 10.0.100 - install: https://dotnet.microsoft.com/download/dotnet/10.0)
ok      => dotnet  toolchain image mcr.microsoft.com/dotnet/sdk:10.0.404-noble  (used by this workspace)
ok      php        8.5.11  (laravel: PHP (artisan, tests), >= 8.3.0)
```

## The PSO SDKs

Generated services consume versioned PSO packages, never copied source: `Pso.AspNetCore`, `Pso.EntityFrameworkCore` and `Pso.Dispatch.*` (NuGet), `pso/laravel` (Composer), and `pso-sdk`, `pso-fastapi` and `pso-django` (Python). They are vendored per service into `.pso/vendor/<ecosystem>` from the development kit that ships with the CLI. `PSO_SDK_DIR` points at another kit. Every SDK implements the same contracts:

- **Security.** JWT validation with asymmetric algorithms only, exact issuer, audience, required `exp` and `sub`, a JWKS access policy (private addresses refused unless approved, no redirects), scopes from `scope` and `scp`, roles from a configurable claim, deny by default, and access decided before the body is parsed.
- **Transport.** TLS and mutual TLS from `PSO_TLS_*`, and service-to-service clients with retries only for idempotent requests (or a POST with an `Idempotency-Key`).
- **Errors.** RFC 9457 Problem Details with the PSO member order and the shared catalog.
- **Operations.** Redacted JSON logs with correlation ids, rate limiting, health (`/health/live`, `/health/ready`), metrics, graceful shutdown, and secrets read from files (`PSO_SECRET_FILES`).
- **Messaging.** PSO Dispatch: the same envelope, signatures, idempotency, retry and dead letters as everywhere else (see [Dispatch in the native runtimes](/dispatch/native-runtimes)).

All of them read the same neutral environment (`PSO_SERVICE_NAME`, `PSO_JWT_*`, `PSO_DB_*`, `PSO_DISPATCH_*` and the rest; see the [environment variables](/reference/environment-variables)).

## Generators

`make:*` follows the runtime. `pso make:controller invoices --service billing` writes a C# controller, a Laravel controller, a FastAPI router or a DRF view set. A generator that has no meaning in a runtime (a Spring port or adapter, for example) fails **before** any file is written and names the native equivalent. Django applications are created with `pso make:app <name> --service <service>`.

## Limits and what is not supported

Other backend frameworks are not generated. A service written by hand in any language can still join the workspace as a registered upstream (see service registration). Local `pso dev` reload uses each framework's own development server. Production images are built with `pso docker:build` / `pso docker:up`.
