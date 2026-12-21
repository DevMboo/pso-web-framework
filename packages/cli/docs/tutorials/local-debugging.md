---
title: Diagnose a local workspace
description: Find why a request fails in a fixed order - declaration, process, policy - with the checks, health endpoints, logs and test runners of each backend (Spring Boot, ASP.NET Core, Laravel, FastAPI, Django), and real output of each.
order: 7
keywords: [tutorial, debugging, validate, diagnostics, studio, health, logs, correlation id, pso test, dev:env, spring boot, asp.net core, laravel, fastapi, django]
related: [getting-started/troubleshooting, studio/overview, reference/troubleshooting, operations/observability/logging, testing/running, tutorials/first-application]
---

When an endpoint fails, find out in this order: is the **declaration** valid, is the **process** running and healthy, and does the
request satisfy the **policy**. Each question has a command that answers it without guessing, and the order matters: a route that
is not declared looks exactly like an outage or a token problem from the outside.

The examples use the workspace of [Build your first application](/tutorials/first-application): the `catalog` service in your backend
and the `gateway` orchestrator, started with `pso infra:init --identity keycloak --runtime docker` and `pso docker:up --vendor`. Pick
your backend with the selector at the top of the page.

```flow title="The order of the questions"
[1 declaration] pso validate -> pso routes:inspect # is the route declared, and where does it go?
[2 process] pso services:health -> pso docker:logs # is the target running and healthy?
[3 policy] gateway log -> service log # was the request refused, and why? (same correlationId)
[4 code] pso test --service -> your code # does the service do what its tests say?
```

## 1. The declaration

```bash
pso validate
pso config:validate
pso security:check
pso routes:list
```

`validate` reads the workspace structure, the modules, the routes and the contracts statically, without starting anything; fix its
errors first, because a broken route is never partially active. `config:validate` checks the orchestrator's `pso.config.json`.
`security:check` checks the security settings for one environment (development by default); this is a run on a workspace without
`pso.infra.json`, where `pso dev` supplies the development identity:

```text evidence="verified"
$ pso security:check
environment: development (default; choose another with --env or PSO_ENV)
  catalog: configuration from the process environment
  orders: configuration from the process environment
  gateway: configuration from the process environment
INFO     SEC004 orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
         public route GET /products/options
         fix: Confirm this route should be unauthenticated
OK
This result is about "development". It says nothing about production: run `pso security:check --env production` where the production variables are set (a pipeline, the platform).
```

`SEC004` is information: `GET /products/options` is public by design. The last line matters: a clean development check says nothing
about production.

### Follow one route

`routes:inspect` takes a route id or the exact path as `routes:list` prints it, with `:id`, not the `{id}` of your controller:

```text evidence="verified"
$ pso routes:inspect /products/{id}
error: No route "/products/{id}"
hint: Use a route id or exact path; see `pso routes:list`

$ pso routes:inspect products.find
GET /products/:id  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/routes/api.php, services/catalog/app/Http/Controllers/ProductController.php
```

That was a Laravel workspace. Read the answer line by line: the target service and port, the guard and scopes the orchestrator
checks, the file that declares the route, its contract, and the files of the service that handle it. The handler is what differs
per backend:

| Backend | `handlers:` of `GET /products/:id` |
|---|---|
| Spring Boot | `services/catalog/src/main/java/com/pso/catalog/application/rest/ProductController.java` |
| ASP.NET Core | `services/catalog/src/Catalog/Controllers/ProductsController.cs` |
| Laravel | `services/catalog/routes/api.php`, `services/catalog/app/Http/Controllers/ProductController.php` |
| FastAPI | `services/catalog/app/routers/products.py` |
| Django | `services/catalog/products/urls.py`, `services/catalog/products/views.py` |

`handlers: none found` means the service does not serve that path: the request reaches it and gets a `404`.

## 2. The process

```bash
pso services:health
```

`services:health` asks every declared project for its health at the address the workspace gives it, and exits `1` if any is `DOWN`.
The address is the framework's own health endpoint:

