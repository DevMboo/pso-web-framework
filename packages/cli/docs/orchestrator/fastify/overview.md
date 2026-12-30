---
title: Fastify orchestrator
description: What --runtime fastify writes, which part is Fastify and which part is PSO, how to create, run and test it, and when to choose it.
order: 1
status: implemented
keywords: [fastify, orchestrator, create orchestrator, runtime fastify, framework, light]
related: [orchestrator/fastify/controllers-and-plugins, orchestrator/architecture, orchestrator/nestjs/overview, orchestrator/pso/overview, orchestrator/routes]
prerequisites: [A PSO workspace (pso create workspace), Node.js 24 or newer]
---
> [!STATUS]
> **Implemented and verified.** A generated Fastify orchestrator ran in development with a Spring Boot service and PostgreSQL: the whole CRUD, and the `400`, `401`, `403`, `404` and `409` answers. The complete container environment (`pso docker:up`) ran with two replicas behind the edge, Keycloak, one rate limit in Redis and mutual TLS to the service; each container ran as user `1000`, with a read-only file system and no Linux capabilities, and stopped cleanly. It was also published over SSH to a disposable Linux server (systemd and nginx, a container and not an external cloud) with its Spring service, PostgreSQL and Redis, and updated and rolled back under traffic without a failed request. The same was done on a local Kubernetes cluster (kind, Kubernetes 1.36.4), with the generated manifests and with signed releases, and with mutual TLS to the service. Channels, Dispatch and file transfer ran with a Spring Boot service that stores files, the browser client and each broker (Redis, RabbitMQ and Kafka), and in the complete container environment (`pso docker:up`) with two replicas, Keycloak, Redis and mutual TLS to the service. Channels, Dispatch and file transfer also ran on a local Kubernetes cluster with two replicas, files on a persistent volume and in an S3 compatible store, and an update while files were downloaded.
>
> **Not validated:** a managed Kubernetes cluster (EKS, AKS, GKE and others), and a frontend calling this orchestrator from a browser.

This orchestrator runs on **Fastify**. Ask for it with `--runtime fastify`:

```bash
pso create workspace shop
cd shop
pso create orchestrator gateway --runtime fastify
pso create service catalog
pso dev --install
```

`pso.workspace.json` records it as `"runtime": "node"`, `"role": "orchestrator"`, `"framework": "fastify"`.

## What Fastify does and what PSO decides

| Subject | Who is responsible |
|---|---|
| receiving requests, plugins and hooks, sending answers | Fastify 5 |
| controllers, parameters, bodies, Problem Details, rate limits, calls to services | `@pso/http` |
| which controllers and providers exist | `MODULE.pso.ts` |
| which endpoints exist, and who may call them | `ROUTES.pso.ts` |
| token validation, scopes, deny by default | `@pso/security` |
| start-up, TLS, health, logs, telemetry, clean stop | `@pso/fastify` |

Fastify has no controllers of its own, so this orchestrator uses those of PSO. The folders, generators, checks and container are those of every PSO orchestrator ([architecture](/orchestrator/architecture)), and a path that no `ROUTES.pso.ts` declares answers `404`.

## When to choose it

| You need | Use |
|---|---|
| few dependencies, or a plugin of Fastify such as compression | `--runtime fastify` |
| NestJS controllers and injection | the default |
| to pass a request or an answer on as a stream, without reading it | `--runtime pso` |

All three have [Channels](/orchestrator/connections/channels), [Dispatch](/dispatch/overview) and [file transfer](/orchestrator/requests/file-uploads), with the same commands.

## Test

`npm test` compiles the project and runs `tests/`. `createTestOrchestrator()` starts the real application on a random local port, and only what you replace is false:

```ts title="tests/health.test.ts"
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createTestOrchestrator, type TestOrchestrator } from "@pso/fastify/testing";
import { TestIssuer } from "@pso/testing/security";

const issuer = new TestIssuer();
let app: TestOrchestrator | undefined;
before(async () => { await issuer.serve(); app = await createTestOrchestrator({ env: { ...process.env, ...issuer.env() } }); });
after(async () => { await app?.close(); await issuer.close(); });

test("a caller without a token is refused", async () => {
  assert.equal((await app!.request("GET", "/products")).status, 401);
});
```

`replace: [[UpstreamClient, fakeUpstreams()]]` answers for the services; the generated `tests/products` shows it.

With [Dispatch](/dispatch/overview) enabled, the application needs its broker in the tests too: without the address (`REDIS_URL`, for example) it does
not start (`dispatch initialization failed`). Give the address of a test broker, or run the tests that do not use events with `PSO_DISPATCH_ENABLED=false`.

## Run and publish

`pso dev`, `pso build`, `pso docker:build`, `pso docker:up` and the deployment commands treat it like the others. The settings are the same too: [Test, run and containers](/orchestrator/nestjs/test-and-run) describes them for the NestJS orchestrator, and only the name of the package changes. [Publish to a server](/orchestrator/nestjs/test-and-run#publish-to-a-server) and [Publish to Kubernetes](/orchestrator/nestjs/test-and-run#publish-to-kubernetes) have the commands and the settings that were tested with this orchestrator too.

## Common mistakes

- Registering a route with `app.get()`. It answers `404`: declare it in `ROUTES.pso.ts`.
- Removing `.npmrc`. Without `install-links=true`, packages that come from a folder of your machine do not find the project's Fastify.
- Installing a database driver here. The data belongs to a [service](/backends/runtimes).

## Next steps

- [Controllers and plugins](/orchestrator/fastify/controllers-and-plugins)
- [Routing](/orchestrator/routes)
