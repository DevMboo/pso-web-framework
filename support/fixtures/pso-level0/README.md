# pso-level0

**Responsibility: manual validation of level 0, "create a workspace and start developing" (0.3.2).**

The workspace was made with the shortest path and nothing else: no `pso.infra.json`, no keys, no `.env`, no Docker.

```bash
pso create workspace pso-level0
pso create orchestrator gateway     # reference CRUD: products routes behind the jwt guard
pso create service catalog          # Spring Boot, PostgreSQL, serves /products
```

The only edit after generation: the `@pso/*` dependencies of `orchestrators/gateway/package.json` point at `packages/<pkg>` with a
relative `file:` path (see [the fixtures rules](../README.md#rules)).

## Prerequisites

- Node.js 24 and the PSO CLI of this checkout (`node packages/cli/bin/pso.js`, or an installed `pso`).
- For `catalog`: a JDK 21+ and the PSO Java artifacts (`pso java:install`); no PostgreSQL to install (see "The database at level 0").

## Run it

```bash
cd support/fixtures/pso-level0
pso dev --install                      # gateway and catalog: works with nothing prepared (no keys, no .env, no Docker)
TOKEN=$(pso dev:token)                 # second terminal: a token with every scope of the routes
curl -i http://127.0.0.1:3000/products -H "authorization: Bearer $TOKEN"
```

Expected (verified on 2026-12-20):

| Request | Answer |
|---|---|
| no token | `401` |
| a token with a forged signature | `401` |
| `pso dev:token --scopes nothing:here` | `403` |
| `pso dev:token` | `200` with the products stored in the development database (`502` with `pso dev --only gateway`: no service behind `/products`) |

The first `pso dev` creates the development signing key in `.infra/identity/dev/`. It is ignored by Git (the `.infra/` rules): never
commit it.

## The database at level 0

`catalog` receives no `DB_URL`, so `pso dev` runs it on its embedded development PostgreSQL (Maven profile `pso-dev-db`,
`services/catalog/src/dev/java/com/pso/catalog/DevDatabaseConfig.java`). Expect the line
`[pso] catalog: development database: embedded PostgreSQL, data in .infra/work/db/catalog/ (no DB_URL given)`; Flyway then applies
`V1__create_products.sql`. The data survives restarts; delete `.infra/work/db/catalog/` (with `pso dev` stopped) to start empty.
The first start downloads the PostgreSQL binaries through Maven, once per machine.

This fixture's `catalog` was created before the profile existed and received it from `pso database:enable postgresql --service catalog`,
the path an existing service takes.
