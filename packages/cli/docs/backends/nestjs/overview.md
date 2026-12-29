---
title: NestJS services (experimental)
description: What PSO gives a NestJS service, the files `pso create service --runtime nestjs --experimental` writes, the folder of each layer, the generators, and how the service runs in development and in containers.
order: 1
keywords: [nestjs, nest, typescript, node, typeorm, experimental, service, runtime, modules, controllers, providers, repositories]
related: [backends/nestjs/configuration, backends/nestjs/database, backends/nestjs/security, backends/nestjs/testing, backends/nestjs/dispatch, backends/nestjs/http-client, backends/runtimes]
prerequisites: [A PSO workspace (pso create workspace), Node.js 24 or newer with npm 11 or newer, or Docker for the pinned toolchain image]
---
> [!STATUS]
> **Implemented and verified (experimental).** A NestJS service and a Spring Boot service ran together in `pso dev` behind one Node orchestrator, with PostgreSQL and the development identity. Both answered through the orchestrator (201, 200, 401, 403, 404), and the NestJS service refused the same callers when it was called directly.
>
> The container image ran in the stack of `pso docker:up`, with mutual TLS: the same answers through the edge, a call from the NestJS container to the Spring Boot one, user `10001` on a read-only file system, and exit code 0 on `docker stop`.
>
> **Not validated:** a deployment to a server.

NestJS is an **experimental** runtime for services: the command that creates one asks for `--experimental`. Spring Boot stays the default, and the orchestrator stays `@pso/http`; a NestJS service never replaces it.

The service follows PSO, not the layout of `nest new`. It has the folders of an orchestrator module, the commands of every PSO service and the same behaviour for a client or an operator: the service prefix, deny by default on validated JWTs, RFC 9457 problems with the PSO codes, the correlation id, JSON logs, `/health/live`, `/health/ready` and `/metrics`. The Nest CLI is not used.

| Package | What it does in the service |
|---|---|
| `@pso/nestjs` | starts the NestJS application from the `PSO_*` environment and connects it to the packages below; `@pso/nestjs/testing` starts the same service in a test |
| `@pso/security` | validates the token and decides access; it is the code of the orchestrator, not a copy |
| `@pso/http` | DTO rules, problems, limits, logs, the policy of calls to other services |
| `@nestjs/*`, `typeorm`, `pg` | the application framework, and the access to PostgreSQL |

## Create the service

```bash
pso create service catalog --runtime nestjs --experimental
```

Without `--experimental` nothing is written:

```text evidence="verified"
error: The NestJS runtime is experimental
hint: Add --experimental to create it: pso create service catalog --runtime nestjs --experimental
```

With it, the command writes the service, registers it in `pso.workspace.json` (port, prefix `/catalog`, PostgreSQL, readiness path `/health/ready`), copies the PSO packages into `vendor/pso` and resolves `package-lock.json`. The end of the output:

```text evidence="verified"
registered "catalog" in pso.workspace.json (port 8081)
PSO development kit 5 package(s) -> services/catalog/vendor/pso
locked the dependencies (installed tools)
```

Commit `vendor/pso` and `package-lock.json`: they are what a build installs. Every version in `package.json` is exact.

## What the service contains

```tree title="services/catalog (pso create service catalog --runtime nestjs --experimental)"
catalog/
  package.json  # generated: exact versions
  package-lock.json  # generated: the full resolution; builds use npm ci
  tsconfig.json  # generated
  Dockerfile  # generated: npm ci build stage, runtime as user 10001
  src/
    main.ts  # generated: starts the service
    modules/
      index.ts  # generated: the list of modules
      products/  # generated: the reference CRUD API
        MODULE.pso.ts  # what the module has
        controllers/
          products.controller.ts  # receives and delivers
        services/
          products.service.ts  # the rules
        repositories/
          products.repository.ts  # the queries
        entities/
          product.entity.ts  # a row of the table
        mappers/
          products.mapper.ts  # row to response
        dto/
          request/
            product.dto.ts  # what a client may send, and its rules
          response/
            product.dto.ts  # what the API returns
            product-page.dto.ts  # a page of them
        contracts/
          products.contract.ts  # types the layers share
  migrations/
    V1__create_products.sql  # generated: the products table
  tests/
    service.test.ts  # generated: the service starts and refuses a caller without a token
    products.test.ts  # generated: the API, with the repository replaced
    products.integration.test.ts  # generated: the repository on PostgreSQL
  vendor/
    pso/  # generated: the PSO packages
```

A module has one folder per layer, with the names of an orchestrator module plus `repositories/` and `entities/`:

| Folder | Its job | What it must not do |
|---|---|---|
| `controllers/` | read the request, call a service, build the answer | hold a rule, query the database |
| `services/` | the rules, and what a result means (`404`, `409`) | query the database |
| `repositories/` | every query on the module's tables | decide what a result means |
| `entities/` | one class per table row | change the schema (migrations do) |
| `providers/` | calls to other services | hold a rule |
| `mappers/` | convert a row or a remote answer into a response | read or write anything |
| `dto/request/`, `dto/response/` | what comes in, with its rules, and what goes out | |
| `contracts/` | types the layers share | hold behaviour |

`pso validate` enforces the important ones. A controller or a service that imports the database stops it:

```text evidence="verified"
ERROR   PSO_LAYER_DATABASE services/catalog/src/modules/products/services/products.service.ts: a service imports "typeorm": the database is queried in repositories only
        hint: Move the query to repositories/ (pso make:repository <module> <name>) and inject that class
```

The other checks are `PSO_MISPLACED_RESOURCE` (a file in the folder of another layer) and `PSO_MODULE_UNLISTED` (a warning: a module or controller that nothing lists, so the service does not have it).

