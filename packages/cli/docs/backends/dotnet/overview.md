---
title: ASP.NET Core services
description: What PSO gives an ASP.NET Core service, the project that pso create service --runtime dotnet generates, where your code goes and how the service runs inside a workspace.
order: 1
keywords: [asp.net core, dotnet, .net 10, Pso.AspNetCore, Pso.EntityFrameworkCore, nuget, kestrel, program.cs, create service]
related: [microservices/runtimes, backends/dotnet/configuration, backends/dotnet/database, backends/dotnet/security, backends/dotnet/testing]
---
> [!STATUS]
> **Distribution:** the `Pso.*` NuGet packages are not published on nuget.org. They ship with the CLI and are copied into each service's `.pso/vendor/nuget` folder.

An ASP.NET Core service in a PSO workspace is an ordinary .NET 10 web project. It uses controllers, Entity Framework Core, xUnit, `dotnet build` and `dotnet test`, like any other. PSO adds a small set of NuGet packages, the *kit*. The kit reads the same environment variables as every other PSO runtime and applies the same security, error and messaging contracts. Because of that, the orchestrator, other services and the infrastructure engine can't tell a .NET service from a Spring Boot one.

## The kit

| Package | What it gives the service |
|---|---|
| `Pso.AspNetCore` | `builder.AddPso()` and `app.UsePso()`: configuration from the PSO environment, Kestrel TLS and mutual TLS, JWT validation with deny-by-default authorization, `[RequireScopes]`, RFC 9457 problems for every error, the redacted JSON log, correlation ids, rate limiting, health probes, `/metrics`, graceful shutdown, `IPsoServiceClient` for calls to other services, and the PSO Dispatch runtime |
| `Pso.EntityFrameworkCore` | `pso.AddPsoDatabase<TContext>()`: the database readiness check, the transactional outbox (`IPsoOutbox`), its relay and the operator commands |
| `Pso.Dispatch.Redis`, `Pso.Dispatch.RabbitMQ`, `Pso.Dispatch.Kafka` | one broker transport each, added by `pso dispatch:install` ([Dispatch](/backends/dotnet/dispatch)) |
| `Pso.Testing` | test-only helpers: `TestIssuer`, `TestDispatch`, `PsoAssert` ([Testing](/backends/dotnet/testing)) |

The kit adds to ASP.NET Core and never replaces it. Authentication uses the framework's JWT bearer handler, authorization uses its policies, and health checks use `Microsoft.Extensions.Diagnostics.HealthChecks`. Your controllers, filters and middleware work as they would in any other ASP.NET Core application.

Versions are pinned centrally in `Directory.Packages.props`, and the complete resolution is locked in `packages.lock.json`. `nuget.config` maps every `Pso.*` package to the vendored folder and everything else to nuget.org, so a package named `Pso.*` can never be fetched from a public feed by mistake.

## Create a service

From the workspace root:

```bash
pso create service billing --runtime dotnet
```

```text evidence="expected"
created    .config/dotnet-tools.json
created    .dockerignore
...
created    src/Billing/Program.cs
...
registered "billing" in pso.workspace.json (port 8081)
PSO development kit 6 package(s) -> services/billing/.pso/vendor/nuget
locked the dependencies (toolchain image mcr.microsoft.com/dotnet/sdk:10.0.404-noble)
```

The last line depends on your machine. With a .NET SDK 10.0.100 or later installed, the lock is written with it ("installed tools"). Without one, PSO runs the same `dotnet restore` in the pinned SDK image, which needs Docker. If neither is available, the files are still complete, and the first `pso build` or `pso test` writes the lock. `--toolchain native|docker` forces one of the two modes, and `--no-lock` skips the step.

The service is registered with a port (the next free one from 8081), a prefix derived from its name (`/billing`), `"db": "postgres"` and the readiness path `/health/ready`:

```json title="pso.workspace.json (excerpt)"
{
  "name": "billing",
  "path": "services/billing",
  "runtime": "dotnet",
  "role": "service",
  "prefix": "/billing",
  "db": "postgres",
  "port": 8081,
  "health": "/health/ready"
}
```

## What is generated