| Backend | Readiness (what `services:health` and the container health check ask) | Liveness |
|---|---|---|
| Spring Boot | `/actuator/health` (Spring Boot Actuator) | `/actuator/health/liveness` |
| ASP.NET Core | `/health/ready` (`app.UsePso()`) | `/health/live` |
| Laravel | `/health/ready` (the PSO service provider) | `/health/live` |
| FastAPI | `/health/ready` (`pso.install(app)`) | `/health/live` |
| Django | `/health/ready` (`pso_django.urls`) | `/health/live` |

Readiness answers `503` until the service's database answers; liveness only says the process is alive. Both are outside the service
prefix (`/health/ready`, not `/catalog/health/ready`) and public.

These are real runs, with `catalog`, `orders` and `gateway` declared and none of them started:

```text tech="spring" evidence="verified"
$ pso services:health
DOWN  catalog            http://127.0.0.1:8081/actuator/health  31ms
UP    gateway            http://127.0.0.1:3000/health/ready  21ms
DOWN  orders             http://127.0.0.1:8082/actuator/health
```

```text tech="dotnet" evidence="verified"
$ pso services:health
UP    catalog            http://127.0.0.1:8081/health/ready  25ms
UP    gateway            http://127.0.0.1:3000/health/ready  18ms
DOWN  orders             http://127.0.0.1:8082/health/ready
```

```text tech="laravel" evidence="verified"
$ pso services:health
UP    catalog            http://127.0.0.1:8081/health/ready  32ms
UP    gateway            http://127.0.0.1:3000/health/ready  22ms
DOWN  orders             http://127.0.0.1:8082/health/ready
```

```text tech="fastapi" evidence="verified"
$ pso services:health
UP    catalog            http://127.0.0.1:8081/health/ready  53ms
UP    gateway            http://127.0.0.1:3000/health/ready  36ms
DOWN  orders             http://127.0.0.1:8082/health/ready
```

```text tech="django" evidence="verified"
$ pso services:health
UP    catalog            http://127.0.0.1:8081/health/ready  17ms
UP    gateway            http://127.0.0.1:3000/health/ready  11ms
DOWN  orders             http://127.0.0.1:8082/health/ready
```

Look closely: nothing of this workspace was running, yet `catalog` and `gateway` are `UP`. On the machine where these runs were made,
**another workspace** was listening on ports 8081 and 3000, and it answered. `services:health` probes an address; it cannot tell whose
process answers there. A Spring Boot `catalog` shows the same trap from the other side: `DOWN` with a time (`31ms`) means something
answered on 8081, just not at `/actuator/health`. When the result does not match what you started, find the owner of the port
(`netstat -ano | findstr :8081` on Windows, `lsof -i :8081` elsewhere) before you debug your code.

In Docker, the services publish no port on your machine (only the edge does). When nothing answers on a service's port,
`services:health` reads the workspace's own container instead and reports its Docker health check, which runs inside the container,
so another program on your machine cannot answer for it. A port that answers still wins: that is the process `pso dev` started.
A real run with the stack of [Your first application](/tutorials/first-application) started by `pso docker:up`, then with `catalog` stopped:

```text evidence="verified"
$ pso services:health
UP    catalog            container shop-local-catalog-1 (Docker health check)  healthy
UP    gateway            container shop-local-gateway-1 (Docker health check)  healthy
$ docker compose -f .infra/docker/local/compose.yml stop catalog
$ pso services:health
DOWN  catalog            http://127.0.0.1:8081/health/ready  (container shop-local-catalog-1 exited)
UP    gateway            container shop-local-gateway-1 (Docker health check)  healthy
```

`pso docker:ps` lists the same containers with their state and ports.

### The logs

| How the workspace runs | Status | Logs |
|---|---|---|
| Docker (`pso docker:up`) | `pso docker:ps` | `pso docker:logs catalog`, `pso docker:logs gateway` (tokens and secrets masked) |
| processes (`pso dev`) | `pso services:health` | the terminal of `pso dev`, and `.infra/work/logs/<service>.log` |

With Docker, Studio shows the same log (`pso studio`, **Containers**, select a container), masked the same way:

