---
title: Test, run and containers with NestJS
description: Test the real NestJS orchestrator with a test identity provider and a double of the services, run it with pso dev, and start its container behind the edge with mutual TLS.
order: 4
keywords: [nestjs, test, createTestOrchestrator, docker, container, mutual TLS, replicas]
related: [orchestrator/nestjs/overview, operations/containers/docker, security/transport/tls-and-mtls, security/protection/rate-limiting]
---
## Test

`npm test` compiles the project and runs `tests/`. `createTestOrchestrator()` starts the real application on a random local port: declarations, guard, DTO rules and problems included. Only what you replace is false.

```ts title="tests/products/product.api.test.ts"
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { UpstreamClient } from "@pso/http";
import { createTestOrchestrator, type TestOrchestrator } from "@pso/nestjs/testing";
import { assertProblem, fakeUpstreams } from "@pso/testing/http";
import { TestIssuer } from "@pso/testing/security";

const issuer = new TestIssuer();
const record = { id: "7b7b0c39-0f3b-4b52-8c6b-1d7b4ce9f001", name: "Keyboard" };
let app: TestOrchestrator | undefined;

before(async () => {
  await issuer.serve();
  const upstream = fakeUpstreams().on("catalog", "GET", "/products/:id").reply(200, record);
  app = await createTestOrchestrator({ env: { ...process.env, ...issuer.env() }, replace: [[UpstreamClient, upstream]] });
});
after(async () => { await app?.close(); await issuer.close(); });

test("a caller without the scope is refused", async () => {
  const token = issuer.token({ sub: "ana", scopes: ["orders:read"] });
  await assertProblem(await app!.request("GET", `/products/${record.id}`, { token }), { status: 403 });
  assert.equal((await app!.request("GET", "/products/options")).status, 200);
});
```

`replace` accepts any provider of the project: `[[ProductProvider, { find: async () => record }]]`. Use one application at a time in a process, because the token rules belong to the process.

With [Dispatch](/dispatch/overview) enabled, the application needs its broker in the tests too: without the address (`REDIS_URL`, for example) it does
not start (`dispatch initialization failed`). Give the address of a test broker, or run the tests that do not use events with `PSO_DISPATCH_ENABLED=false`.

## Run in development

`pso dev` starts the orchestrator with the services and gives it a development identity. In a second terminal:

```bash
TOKEN=$(pso dev:token)
curl http://localhost:3000/products -H "authorization: Bearer $TOKEN"
```

A project has an `.npmrc` with `install-links=true`. Keep it while the PSO packages come from a folder of your machine: without it npm would load a second copy of NestJS, and injection would fail.

## Run in containers

```bash
pso infra:init --identity keycloak --runtime docker --mtls catalog --users "ana:products:read+products:write"
pso docker:up --vendor
```

The container is the one of every PSO orchestrator: user `1000`, read-only file system, no Linux capabilities, a health check, and no port on the host. The edge is the only way in (`https://api.pso.localhost:8443`).

| Connection | Protection |
|---|---|
| client to edge | TLS |
| edge to orchestrator | TLS with a certificate of the environment |
| orchestrator to `catalog` | mutual TLS: `catalog` refuses a caller without a client certificate |

Without an identity provider the orchestrator does not start (`PSO_SEC_MISSING`): protected routes are never opened by a missing setting.

## Publish to a server

The deployment is the one of every PSO application ([deploy to a VPS](/operations/servers/deploy-to-a-vps)). The artifact holds the compiled project and its production packages:

```bash
pso docker:init --vendor                  # the PSO packages go into vendor/pso
pso build --service gateway
mkdir -p artifacts/gateway
cp -r orchestrators/gateway/{dist,vendor,package.json,.npmrc} artifacts/gateway/
(cd artifacts/gateway && npm install --omit=dev)
tar -czf artifacts/gateway.tgz -C artifacts/gateway .
```

```ts title="deploy/gateway.deployment.pso.ts (the service)"
service: {
  name: "app", runtime: "node", start: ["node", "dist/main.js"], route: { path: "/" },
  health: { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 60 }, shutdownGraceSeconds: 15,
  env: {
    PSO_UPSTREAM_CATALOG: "127.0.0.1:8101",       // the internalPort of the service
    PSO_UPSTREAM_CATALOG_PREFIX: "/catalog",      // its prefix in pso.workspace.json; without it every call is a 404
    PSO_JWT_ISSUER: "https://idp.example.com", PSO_JWT_AUDIENCE: "shop-api", PSO_JWT_JWKS_URI: "https://idp.example.com/.well-known/jwks.json",
  },
},
```

A Spring service counts requests by the address of its caller, and behind an orchestrator every user has the same one. Its default in `staging` and `prod` is 300 requests per minute in total: raise `PSO_RATE_LIMIT_PER_MINUTE` of the service, or the orchestrator answers `502` (`PSO_UPSTREAM_REJECTED`) above it.

## Publish to Kubernetes

Two ways, both with the image that the project's own Dockerfile builds (`pso docker:init --vendor`, then `docker build` and `docker push`):

- [`pso deploy:init --target kubernetes`](/operations/servers/cloud-descriptors) writes the manifests, and you add your connections in a Kustomize overlay.
- A [Kubernetes connection](/operations/servers/kubernetes) publishes signed releases, with rollback.

The orchestrator needs these settings for each service. The manifests already have the first two; in a connection you write all of them in `env`:

```ini
PSO_UPSTREAM_CATALOG=catalog:8081
PSO_UPSTREAM_CATALOG_PREFIX=/catalog                    # its prefix in pso.workspace.json; without it every call is a 404
PSO_UPSTREAM_CATALOG_TLS=true                           # the user's token is never sent to another pod over plain HTTP
PSO_UPSTREAM_CATALOG_TLS_CA_FILE=/run/pso/tls/ca.crt    # for a private certificate authority
```

The service serves HTTPS itself. In a connection, `health.scheme: "https"` and `files` give it the HTTPS probe and its certificate, and give the orchestrator the certificate of the authority: [HTTPS between the orchestrator and a service](/operations/servers/kubernetes#https-between-the-orchestrator-and-a-service). In the manifests, both go into your overlay.

## Configuration

The variables are those of the PSO orchestrator ([environment variables](/reference/environment-variables)): `PSO_JWT_*`, `PSO_UPSTREAM_<NAME>*`, `PSO_HTTP_TLS_*`, `RATE_LIMIT_*` and the limits. Do not write a secret in the project.

With several replicas, the rate limit must be shared: `RATE_LIMIT_PROVIDER=redis` and `RATE_LIMIT_REDIS_URL`, with the `ioredis` package installed in the project. In a development environment, the Redis that `pso docker:up` runs works. In staging and production, a Redis on another host needs `rediss://`: the Redis container of PSO has no TLS, so use a Redis of your own (`"redis": { "provider": "external" }` in the environment).

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `PSO_SEC_MISSING` | no identity provider for this environment | `pso dev`, or declare one with `pso infra:init --identity keycloak` |
| `rate limit provider "redis" needs the ioredis package` | the package is optional | `npm install ioredis` in the orchestrator, then build the image again |
| NestJS says it cannot resolve a dependency that is registered | two copies of NestJS | restore `.npmrc`, delete `node_modules` and install again |
| `504` on the first call after the start | the service was still warming up | repeat the call; it is the same limit as in every PSO orchestrator |

## Next steps

- [Docker](/operations/containers/docker)
- [Rate limiting](/security/protection/rate-limiting)