## How it starts

`src/main.ts` gives PSO the list of modules. There is no `AppModule`, and no `NestFactory` call to configure:

```typescript icon="nestjs" title="src/main.ts"
import { join } from "node:path";
import { startService } from "@pso/nestjs";
import { modules } from "./modules";

// PSO starts the NestJS application: configuration (PSO_*), migrations, token checks, the prefix, health checks and shutdown
void startService({ modules, projectDir: join(__dirname, "..") });
```

```typescript icon="nestjs" title="src/modules/products/MODULE.pso.ts"
/** Everything of products: what is not listed here does not exist for NestJS. */
@Module({
  imports: [TypeOrmModule.forFeature([ProductEntity])],
  controllers: [ProductsController],
  providers: [ProductsService, ProductsRepository],
  exports: [],
})
export class ProductsModule {}
```

`startService` validates the whole configuration, applies the migrations, sets up token validation, checks that every route says who may call it, and only then opens the port. On SIGTERM it stops accepting work, lets the requests in flight finish and closes the database. When a step fails, it logs why and exits with code 1.

## Add a feature

The generators have the names and arguments they have in the orchestrator. Each one writes a file in the folder of its layer and adds it to `MODULE.pso.ts`:

| You add | Generator | It writes in `src/modules/orders/` |
|---|---|---|
| a module | `pso make:module orders --service catalog` | `MODULE.pso.ts`, and its line in `src/modules/index.ts` |
| routes | `pso make:controller orders --service catalog` | `controllers/orders.controller.ts` (`--prefix` sets the path) |
| rules | `pso make:service orders --service catalog` | `services/orders.service.ts` (`--export` offers it to other modules) |
| a request body | `pso make:dto orders create-order --service catalog` | `dto/request/create-order.dto.ts` (`--fields` declares its members) |
| a response | `pso make:dto orders order --response --service catalog` | `dto/response/order.dto.ts` |
| a table row | `pso make:entity orders order --service catalog` | `entities/order.entity.ts` |
| queries | `pso make:repository orders --service catalog` | `repositories/orders.repository.ts`, for the entity of that name or the module's only one |
| a conversion | `pso make:mapper orders order --service catalog` | `mappers/order.mapper.ts` |
| shared types | `pso make:contract orders order --service catalog` | `contracts/order.contract.ts` |
| a call to a service | `pso make:provider payments --module orders --service catalog` | `providers/payments.provider.ts` |
| a typed client | `pso make:client stock --module orders --service catalog` | `providers/` and `contracts/` ([Calls to other services](/backends/nestjs/http-client)) |
| a schema change | `pso make:migration create-orders --service catalog` | `migrations/V<next>__create_orders.sql`, in the service |
| a test | `pso make:test OrdersService --service catalog` | a test in `tests/` ([Testing](/backends/nestjs/testing)) |

Existing code is never overwritten. A generator the runtime has no use for says what to do instead:

```text evidence="verified"
error: make:guard is not available for a NestJS service: access is declared on each route (@RequireScopes, @RequireRoles, @Authenticated, @Public)
```

## Running it

| Goal | Command | What runs |
|---|---|---|
| development | `pso dev --service catalog` | `npm run dev`: the compiler, then the service on the workspace port |
| tests | `pso test --service catalog` | `node --test` with the PSO category ([Testing](/backends/nestjs/testing)) |
| a build | `pso build --service catalog` | `npm ci --ignore-scripts` when the installed packages are not those of the lock file, then the TypeScript compiler |
| a structure check | `pso validate` | the checks above, for every service of the workspace |
| the production image | `pso docker:build` | the `Dockerfile`: `npm ci`, the compiled service, user `10001`, `PSO_ENV=production` |

`--toolchain native|docker` (or `PSO_TOOLCHAIN`) chooses between the Node.js on your machine and the pinned image. PSO does not install Node.js or Docker.

## What you will see

With the PostgreSQL settings in `services/catalog/.env`, `pso dev` gives the service a development identity and starts it:

```text evidence="verified"
[catalog] {"ts":"2026-12-29T01:09:06.105Z","level":"info","msg":"database ready","component":"database","tls":false,"migrations":1,"applied":["V1__create_products.sql"]}
[catalog] {"ts":"2026-12-29T01:09:06.210Z","level":"info","msg":"service ready","component":"startup","service":"catalog","host":"127.0.0.1","port":8081,"prefix":"/catalog","tls":false,"mutualTls":false}

Ready:
  gateway            http://127.0.0.1:3000      READY/UP
  catalog            http://127.0.0.1:8081      READY/UP
  billing            http://127.0.0.1:8083      READY/UP
```

`TOKEN=$(pso dev:token --service catalog)` signs a token with the scopes its controllers use.

## Limits and what goes wrong

- **PSO Dispatch and PSO Channels do not exist in this runtime.** Their commands stop before writing anything, and `PSO_DISPATCH_ENABLED=true` stops the start ([Dispatch](/backends/nestjs/dispatch)).
- **Nothing is exported over OTLP.** A collector's address gives one warning at start ([Configuration](/backends/nestjs/configuration#traces-and-logs)).
- **A changed file does not restart the service.** `pso dev` compiles once, at start: stop it and start it again.
- **`pso make:crud` and `pso make:resource` do not generate NestJS code.** Follow the products module, or add the layers one by one.
- **A fixed path after a parameter is never reached.** NestJS takes the first route that matches, so declare `@Get("summary")` before `@Get(":id")`.
- **`routes without a safe declaration`** at start: a route does not say who may call it ([Security](/backends/nestjs/security#declaring-access)).
- **A module that answers 404 on every path** is not in `src/modules/index.ts`. `pso validate` reports it.