![PSO Studio Containers page: five healthy containers and the gateway's JSON log, with the start-up lines (upstream configured, security initialized with JWKS RS256, inbound TLS enabled, orchestrator listening) and request lines with correlationId, traceId, method, path, status and duration](@/assets/screenshots/tutorial-container-log.png)

*PSO Studio, Containers page, log of `gateway`. Every request line carries `correlationId` and `traceId`: search for the value a problem returned to find the same request in every service.*

Each backend writes its log the way its framework does, with the same PSO fields: `service`, `correlationId` and `traceId`. These are
lines of a real run of the first application, the request that created a product whose `sku` already existed (`409`):

```log tech="spring" evidence="verified"
catalog-1  | 2026-12-20T20:13:49.272Z  INFO [catalog,,] 1 --- [catalog] [           main] c.p.s.a.PsoAutoConfiguration             : PSO service "catalog" endpoint prefix: /catalog
catalog-1  | 2026-12-20T20:13:51.444Z  INFO [catalog,,] 1 --- [catalog] [           main] o.s.b.w.embedded.tomcat.TomcatWebServer  : Tomcat started on port 8081 (https) with context path '/'
catalog-1  | 2026-12-20T20:13:51.455Z  INFO [catalog,,] 1 --- [catalog] [           main] com.pso.catalog.Application              : Started Application in 10.973 seconds (process running for 12.233)
```

```log tech="dotnet" evidence="verified"
catalog-1  | {"ts":"2026-12-20T20:21:26.955Z","level":"info","logger":"Pso.Observability.PsoMiddleware","message":"request POST /catalog/products 409 34.8","service":"catalog","correlationId":"d09f2416-f76c-4207-bf56-41b9c8590811","traceId":"830de9aa90302f92e54d9dfd4337cb3f","method":"POST","path":"/catalog/products","status":409,"durationMs":34.8}
```

```log tech="laravel" evidence="verified"
catalog-1  | {"ts":"2026-12-20T20:17:28.154Z","level":"info","logger":"local","message":"request","service":"catalog","correlationId":"130596e8-cb8d-408c-bbc7-dedc7727ee36","traceId":"dbb534817febf3c2279aa77879d2584c","method":"POST","path":"/catalog/products","status":409,"durationMs":720}
```

```log tech="fastapi" evidence="verified"
catalog-1  | {"ts": "2026-12-20T20:12:25.939Z", "level": "info", "logger": "pso.access", "message": "request", "service": "catalog", "correlationId": "3e60248a-2861-46d5-a61e-d8274fe8e0f5", "traceId": "e6f698d3e80b87b94e05be7fb7d76035", "method": "POST", "path": "/catalog/products", "status": 409, "durationMs": 4.3}
```

```log tech="django" evidence="verified"
catalog-1  | {"ts": "2026-12-20T20:19:11.823Z", "level": "info", "logger": "pso.access", "message": "request", "service": "catalog", "correlationId": "6b7de4f2-8557-4acf-86d0-75f346c7af43", "traceId": "dea3bb31f0c418256e2a2fc2ed83e1ca", "method": "POST", "path": "/catalog/products", "status": 409, "durationMs": 3.2}
catalog-1  | {"ts": "2026-12-20T20:19:11.825Z", "level": "warning", "logger": "django.request", "message": "Conflict: /catalog/products", "service": "catalog"}
```

| Backend | Format | One line per request? | Level variable |
|---|---|---|---|
| Spring Boot | Logback text, `LEVEL [service,correlationId,traceId]`; JSON with the `prod` profile | no: follow the request by its `correlationId` in the gateway log | `PSO_LOG_LEVEL` |
| ASP.NET Core | JSON (`Pso.Observability.PsoMiddleware`) | yes, method, path, status and milliseconds | `PSO_LOG_LEVEL` |
| Laravel | JSON (the `pso` channel) | yes | `PSO_LOG_LEVEL` |
| FastAPI | JSON (`pso.access`), plus Uvicorn's start lines | yes | `PSO_LOG_LEVEL` |
| Django | JSON (`pso.access`), plus Django's own `django.request` warnings for `4xx` | yes | `PSO_LOG_LEVEL` |

The ASP.NET Core run also logged the database's own error just before the `409` line, at level `error`: the unique index on `sku`
refused the insert, and the service turned it into the `409` problem. An `error` line followed by a `4xx` answer is the service
doing its job, not a crash.

## 3. The policy

A `401` or `403` never reaches the service: the orchestrator answers it. Its log says why, and the answer body says nothing that would
help an attacker. Match them by the `correlationId` that is in both:

```log evidence="verified"
gateway-1  | {"ts":"2026-12-20T20:14:09.808Z","level":"warn","msg":"authentication failed","component":"security","reason":"missing_header","route":"GET /products"}
gateway-1  | {"ts":"2026-12-20T20:14:10.223Z","level":"warn","msg":"authorization denied","component":"security","missing":"scope:products:write","route":"POST /products","correlationId":"b7db228a-fbfc-48d1-9a3e-ea015f07802c"}
```

`pso security:policy` prints the whole policy at once: every route, its guard and scopes, and the service behind it.

### Read the HTTP result

| Result | Who answered | First check |
|---|---|---|
| `401` | the orchestrator | the gateway log line: `reason` (`missing_header`, `expired`, `bad_signature`, ...) |
| `403` | the orchestrator, or the service | the gateway line names the `missing` scope; if there is none, the service refused: compare its scope check with the token |
| `404` | look at `instance` | `/catalog/...` means the service answered (wrong id or path in the service); otherwise the orchestrator has no such route: `pso routes:list` |
| `409`, `422` | the service | the business rule or validation in the body; the service's log line has the same `correlationId` |
| `413`, `431` | the edge or the orchestrator | body or header size limit |
| `502`, `503`, `504` | the orchestrator, about the service | `pso services:health`, then the service's log ([request lifecycle](/orchestrator/requests/request-lifecycle)) |

## 4. The code

When the declaration, the process and the policy are right and the answer is still wrong, run the service's tests. `pso test` runs
each project with its own runner and prints one report:

```bash
pso test --service catalog
pso test --service catalog --filter Product   # only the matching tests
pso test --failed                             # again, only what failed last time
```

```text tech="spring" evidence="verified"
$ pso test --service catalog
PSO Testing 0.3.0

Project:  catalog
Runtime:  Spring Boot (JUnit 5)
Category: Unit
Runner:   maven-surefire (JUnit 5)

PASS  com.pso.catalog.ApplicationTests                           6/6
PASS  com.pso.catalog.DatabaseMigrationTests                     2/2
PASS  com.pso.catalog.application.mapper.ProductMapperTests      1/1
PASS  com.pso.catalog.application.rest.ProductControllerTests    8/8

Results:
  Total:        17
  Passed:       17
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 37.88 s
```

```text tech="dotnet" evidence="verified"
$ pso test --service catalog
PSO Testing 0.3.0

Project:  catalog
Runtime:  ASP.NET Core (xUnit v3)
Category: Unit
Runner:   xunit.v3 (Microsoft.Testing.Platform) in mcr.microsoft.com/dotnet/sdk:10.0.404-noble

PASS  Catalog.Tests.ProductContractTests    2/2
PASS  Catalog.Tests.HealthTests             2/2
PASS  Catalog.Tests.ProductsApiTests        2/2

Results:
  Total:         6
  Passed:        6
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 24.05 s
```

```text tech="laravel" evidence="verified"
$ pso test --service catalog
PSO Testing 0.3.0

Project:  catalog
Runtime:  Laravel (PHPUnit)
Category: Unit
Runner:   PHPUnit in pso-toolchain-php:c47ad8ca9f28e5bc

PASS  Tests.Unit.ProductRulesTest     6/6
PASS  Tests.Feature.HealthTest        2/2
PASS  Tests.Feature.ProductApiTest    2/2

Results:
  Total:        10
  Passed:       10
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 2 min 35 s
```

```text tech="fastapi" evidence="verified"
$ pso test --service catalog
PSO Testing 0.3.0

Project:  catalog
Runtime:  FastAPI (pytest)
Category: Unit
Runner:   pytest

PASS  tests.test_health            2/2
PASS  tests.test_product_schema    6/6
PASS  tests.test_products          2/2

Results:
  Total:        10
  Passed:       10
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 13.32 s
```

```text tech="django" evidence="verified"
$ pso test --service catalog
PSO Testing 0.3.0

Project:  catalog
Runtime:  Django (pytest-django)
Category: Unit
Runner:   pytest

PASS  products.tests.test_api      2/2
PASS  tests.test_health            2/2
PASS  products.tests.test_rules   10/10

Results:
  Total:        14
  Passed:       14
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 3.19 s
```

The `Runner:` line says where the tests ran. "in mcr.microsoft.com/dotnet/sdk..." or "in pso-toolchain-php..." means the tool was
not installed on the machine, so the CLI ran the same runner in its pinned toolchain image; the first run downloads or builds the
image, which is why the Laravel run took minutes. `--toolchain native` or `--toolchain docker` forces one or the other. A project
without tests is reported as *no tests* (exit code 4), never as passed ([running tests](/testing/running)).

### What did the process receive?

Half of the "it works on my machine" problems are a setting that did not arrive. `pso dev:env` lists every variable a service will
get from `pso dev` and where each comes from, never the value. A FastAPI run, abridged:

```text evidence="verified"
$ pso dev:env --service orders
orders   (infrastructure environment "local": .infra/env/local/orders.env)
  HOST                               pso.workspace.json (set by pso dev)
  PORT                               pso.workspace.json (set by pso dev)
  PSO_DB_HOST                        .infra/env/local/orders.env
  PSO_DB_PASSWORD                    .infra/env/local/orders.env   [secret, resolved at start; value not shown]
  PSO_JWT_ISSUER                     .infra/env/local/orders.env
  PSO_UPSTREAM_CATALOG               services/orders/.env
  not applied from .infra/env/local/orders.env: PSO_SERVICE_NAME, PSO_SERVICE_PREFIX
    because the service's files or the environment of pso dev already set them (they take precedence)
```

The ASP.NET Core, Laravel, FastAPI and Django services read only environment variables. A Spring Boot service reads
`application.yml` and its profile file (`application-local.yml` under `pso dev`), where every value can still be replaced by the
variable named in its `${VAR:default}` placeholder.

Run `pso studio` in another terminal for the same information in one place: routes, diagnostics, configuration, health and log lines,
each linked to its documentation, and an API client that sends the module's reference requests with a development user. Studio binds
to loopback and prints a one-time URL; keep it private.

## A worked session

`GET /products` answers `503`. Following the order:

1. `pso validate` prints `OK`: the declarations are fine.
2. `pso routes:inspect products` shows `GET /products  ->  catalog:8081`: the route goes where you expect.
3. `pso docker:ps` shows `catalog` as `unhealthy`. That explains the `503`; it is not a routing or token problem.
4. `pso docker:logs catalog` ends with the reason. A typical one in a fresh database is a refused migration or a database that is not
   ready yet; fix it, then `pso docker:restart catalog` and repeat the request.

For a `401` or `403`, step 3 is the orchestrator's log instead, as in [the policy](#3-the-policy).

## What can go wrong

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| `services:health` says `UP` for something you did not start | another program listens on that port | `netstat -ano` / `lsof -i` | stop it, or give the project another port in `pso.workspace.json` |
| `error: No route "/products/{id}"` | `routes:inspect` takes the orchestrator's form | `pso routes:list` | `/products/:id` or the id `products.find` |
| a request disappears | the gateway refused it before the service | the gateway log line: status, `correlationId`, `path` | read the status; `401` and `403` never reach the service |
| a Spring Boot service shows no line for a request | Spring Boot does not log every request | the gateway line instead | search by `correlationId` |
| `pso test` takes minutes the first time | the toolchain image is being downloaded or built | the `Runner:` line | nothing; later runs reuse it, or install the tool |
| a setting "does not apply" | another source set it first | `pso dev:env --service <name>` | remove the other source |
| the orchestrator exits at start | a refused configuration | the last `error` line | [why the orchestrator refuses to start](/reference/startup-failures) |
| logs are plain in a terminal | `NO_COLOR` or `CI` is set, or output is redirected | the environment | unset them, or `PSO_LOG_COLOR=always` |

## Common mistakes

- Debugging the network when `pso validate` already fails.
- Reading a `404` as an outage: it usually means the route is not declared.
- Trusting `UP` without checking that the process is yours.
- Pasting logs with tokens into a ticket: PSO masks them, but your own tools may not.

For a specific diagnostic code, open [Diagnostics](/reference/diagnostics). For a symptom-to-fix procedure, use
[Troubleshooting](/reference/troubleshooting).
