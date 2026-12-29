---
title: Testing NestJS services
description: The tests a new NestJS service contains, createTestService and TestIssuer, replacing a repository, integration tests on PostgreSQL, how pso test runs them, and generated pending tests.
order: 7
keywords: [nestjs, testing, node test, createTestService, TestIssuer, integration, postgresql, coverage, watch, pending, experimental]
related: [testing/overview, testing/running, testing/diagnostics, backends/nestjs/security, backends/nestjs/database]
---
> [!STATUS]
> **Implemented and verified (experimental).** The unit and integration tests of a generated service ran with `pso test`, the latter on PostgreSQL, and the unit tests with `--coverage`. **Not validated:** `--watch` on a NestJS service.

A NestJS service is tested with Node's own runner, as the orchestrator is; Jest is not used. `@pso/nestjs/testing` starts the **real** service on a local port, with its configuration, access rules, body checks and problems, so a test sees what a client sees.

## What a new service contains

| File | Category | What it checks |
|---|---|---|
| `tests/service.test.ts` | unit | the service starts, the probes answer, a path without a token is refused |
| `tests/products.test.ts` | unit | the API with real tokens: 201, 200, 204, 400, 401, 403, 404, 409 and paging. Only the repository is replaced |
| `tests/products.integration.test.ts` | integration | the repository and the migrations on PostgreSQL |

## Start the service in a test

```typescript icon="nestjs" title="tests/service.test.ts"
// The real service (configuration, access rules, problems, routes) on a local port, without a database.
let service: TestService;
before(async () => { service = await createTestService({ modules, env: { PSO_SERVICE_NAME: "catalog", PSO_SERVICE_PREFIX: "/catalog" } }); });
after(async () => { await service?.close(); });

test("nothing is open: a path without a token is refused with a problem", async () => {
  const r = await service.request("GET", "/catalog/anything");
  assert.equal(r.status, 401);
  assert.match(r.headers.get("content-type") ?? "", /^application\/problem\+json/);
});
```

| Helper | From | What it does |
|---|---|---|
| `createTestService({ modules, env, replace })` | `@pso/nestjs/testing` | starts the service. `replace` is a list of `[class, value]`: what NestJS injects instead |
| `service.request(method, path, { token, body, headers })` | | sends one request and gives `status`, `headers.get(name)`, `text()` and `json()` |
| `new TestIssuer({ audience })`, `serve()`, `env()`, `token({ sub, scopes })` | `@pso/testing/security` | a test identity provider: `env()` gives the service its settings, `token()` signs a token the service really verifies |

There is no database behind `createTestService`. A repository the test did not replace fails when it is used, and the message says to replace it.

## Replace a repository

The test gives the service an object with the repository's methods, so each rule is tested without SQL:

```typescript icon="nestjs" title="tests/products.test.ts"
before(async () => {
  issuer = new TestIssuer({ audience: "catalog" });
  await issuer.serve();
  products = new InMemoryProducts();
  service = await createTestService({ modules, env: { PSO_SERVICE_NAME: "catalog", PSO_SERVICE_PREFIX: "/catalog", ...issuer.env() }, replace: [[ProductsRepository, products]] });
  read = issuer.token({ sub: "ana", scopes: ["products:read"] });
  write = issuer.token({ sub: "ana", scopes: ["products:read", "products:write"] });
});

test("401 without a valid token, 403 without the scope", async () => {
  await problem(await service.request("GET", PATH), 401);
  await problem(await service.request("GET", PATH, { token: "not-a-token" }), 401);
  await problem(await service.request("POST", PATH, { token: read, body: BODY }), 403);
```

Write one like the last for each new route: a caller without a token, a caller without the scope, and nothing changed.

## Run them

```bash
pso test --service catalog
```

```text evidence="verified"
Project:  catalog
Runtime:  NestJS (node:test)
Category: Unit
Runner:   node:test

PASS  tests/products.test.ts    6/6
PASS  tests/service.test.ts     2/2
```

The category comes from the file name: `*.integration.test.ts`, `*.contract.test.ts` and `*.e2e.test.ts` run with `--type integration`, `--type contract` and `--type e2e`; every other `*.test.ts` is a unit test. `npm test` in the service runs all of them without the PSO report. `--coverage` adds the lines and branches of `src/` the tests reached.

## Integration tests

They need a PostgreSQL database made for tests. Give its settings in the environment of the command:

```bash
PSO_DB_HOST=127.0.0.1 PSO_DB_NAME=catalog_test PSO_DB_USER=catalog PSO_DB_PASSWORD=change-me pso test --service catalog --type integration
```

```text evidence="verified"
Category: Integration
Runner:   node:test

PASS  tests/products.integration.test.ts    3/3
```

The tests apply the service's own migrations and remove the rows they wrote. Without `PSO_DB_HOST` they are reported as skipped, not as passed.

## Generate a test

`pso make:test OrdersService --service catalog` writes a test with one case per public method. Each case starts **pending**: the report counts it as incomplete until you write it.

## What goes wrong

- **`this test service has no database: replace the repository`.** The test reached a repository it did not replace.
- **`401` with a token of `TestIssuer`.** The service did not receive `...issuer.env()`, or `audience` differs from the one in the token.
- **The integration tests are skipped.** `PSO_DB_HOST` is not set for the command.
- **`3D000` or `does not exist` at the start of an integration test.** The database in `PSO_DB_NAME` must exist; the tests create tables, not databases.

## Common mistakes

- **Testing a controller by calling its method.** Nothing checks the token, the scope or the body then. Send a request.
- **Pointing the integration tests at the development database.** They apply migrations and delete rows; use one of their own.
- **Forgetting `service.close()`.** The next test file may wait for the port or the pool. On Windows, `close()` also waits a moment, because Node.js 24 can crash when a test process is ended right after it loaded a large application.
