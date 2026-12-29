---
title: NestJS orchestrator
description: What pso create orchestrator writes by default, which part is NestJS and which part is PSO, how to create and run it, and when to choose the original PSO orchestrator instead.
order: 1
status: partial
keywords: [nestjs, nest, orchestrator, create orchestrator, runtime nestjs, runtime pso, framework]
related: [orchestrator/pso/overview, orchestrator/nestjs/controllers, orchestrator/nestjs/generators-and-crud, orchestrator/nestjs/test-and-run, orchestrator/architecture, orchestrator/routes]
prerequisites: [A PSO workspace (pso create workspace), Node.js 24 or newer]
---
> [!STATUS]
> **Implemented and verified.** A generated NestJS orchestrator ran in development and as its container with a Spring Boot service, PostgreSQL and Keycloak, behind the edge and with mutual TLS to the service, and a React shell with a microfrontend called it from a browser. It was also published over SSH to a disposable Linux server (systemd and nginx, a container and not an external cloud), updated and rolled back under traffic.
>
> **Not validated:** a managed Kubernetes cluster (EKS, AKS, GKE and others). On a local one (kind, Kubernetes 1.36.4) it was published with a Spring service, PostgreSQL and a shared Redis: [what to know first](/orchestrator/nestjs/test-and-run).
>
> **Not implemented:** PSO Channels, file uploads and downloads, and PSO Dispatch. The commands refuse, and an application that uses them does not start.

The orchestrator is the public entry point of a workspace. `pso create orchestrator` writes one that runs on **NestJS**:

```bash
pso create workspace shop
cd shop
pso create orchestrator gateway
pso create service catalog
pso dev --install
```

`pso.workspace.json` records it as `"runtime": "node"`, `"role": "orchestrator"`, `"framework": "nestjs"`. An orchestrator without `framework` is the original one.

## What NestJS does and what PSO decides

| Subject | Who is responsible |
|---|---|
| controllers, HTTP decorators, dependency injection | NestJS (`@nestjs/common`) |
| which controllers and providers exist | `MODULE.pso.ts` |
| which endpoints exist, and who may call them | `ROUTES.pso.ts` |
| token validation, scopes, deny by default | `@pso/security` |
| request bodies, Problem Details, rate limits, calls to services | `@pso/http` |
| start-up, TLS, health, logs, telemetry, clean stop | `@pso/nestjs` |

A controller method that no `ROUTES.pso.ts` declares answers `404`, even with a `@Get()`. The application does not start when a declaration and its controller disagree, or when a route has neither a guard nor `public: true`. There is no `AppModule`, no `nest-cli.json` and no NestJS CLI: the folders, the commands and the checks are those of PSO.

```tree title="orchestrators/gateway"
gateway/
  src/
    main.ts  # generated: startOrchestrator({ appDir, port })
    .app/
      guards/jwt.guard.ts  # generated: the PSO JWT guard
      middlewares/
      interceptors/
      filters/
    modules/
      products/  # generated: the reference CRUD; --template empty omits it
        MODULE.pso.ts
        routes/ROUTES.pso.ts
        controllers/
        services/
        providers/
        contracts/
        dto/
        mappers/
    shared/
  tests/  # npm test
  package.json
```

An orchestrator owns no data: it has no database, entity, repository or migration. It calls the [microservices](/backends/runtimes) that do.

## Which orchestrator to choose

| You need | Use |
|---|---|
| NestJS controllers and injection | the default |
| Channels, Dispatch or file transfer **in the orchestrator** | `--runtime pso` |
| the 0.1 project layout | `--runtime pso --structure legacy` |

A workspace may have both kinds ([several orchestrators](/orchestrator/architecture#several-orchestrators-in-one-workspace)). The [comparison](/orchestrator/architecture#which-orchestrator) lists every difference. The rest of this section, *Orchestrator*, shows both: choose NestJS or PSO in the selector at the top of the page. Modules, routes, DTOs, guards, middleware, interceptors and filters are the same in both; [controllers](/orchestrator/nestjs/controllers) are written differently.

## Common mistakes

- Adding an `AppModule` or running `nest generate`: nothing reads those files. Use `pso make:module`.
- Expecting `@Get()` to expose a method. The route in `ROUTES.pso.ts` exposes it.
- Installing TypeORM, Prisma or a database driver here. The data belongs to a service.

## Next steps

- [Controllers and providers](/orchestrator/nestjs/controllers)
- [Generators and CRUD](/orchestrator/nestjs/generators-and-crud)
- [Test, run and containers](/orchestrator/nestjs/test-and-run)
