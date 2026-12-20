---
title: Laravel services
description: What PSO gives a Laravel 13 service, the files `pso create service --runtime laravel` writes, where your code goes and how the service runs in development and in containers.
order: 1
keywords: [laravel, php, pso/laravel, composer, artisan, frankenphp, eloquent, service, runtime]
related: [backends/laravel/configuration, backends/laravel/database, backends/laravel/security, backends/laravel/http-client, backends/laravel/dispatch, backends/laravel/testing, microservices/runtimes]
prerequisites: [microservices/runtimes]
---
> [!STATUS]
> **Distribution:** `pso/laravel` and `pso/testing` are not on Packagist. They ship with the CLI's development kit and are copied into each service's `.pso/vendor/composer` folder, which Composer reads as an artifact repository.

A Laravel service in a PSO workspace is an ordinary Laravel 13 application on PHP 8.4. You write controllers, Form Requests, API Resources, Eloquent models and migrations as any Laravel developer would. PSO adds one Composer package, `pso/laravel`, that gives the service the behaviour every PSO runtime shares: deny-by-default JWT validation, RFC 9457 problems, the service prefix, rate limiting, health probes, metrics, redacted JSON logs, calls to other services by name, and PSO Dispatch.

The point of the package is that the gateway, the other services and the operators can treat a Laravel service exactly like a Spring Boot or ASP.NET Core one, while its code stays idiomatic Laravel. The shared contracts are described on [Backend runtimes](/microservices/runtimes); this group explains how the Laravel kit implements them.

## The kit

| Package | Where it is used | What it provides |
|---|---|---|
| `pso/laravel` | `require` in `composer.json` | `Pso\Laravel\Pso` (the hooks of `bootstrap/app.php`), the `PsoServiceProvider` (auto-discovered), the `pso.auth`, `pso.scopes` and `pso.roles` middleware, `ServiceClient`, `Outbox`, `Handlers` and the Artisan commands `pso:serve`, `pso:work`, `pso:outbox-failed`, `pso:outbox-replay` |
| `pso/testing` | `require-dev` | `PsoAssertions`, `TestIssuer` and `TestDispatch` for PHPUnit ([testing](/backends/laravel/testing)) |

The kit reads all of its settings from the neutral PSO environment (`PSO_SERVICE_NAME`, `PSO_JWT_*`, `PSO_DB_*`, `PSO_UPSTREAM_*`, `PSO_DISPATCH_*` and the rest), the same variables every native runtime reads. `PsoSettings::fromEnvironment()` checks them all when the application boots and stops it with every problem listed together, so a misconfigured service never starts half-secured ([configuration](/backends/laravel/configuration)).

The whole integration fits in three lines of `bootstrap/app.php`. This is the generated file:

```php title="bootstrap/app.php"
<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Pso\Laravel\Pso;

// PSO hooks into Laravel's own application configuration: the service prefix (PSO_SERVICE_PREFIX), the PSO middleware (correlation,
// limits, deny-by-default authentication, scopes) and RFC 9457 problems for every error.
return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__ . '/../routes/api.php', commands: __DIR__ . '/../routes/console.php', apiPrefix: Pso::prefix())
    ->withMiddleware(fn (Middleware $m) => Pso::middleware($m))
    ->withExceptions(fn (Exceptions $e) => Pso::exceptions($e))
    ->create();
```

- `Pso::prefix()` turns `PSO_SERVICE_PREFIX` into Laravel's `apiPrefix`, so every route of `routes/api.php` lives under the prefix the workspace declares.
- `Pso::middleware()` puts the PSO request pipeline first (correlation id, trace context, body-size and rate limits, security headers, access log, metrics), registers the `pso.*` middleware aliases and adds authentication to the `api` group. It also moves authentication and authorization ahead of route-model binding, so access is decided before anything reads the body or the database.
- `Pso::exceptions()` renders every exception as a PSO problem document.

## Create a service

From the workspace root:

```bash
pso create service billing --runtime laravel
```

The command copies the Laravel template, registers the service in `pso.workspace.json` with the next free port, the prefix `/billing` and `"db": "postgres"`, vendors the kit into `.pso/vendor/composer` and then locks the dependencies with `composer update --no-install`. That last step uses your local `php` and `composer` when they are new enough (PHP 8.3 or later, Composer 2.7 or later), otherwise the pinned PSO PHP toolchain image in Docker. `--toolchain native` or `--toolchain docker` forces the choice, and `--no-lock` skips the step (`pso build --service billing` locks later). `pso doctor` shows which tools were found.

The generated tree (the `.pso/vendor` copy of the kit is left out):

```tree title="services/billing"
.dockerignore
.gitignore
Dockerfile                                       # generated: FrankenPHP production image
artisan
composer.json                                    # generated: framework and PSO kit
phpunit.xml                                      # generated: test environment
app/
  Http/
    Controllers/ProductController.php            # generated: reference CRUD
    Requests/ProductRequest.php                  # generated: validation rules
    Resources/ProductResource.php                # generated: JSON shape
  Models/Product.php                             # generated: Eloquent model
  Providers/AppServiceProvider.php               # manual: register Dispatch handlers here
  Services/ProductService.php                    # generated: business rules
bootstrap/
  app.php                                        # generated: the three PSO hooks
  providers.php
config/
  app.php
  database.php                                   # generated: PSO_DB_* connection
database/migrations/
  0001_01_01_000001_create_cache_table.php       # generated: cache store
  2026_01_01_000001_create_products_table.php    # generated: products table
dispatch/billing.events.json                     # generated: Dispatch contracts, empty
public/index.php
routes/
  api.php                                        # manual: your routes, under the prefix
  console.php
storage/
tests/
  Feature/ProductApiTest.php                     # generated: HTTP tests
  TestCase.php
  Unit/ProductRulesTest.php                      # generated: validation rules
```