```tree title="services/billing"
.config/dotnet-tools.json        # dotnet-ef, pinned (EF Core migrations)
.pso/vendor/nuget/               # the PSO kit (not committed; recreated by pso build)
Billing.slnx                     # the solution: the service and its tests
Directory.Build.props            # net10.0, nullable, warnings as errors, locked restore
Directory.Packages.props         # every package version, in one place
Dockerfile                       # SDK build stage, aspnet runtime stage, non-root
global.json                      # SDK 10.0.100 or a later feature band
nuget.config                     # Pso.* from .pso/vendor/nuget, the rest from nuget.org
src/Billing/
  Billing.csproj
  Program.cs                     # AddPso / UsePso, the DbContext, the endpoints
  appsettings.json               # logging levels only
  packages.lock.json
  Contracts/ProductContracts.cs  # request, response and page records
  Controllers/ProductsController.cs
  Data/BillingDbContext.cs       # the EF Core model and the pso_outbox table
  Data/Migrations/               # EF Core migrations (InitialCreate)
  Domain/Product.cs              # the entity
  Services/ProductService.cs     # business rules
  dispatch/billing.events.json   # Dispatch event declarations (empty)
tests/Billing.Tests/
  Billing.Tests.csproj
  HealthTests.cs                 # the service starts and answers through the PSO pipeline
  ProductContractTests.cs        # unit tests of the response mapping
  ProductsApiTests.cs            # the API through the real pipeline, on SQLite
```

