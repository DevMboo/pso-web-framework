---
title: Orchestrator architecture
description: Node.js + TypeScript, compiled, declarative modules, a public entry point - what the orchestrator does, what it deliberately does not, how a request travels through it, how to deploy and scale it, and how to have several in one workspace.
order: 1
keywords: [orchestrator, node, typescript, gateway, architecture, upstream, stateless, several orchestrators, multiple gateways]
related: [orchestrator/bootstrap, orchestrator/module, orchestrator/requests/request-lifecycle, concepts/choices/controller-or-service]
---
The orchestrator is the public entry point of a workspace: services are reached only through it. Most workspaces have one; [several](#several-orchestrators-in-one-workspace) are possible. It validates tokens, applies route policy and forwards to services. It holds **no domain logic**; that belongs in the microservices.

New projects use the [official modular structure](/concepts/structure/typescript-orchestrator). Existing 0.1 projects keep their `src/routes/` layout; [structure inspection](/concepts/structure/structure-migration) plans a migration without moving files.

```tree title="The orchestrator source layout"
gateway/
  src/
    .app/
      guards/jwt.guard.ts  # generated: application-wide JWT guard
      middlewares/
      filters/
      interceptors/
      configs/
      contracts/
      decorators/
    modules/
      products/  # generated reference CRUD; --template empty omits it
        MODULE.pso.ts
        routes/ROUTES.pso.ts
        controllers/
        services/
        providers/
        dto/
        contracts/
        mappers/
    shared/  # code reused by more than one module
    main.ts  # generated: minimal bootstrap only
  dist/  # generated: compiled output, what actually runs
```

## Which orchestrator

There are three. The selector at the top of the page chooses which form the examples of this documentation show, NestJS or PSO; a Fastify orchestrator is written like the PSO one:

```bash tech="nestjs"
pso create orchestrator gateway
```

```bash tech="pso"
pso create orchestrator gateway --runtime pso
```

```bash
pso create orchestrator gateway --runtime fastify
```

| | [NestJS](/orchestrator/nestjs/overview) (default) | [Fastify](/orchestrator/fastify/overview) (`--runtime fastify`) | [PSO](/orchestrator/pso/overview) (`--runtime pso`) |
|---|---|---|---|
| controllers and injection | NestJS 12, `@nestjs/common` | `@pso/http` | `@pso/http` |
| plugins of the framework | no | Fastify 5 plugins and hooks | no |
| modules, routes, scopes, DTOs, problems, limits | the same: `MODULE.pso.ts`, `ROUTES.pso.ts`, `@pso/security`, `@pso/http` | the same | the same |
| generators, reference CRUD, frontend types | yes | yes | yes |
| `pso dev`, tests, container, mutual TLS | yes | yes | yes |
| [Channels](/orchestrator/connections/channels), [file uploads](/orchestrator/requests/file-uploads), [Dispatch](/dispatch/overview) in the orchestrator | yes | yes | yes |
| passing a request on as a stream, without reading it (`Upstream.forward`) | no | no | yes |
| the 0.1 layout (`--structure legacy`) | no | no | yes |

Choose NestJS when your team knows it or wants its controllers and injection. Choose Fastify when you want few dependencies or a Fastify plugin. Choose PSO when you want no other framework, or must pass large requests on without reading them. A workspace may have more than one kind.

## What it is responsible for

| Responsibility | How |
|---|---|
| deciding what is reachable | the `ROUTES.pso.ts` registries; anything else is `404` |
| authenticating and authorising | JWT guard, scopes and roles per route |
| protecting itself and the services | body, header and connection limits, rate limiting, request timeouts |
| forwarding | `UpstreamClient` (and `Upstream.forward` in the PSO orchestrator) to a declared service, with header hygiene and caller credentials only when requested |
| answering consistently | RFC 9457 problems with stable codes and a correlation id |
| being observable | logs, metrics, traces ([logging](/operations/observability/logging), [observability](/operations/observability/observability)) |
| validating the bodies it owns | `@Dto` classes ([DTO validation](/orchestrator/requests/dto-validation)) |

## What it is not responsible for

Business rules, persistence, and anything that must survive a restart. If you find yourself adding a database to the orchestrator, the logic probably belongs in a service ([controller or service?](/concepts/choices/controller-or-service)). This is also why it has no transactional outbox ([why](/concepts/why/why-no-typescript-outbox)).

## Key properties

- **Compiled TypeScript.** Decorators and constructor metadata cannot run directly in Node, so the orchestrator is built with `tsc` (CommonJS, `experimentalDecorators`, `emitDecoratorMetadata`). `npm run dev` and `pso dev` compile and then start `dist/main.js`.
- **Declared exposure.** Only routes declared in `ROUTES.pso.ts` of a valid module exist ([Routing](/orchestrator/routes)).
- **Framework-owned runtime.** `@pso/http` provides `defineRoutes`, DTO rules, calls to services, rate limiting and logging. Controllers and dependency injection come from NestJS or from `@pso/http` itself. `@pso/core` provides `defineModule`, validation and discovery.
- **Declared upstreams.** Services come from `pso.workspace.json` in development and from `PSO_UPSTREAM_<NAME>=host:port` in production; there is no port scanning.
- **Secure service connections.** The infrastructure engine configures TLS and optional mutual TLS from declarations; the orchestrator and Spring services check identity and access independently ([security and certificates](/operations/engine/security-and-certificates)).
- **Stateless.** Any instance can serve any request, which is what lets you run several behind a load balancer.

:::diagram name="lifecycle"

## How a request travels

```flow title="Request pipeline of the orchestrator"
[request] client -> limits and rate limit -> route registry -> JWT and scopes -> middleware -> DTO validation -> controller action
[forward] controller action -> Spring service | token checked again
```

Every stage that can refuse a request has its own status and code; see [Request and response lifecycle](/orchestrator/requests/request-lifecycle) for the table, with real examples of `401`, `403`, `404` and `503`.

## Deploying and scaling

| Concern | Guidance |
|---|---|
| instances | run as many as you need; no sticky sessions are required |
| rate limiting | the default budget is per instance; use the Redis provider when instances must share one ([decision](/concepts/choices/local-or-distributed-rate-limit)) |
| upstream addresses | `PSO_UPSTREAM_<NAME>=host:port`; in production a remote upstream needs TLS unless explicitly marked `allowPlaintext` ([service identity](/security/transport/service-identity)) |
| configuration | environment variables and `pso.config.<env>.json` ([configuration](/concepts/configuration)) |
| health | `GET /health/live` and `GET /health/ready` (public) |
| shutdown | on `SIGTERM` it stops background work and closes connections; take it out of rotation first ([lifecycle](/concepts/runtime-lifecycle)) |

## Several orchestrators in one workspace

A workspace may declare any number of orchestrators, for example a public API and a back office with other routes, scopes and limits. Several *instances* of one orchestrator are a different thing: they are replicas of the same API and need no second project.

```bash
pso create orchestrator gateway
pso create orchestrator backoffice --runtime pso   # each one is NestJS, Fastify or PSO, as you need
pso create fei admin --orchestrator backoffice
```

The first orchestrator in `pso.workspace.json` is the **primary**: it keeps the names a single one has. Every other one gets names of its own.

| | Primary | Every other orchestrator |
|---|---|---|
| port | `3000` | the next free one (`3001`, ...) |
| public API host ([contract](/operations/engine/contract)) | `api.<domain>` (`api.host`) | `<name>.<domain>` (`services.<name>.host`) |
| contract copy of the frontends | `shared/contracts/orchestrator.contract.json` | `shared/contracts/orchestrator.<name>.contract.json` |
| Redis names of Channels and the rate limiter | the defaults | `pso:channels:<name>` and `pso:rl:<name>:` |

- **Reading commands cover all of them**: `pso validate`, `pso routes:list`, `pso security:check`, `pso types`, `pso graph` and Studio.
- **Writing commands never guess.** With several orchestrators, `make:resource`, `make:crud` and `create fei` stop until you name one: `--orchestrator <name>`, and `--orchestrator=<name>` in `make:crud`, where the flag alone is a switch.
- **A shell talks to one orchestrator**, the `orchestrator.service` of its `FEI.pso.ts`, and its microfrontends use the same one. Two shells on one host must share their orchestrator, because a host has one API path and one `/channels`.
- **Every orchestrator receives every service as an upstream.** What each one exposes is decided by its own `ROUTES.pso.ts`.
- **Tokens are the same.** The orchestrators of an environment accept the same issuer and audience, so a token is not tied to one of them: separate access with scopes.

The Redis names are given by `pso dev`, `pso docker:up`, `pso docker:init` and `pso deploy:init`. Anywhere else (your own service manager, a release deployed to a server or a Kubernetes connection), set `PSO_CHANNELS_REDIS_PREFIX` and `RATE_LIMIT_PREFIX` for the additional orchestrators when they share a Redis: with the same prefix they spend one rate-limit budget, and every Channels event reaches both. Channels then refuses an event published by the other orchestrator, but delivers one whose source both accept (a service in the channel's `publishers`, or `PSO_CHANNELS_TRUSTED_SOURCES`).

## Common mistakes

- Running `ts-node`/`node` on the sources: always run the compiled `dist/main.js`.
- Putting domain logic in controllers "because the gateway is right there".
- Letting the orchestrator reach services through addresses that are not declared.

## Next steps

- [Minimal main.ts](/orchestrator/bootstrap)
- [Module](/orchestrator/module) and [Routing](/orchestrator/routes)