The product files are the reference CRUD API that every PSO runtime generates, so a new service answers real requests on day one ([database](/backends/laravel/database) walks through it). `--template empty` leaves them out for a service that starts from nothing.

## Where your code goes

The layout is Laravel's own; PSO adds no folders of its own to `app/`:

| You write | Put it in | Generator |
|---|---|---|
| a route | `routes/api.php`, inside a `pso.scopes:...` group | none (edit the file) |
| a controller | `app/Http/Controllers` | `pso make:controller invoices --service billing` |
| request validation | `app/Http/Requests` (a Form Request) | `pso make:request invoice --service billing` |
| the JSON shape of a response | `app/Http/Resources` (an API Resource) | `pso make:resource invoice --service billing` |
| business rules | `app/Services` | `pso make:service invoice --service billing` |
| an Eloquent model | `app/Models` | `pso make:entity invoice --service billing` |
| a middleware | `app/Http/Middleware` | `pso make:middleware audit --service billing` |
| a typed client of another service | `app/Clients` | `pso make:client catalog --service billing` |
| an event consumer | `app/Dispatch` | `pso make:dispatch-handler invoice.issued --service billing` |

Generators that only make sense in the Spring layout (`make:port`, `make:adapter`, `make:repository`, `make:mapper`, `make:guard`) are refused before anything is written, with the Laravel way to do it. Eloquent already is the repository, and authorization is declared on the route. For example, `pso make:controller invoices --service billing` writes:

```php title="app/Http/Controllers/InvoicesController.php"
<?php

namespace App\Http\Controllers;

use Illuminate\Http\JsonResponse;

/** Invoices endpoints. Register them in routes/api.php inside a group with ->middleware('pso.scopes:invoices:read'). */
class InvoicesController
{
    public function index(): JsonResponse
    {
        return new JsonResponse([]);
    }
}
```

## Run it

`pso dev` starts every service of the workspace. For a Laravel service it runs `composer install` and then Laravel's development server, `php artisan serve --host=0.0.0.0 --port=<port>`, natively or in the PHP toolchain image (`--toolchain`). Its output is prefixed with the service name and copied to `.infra/work/logs/billing.log`. The service is ready when `/health/ready` answers 200.

```bash
pso dev --service billing
pso dev:token --scopes products:read        # a development token for protected routes
```

The development server is a convenience. Production runs `php artisan pso:serve`, which writes a Caddyfile from the PSO environment (port, TLS, mutual TLS) and replaces itself with FrankenPHP, so `SIGTERM` reaches the server directly and requests in flight finish. The generated `Dockerfile` builds that image: dependencies installed exactly as locked in `composer.lock`, a non-root user (UID 10001), `PSO_ENV=production` and `LOG_CHANNEL=pso`. Its start command runs `php artisan migrate --force` and then `pso:serve`. When Dispatch is enabled, the same image also runs as a `billing-worker` container with `php artisan pso:work` ([dispatch](/backends/laravel/dispatch)).

```bash
pso build --service billing          # composer install --dry-run and artisan route:list
pso docker:build --service billing   # the production image
```

## How it fits the workspace

The orchestrator forwards a request for `/billing/...` to the service without touching the path. The Laravel service applies the prefix itself and checks the bearer token again; it never trusts the gateway's decision ([why the service validates again](/decisions/gateway-or-service-validation)). The probes `/health/live` and `/health/ready` and the `/metrics` endpoint sit outside the prefix and need no token, so the orchestrator, Docker and Studio can watch the service the same way they watch every other runtime.

## Limits and common mistakes

- **No `pso.infra.json`, no prefix.** Without an infrastructure contract, `pso dev` gives the service only `PORT`, `HOST` and the development identity. `PSO_SERVICE_PREFIX` is not set, so the routes answer at `/products` instead of `/billing/products`. Run `pso infra:init` and `pso infra:apply` (the environment file then supplies the prefix and the database), or set the variables in `services/billing/.env` ([configuration](/backends/laravel/configuration#development-values)).
- **`--template empty` leftovers.** In this version the empty template still leaves the product routes in `routes/api.php` and `tests/Unit/ProductRulesTest.php`, which refer to the removed product classes. Delete both before the first build.
- **`artisan serve` in a container.** It is a single-process development server without TLS. Images use `pso:serve`.
- **Business logic in controllers.** Keep controllers thin and put rules in `app/Services`, as the reference CRUD does. Tests of the rules then need no HTTP.
- Other PHP frameworks (Symfony, Slim) are not generated. See [what is not supported](/microservices/runtimes#limits-and-what-is-not-supported).

## Next steps

- [Configuration and environment variables](/backends/laravel/configuration)
- [Security: JWT, scopes and problems](/backends/laravel/security)
- [Database and the reference CRUD](/backends/laravel/database)
