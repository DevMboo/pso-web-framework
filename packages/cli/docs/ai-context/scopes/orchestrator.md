---
title: Orchestrator conventions
description: Node.js + TypeScript orchestrator layout, API, dependency injection and guards.
order: 3
scope: orchestrator
base: true
keywords: [ai, orchestrator, node]
---
## Layout (src/)

| Kind | Directory | File |
|---|---|---|
| module | `src/modules/<module>/` | `MODULE.pso.ts` |
| route-registry | `src/modules/<module>/routes/` | `ROUTES.pso.ts` |
| controller | `src/modules/<module>/controllers/` | `*.controller.ts` |
| service | `src/modules/<module>/services/`, `src/shared/`, `src/shared/.../` | `*.service.ts` |
| provider | `src/modules/<module>/providers/` | `*.provider.ts` |
| dto | `src/modules/<module>/dto/`, `src/modules/<module>/dto/request/`, `src/modules/<module>/dto/response/`, `src/shared/`, `src/shared/.../` | `*.dto.ts` |
| mapper | `src/modules/<module>/mappers/` | `*.mapper.ts` |
| type-contract | `src/modules/<module>/contracts/`, `src/.app/contracts/` | `*.contract.ts` |
| contract | `src/.app/contracts/` | `*.contract.json` |
| guard | `src/.app/guards/`, `src/modules/<module>/guards/` | `*.guard.ts` |
| middleware | `src/.app/middlewares/`, `src/modules/<module>/middlewares/` | `*.middleware.ts` |
| filter | `src/.app/filters/`, `src/modules/<module>/filters/` | `*.filter.ts` |
| interceptor | `src/.app/interceptors/`, `src/modules/<module>/interceptors/` | `*.interceptor.ts` |
| decorator | `src/.app/decorators/` | `*.decorator.ts` |
| config | `src/.app/configs/` | `*.config.ts` |
| hook | `src/modules/<module>/hooks/`, `src/.app/hooks/` | `*.hook.ts` |
| dispatch | `src/dispatch/`, `src/dispatch/.../` | `*.dispatch.ts` |

Mandatory for new orchestrators (`pso create orchestrator`). `src/main.ts` only calls `bootstrap()`; `src/shared/` holds code of no single module. A 0.1 orchestrator (`src/routes/<module>/`) keeps its layout: see the structure migration guide.

- Entry point `src/main.ts` calls `bootstrap({ appDir: __dirname })` from `@pso/http`. Do not put routing logic there.
- The project is **compiled** with `tsc` (CommonJS, `experimentalDecorators`, `emitDecoratorMetadata`) and runs from `dist/`. Use `npm run build`, `npm run dev` or `pso dev`.
- Relative imports in module files are extensionless (`./users.service`).

## Which orchestrator

Read `framework` of the orchestrator in `pso.workspace.json`. Absent: the PSO orchestrator, described below. `"nestjs"` (what `pso create orchestrator` writes): the modules, routes, DTOs, guards, middleware and filters below are the same, with these differences:

- `src/main.ts` calls `startOrchestrator({ appDir: __dirname, port })` of `@pso/nestjs`.
- `Controller`, `Get`, `Post`, `Put`, `Patch`, `Delete`, `Body`, `Param`, `Query` and `Injectable` come from `@nestjs/common`; there is no `@RestController`. `check()`, `uuid()`, `relay()`, `relayDownload()` and `CurrentPrincipal` come from `@pso/nestjs`.
- A body is `@Body() body: MyDto`, with a `@Dto` class of `@pso/http`. To pass a request on, use `relay(client, service, method, path, options)`; there is no `Upstream`. A body whose DTO has files is sent as a form by the same `relay()`; a file of a service is returned with `return relayDownload(client, service, path, options)`.
- Never add an `AppModule`, `nest-cli.json` or a database. Channels and Dispatch use the same commands and classes as below; inject `ChannelPublisher` and `Dispatch` in the constructor.