The `src/Billing` project is a working reference CRUD for products. It exposes the same API as the Spring Boot, Laravel, FastAPI and Django templates, with the same scopes and the same problem responses. [Backend runtimes](/microservices/runtimes#the-same-endpoint-in-each-runtime) compares it with the other runtimes, and [Database](/backends/dotnet/database) walks through its layers. `--template empty` leaves the product files and `Data/Migrations/` out, and the shared files (`Program.cs`, the `DbContext`) do not mention products: the service builds and `pso test` runs `HealthTests.cs`.

## Program.cs

Everything PSO does is set up in two calls. This is the generated file:

```csharp title="src/Billing/Program.cs"
using Microsoft.EntityFrameworkCore;
using Pso;
using Pso.EntityFrameworkCore;
using Billing.Data;
using Billing.Services;

var builder = WebApplication.CreateBuilder(args);

// PSO: configuration from the PSO environment, Kestrel TLS / mutual TLS, JWT validation and deny-by-default authorization, RFC 9457
// problems, the redacted JSON log, rate limiting, service clients, health checks and (when enabled) PSO Dispatch as a hosted service.
var pso = builder.AddPso();
// pso:dispatch-provider (pso dispatch:install adds the provider of the workspace here, e.g. pso.AddRedisDispatch();)

builder.Services.AddDbContext<BillingDbContext>(o => o.UseNpgsql(pso.Settings.Database.ConnectionString));
pso.AddPsoDatabase<BillingDbContext>();
builder.Services.AddScoped<ProductService>();
builder.Services.AddControllers();

var app = builder.Build();
app.UsePso();
app.MapPsoGroup().MapControllers(); // every endpoint under the service prefix (PSO_SERVICE_PREFIX)

// schema changes are EF Core migrations (dotnet ef migrations add <Name>); the service applies the pending ones when it starts
if (app.Configuration["PSO_DB_MIGRATE"] != "false")
{
    using var scope = app.Services.CreateScope();
    await scope.ServiceProvider.GetRequiredService<BillingDbContext>().Database.MigrateAsync();
}

await app.RunAsync();

/// <summary>The entry point type, visible to the integration tests (WebApplicationFactory).</summary>
public partial class Program;
```

- **`builder.AddPso()`** reads and validates the whole PSO environment once (`PsoSettings.FromEnvironment`). An invalid value stops start-up with a `PsoConfigurationException` that lists every problem together ([Configuration](/backends/dotnet/configuration)). It returns a `PsoBuilder`, which is where you register Dispatch handlers and the database integration.
- **`app.UsePso()`** puts the PSO middleware first, then the problem handlers, CORS (only when origins are configured), authentication and authorization. It also maps `/health/live`, `/health/ready` and `/metrics`. These three paths are public and stay **outside** the service prefix, so probes don't need to know it.
- **`app.MapPsoGroup()`** is a route group at `PSO_SERVICE_PREFIX`. Map your controllers or minimal API endpoints on it. Don't add the prefix to `[Route]` attributes: `ProductsController` says `[Route("products")]` and answers at `/billing/products`.

## Where your code goes

| You write | Put it in | Generator |
|---|---|---|
| an HTTP endpoint | `Controllers/` (an `[ApiController]`), or a minimal API on `app.MapPsoGroup()` | `pso make:controller invoices --service billing` |
| request and response bodies | `Contracts/` (records with validation attributes) | `pso make:dto invoice --service billing` |
| business rules | `Services/` (a scoped class) | `pso make:service invoice --service billing` |
| an entity | `Domain/`, mapped in `Data/BillingDbContext.cs` | `pso make:entity invoice --service billing` |
| a schema change | `Data/Migrations/` | `dotnet ef migrations add` ([Database](/backends/dotnet/database#migrations)) |
| a middleware | `Middleware/`, added after `app.UsePso()` | `pso make:middleware audit --service billing` |
| an event consumer | `Dispatch/` | `pso make:dispatch-handler <event> --service billing` |
| a client of another service | `Clients/` | `pso make:client <service> --service billing` |

A generator writes the file in its folder and namespace. It doesn't register a service or map an entity for you; the comment at the top of each generated file says what to add to `Program.cs` or the `DbContext`. Kinds that have no meaning in ASP.NET Core (`make:repository`, `make:port`, `make:mapper`, `make:guard`) are refused before anything is written, and the message names the ASP.NET Core equivalent. The `DbContext` already acts as the repository, and authorization is declared on the endpoint.

## Build, test and run

```bash
pso build --service billing        # restore, then dotnet build -c Release
pso test --service billing         # dotnet test (xUnit v3), reported in the PSO format
pso dev --docker --service billing # the service in its container, with its database
```

Each command uses the installed .NET SDK when it is 10.0.100 or later, and otherwise the pinned image `mcr.microsoft.com/dotnet/sdk:10.0.404-noble`. PSO never installs .NET. `pso doctor` shows which one this machine will use ([tools](/microservices/runtimes#tools-installed-or-the-pinned-toolchain-image)).

`pso dev --docker` builds the image from the generated `Dockerfile` and starts the service next to its PostgreSQL. It runs over TLS, with the certificates and environment the infrastructure engine wrote for the local environment. Run `pso infra:init` and `pso infra:apply` once first ([development environment](/devops/development-environment)). The image runs as the non-root user of the official .NET image. `pso docker:build` and `pso docker:up` are the same steps without following the logs.

Without `--docker`, `pso dev` starts the service as a local process with `dotnet watch run --project src/Billing --non-interactive`, so code changes reload. Keep these points in mind:

- `pso dev` gives the service `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` from `pso.workspace.json`, and the workspace's development identity (`PSO_JWT_*`), with or without `pso.infra.json`. A `.env` file cannot replace the name or the prefix.
- `pso dev` does not start a database for a .NET service. Without `PSO_DB_HOST` it says so when the service starts. Add `--with-dependencies` (which needs `pso.infra.json`): it starts the service's PostgreSQL container and passes the `PSO_DB_*` variables from `.infra/env/<env>/billing.env`. Or set the `PSO_DB_*` variables in `services/billing/.env.development` for a PostgreSQL of your own.

## How it fits the workspace

The orchestrator reaches the service at its port and prefix, both recorded in `pso.workspace.json`. It forwards a request with the caller's verified token, and the service checks the token again ([security integration](/microservices/security-integration)). The service validates tokens itself and doesn't trust the network.

The service also takes part in the shared tooling. `pso validate` and `pso dispatch:validate` read its `dispatch/*.events.json`. `pso make:client` reads the contracts of the services it calls. `pso infra:apply` writes its certificates, secrets and environment files. `pso test` runs its tests next to every other project's.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `invalid PSO configuration:` and a list at start-up | a `PSO_*` variable is missing or wrong; each line names the variable ([Configuration](/backends/dotnet/configuration#start-up-validation)) |
| every endpoint answers `404` under `/billing/...` but works at `/products` | the process was started outside PSO without `PSO_SERVICE_PREFIX`; `pso dev` sets it from the workspace |
| a locked restore fails (CI, image build) after you added a package | `packages.lock.json` no longer matches the project: run `dotnet restore --force-evaluate` (what PSO runs to lock) and commit the lock file |
| `the lock file could not be updated` after creating the service | neither the .NET SDK nor Docker was available; `pso doctor` shows what is missing |
| `Failed to connect to 127.0.0.1:5432` and exit code 134 | the service applies its migrations at start-up and no PostgreSQL answered ([Database](/backends/dotnet/database#a-database-for-development)) |

A service-specific development command replaces the generated one, and `pso dev` runs it as given, with the installed SDK rather than the toolchain image. For example, to pass your own options to `dotnet watch`:

```json title="pso.workspace.json (the billing entry, excerpt)"
{
  "name": "billing",
  "runtime": "dotnet",
  "dev": {
    "command": ["dotnet", "watch", "run", "--project", "src/Billing", "--non-interactive"]
  }
}
```

## What is not supported

PSO generates no other .NET project shapes: no Razor Pages, Blazor, gRPC or worker-only template. The generated project is a single web API. You can add projects to the solution yourself. Other limits shared by every runtime are listed in [Backend runtimes](/microservices/runtimes#limits-and-what-is-not-supported).

## Next steps

- [Configuration](/backends/dotnet/configuration): every variable the kit reads
- [Security](/backends/dotnet/security): tokens, scopes and problems
- [Database](/backends/dotnet/database): EF Core, migrations and the reference CRUD
- [Testing](/backends/dotnet/testing): xUnit, `Pso.Testing` and `pso test`