`"fastify"` (`--runtime fastify`): controllers are written as in the PSO orchestrator, with these differences: `src/main.ts` calls `startOrchestrator({ appDir: __dirname, port, configure })` of `@pso/fastify`, and `configure: async (app) => ...` registers Fastify plugins; every body is `@Body(MyDto)`; `@Req()` and `@Res()` give `FastifyRequest` and `FastifyReply`; a request is passed on with `relay()` and a file is returned with `relayDownload()`, both of `@pso/fastify`, never `Upstream`. Never register a route with `app.get()`. Channels and Dispatch are the same as in the PSO orchestrator.

## API (from `@pso/http` and `@pso/core`)

{{facts:api}}

## Rules

- Constructor parameter types are the dependency contract. Classes with dependencies need `@Injectable()`. A dependency must be a provider of the module, exported by an imported module, or `Upstream`.
- In the official structure, application-wide guards live in `src/.app/guards/<name>.guard.ts`; module-local guards live in `src/modules/<module>/guards/`. The `src/guards/` and `src/routes/<module>/guards/` paths belong to 0.1 projects. A guard is `Guard = (req, route) => true | false | { allow: false, status: 401 | 403 }`. Its name is the file name without `.guard.ts`.
- Middleware runs after the guards; filters handle thrown errors and return `true` when handled.
- `@Body()` parses JSON with limits and does **not** validate fields. `@Body(MyDto)` validates against a `@Dto` class (see the add-dto task); otherwise validate in the action or in the Spring service.
- HTTP limits are configuration, not code: `http.limits.*` / `MAX_BODY_BYTES`, `MAX_UPSTREAM_RESPONSE_BYTES`, `UPSTREAM_TIMEOUT_MS`, `MAX_CONCURRENT_REQUESTS` ... (one precedence: variable > `PSO_CFG_*` > `pso.config.<env>.json` > `pso.config.json` > defaults). Oversized bodies are `413`, upstream failures `502/503/504` problems; do not buffer bodies yourself.
- Domain logic does not belong in the orchestrator; forward to the owning service with `this.upstream.forward(req, res, "service")`, and set `metadata: { service: "service" }` on the route.
- To build one response from several services, inject `UpstreamClient` and declare `metadata: { services: ["a", "b"] }` on the route (`pso make:route ... --compose a,b`). It calls registered services by NAME only (no URL), applies each service's prefix, propagates the correlation id, sends the caller's token only with `credentials: "caller"`, has a deadline (`timeoutMs`) and a size limit, and throws `UpstreamCallError`. A service the route did not declare is refused. `forward()` and `UpstreamClient` retry idempotent calls (2 attempts by default; POST/PATCH only with `Idempotency-Key` and `retryNonIdempotent`) on connection failures, timeouts and 502/503/504, within the call's deadline; a circuit breaker per upstream is opt-in (`http.upstreams.<name>.circuitBreaker.enabled` or `PSO_UPSTREAM_<NAME>_CIRCUIT_BREAKER=true`): while open, calls fail at once with 503 `upstream_unavailable` (`e.circuitOpen`). No transactions across services. For a typed client of a service, generate it from the service's contract: `pso make:client <service> --module <module>` (types + an `UpstreamClient` provider; never edit the generated files, regenerate).
- In the official structure, `pso make:provider|make:hook <name> --module <module>` writes `@Injectable()` classes in `src/modules/<module>/providers/` or `hooks/` and registers them in that module's `MODULE.pso.ts`. A hook implements `onReady()` and/or `onShutdown()`. Application-wide configuration is a plain importable module in `src/.app/configs/`. The top-level `src/providers/`, `src/hooks/` and `src/configs/` paths belong to 0.1 projects. Nothing runs merely because a file exists.
- An unexpected error always answers the sanitized problem `PSO_INTERNAL_ERROR`; never return or log exception messages yourself. The log has the error type and its origin; message and stack only with `logging.errorDetails` (development).
- Optional typing: `pso types` writes `src/pso-types.d.ts` so the compiler checks service and guard names. String declarations stay valid without it.

## Request pipeline (in order)

rate limit (per address; then per principal and route policy after the guards), route match (undeclared = 404), guards (401/403), middleware, parameter and body binding (400/413/415), action, response (201 for POST, 200 otherwise), filters on errors.
