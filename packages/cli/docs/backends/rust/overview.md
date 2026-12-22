---
title: Rust services (experimental)
description: What PSO gives a Rust service, the files `pso create service --runtime rust --experimental` writes, the folder of each feature, and how the service runs in development and in containers.
order: 1
keywords: [rust, cargo, tokio, experimental, service, runtime, modules, clippy]
related: [backends/rust/configuration, backends/rust/database, backends/rust/security, backends/rust/testing, backends/rust/dispatch, backends/rust/http-client, backends/runtimes]
prerequisites: [A PSO workspace (pso create workspace), Rust 1.100 or newer through rustup, or Docker for the pinned toolchain image]
---
> [!STATUS]
> **Distribution:** the PSO crates (`pso`, `pso-json`, `pso-testing` and the crates they use) are not on crates.io. They ship as source in the CLI's development kit and are copied into each service's `.pso/vendor/cargo` folder, which `Cargo.toml` points at.
>
> **Implemented and verified (experimental).** A Rust service ran in development and as its production image against PostgreSQL and a development identity provider. It also ran in the Docker stack started by `pso docker:up`: edge, a Node orchestrator, the service with `mtls: true`, PostgreSQL and the `pso-dev` identity provider. The reference CRUD answered through the edge (201, 200; 401 without a token; 403 without the write scope). A direct connection to the service without a client certificate was refused during the TLS handshake.
>
> **Not validated:** a deployment to a server with `pso deploy`.

PSO for Rust is an **experimental** runtime: the command that creates the service asks for `--experimental`, and what the runtime does not have yet is refused with a message instead of imitated. Its pages list those gaps where they belong ([Security](/backends/rust/security), [Testing](/backends/rust/testing)).

A Rust service is an ordinary Cargo project on Rust 1.100 (edition 2024) and the Tokio runtime. What a client or an operator sees is the same as with every other PSO runtime: the service prefix, deny-by-default security on validated JWTs, RFC 9457 problems with the PSO codes, the correlation id, JSON logs, W3C trace context with spans exported over OTLP when a collector is configured ([Configuration](/backends/rust/configuration#traces-and-log-export)), `/health/live`, `/health/ready` and `/metrics`.

The PSO crates are PSO's own code. The only third-party crates are Tokio (the async runtime), ring (cryptography) and rustls with tokio-rustls (TLS); PSO never implements cryptography or TLS itself.

| Crate | What it is | What you use from it |
|---|---|---|
| `pso` | the service: start-up, configuration, the HTTP server and its pipeline, JWT validation, PostgreSQL, migrations, logs, spans and their OTLP export, calls to other services. It re-exports what a service needs | `Service`, `Context`, `Router`, `Access`, `Request`, `Response`, `HandlerResult`, `Problem`, `FieldProblem`, `Pool`, `ServiceClient`, `Caller`, `UpstreamError`, `Json` (derive), `Uuid`, `Decimal`, `Timestamp` |
| `pso-json` | JSON reading and writing, and the `Json` derive's runtime | `Value`, `parse`, `FromJson`, `ToJson` |
| `pso-testing` | test-only helpers ([Testing](/backends/rust/testing)) | `TestClient`, `TestIssuer`, `TestDatabase`, `settings` |

## Create the service

```bash
pso create service catalog --runtime rust --experimental
```

Without `--experimental` the command stops before writing anything and says why. With it, the command renders the template, registers the service in `pso.workspace.json` (port, prefix `/catalog`, PostgreSQL, readiness path `/health/ready`), copies the development kit and locks the dependencies with `cargo generate-lockfile`. When `cargo` is not installed it runs that step in the pinned toolchain image (`--toolchain docker`). The end of the output:

```text evidence="verified"
registered "catalog" in pso.workspace.json (port 8081)
PSO development kit 60 source file(s) -> services/catalog/.pso/vendor/cargo
locked the dependencies (installed tools)
```

## What the service contains

```tree title="services/catalog (pso create service catalog --runtime rust --experimental)"
catalog/
  Cargo.toml  # generated: the PSO crates (path dependencies), the lints, the release profile
  Cargo.lock  # generated: the full resolution; builds use --locked
  rust-toolchain.toml  # generated: Rust 1.100.1 with clippy and rustfmt
  clippy.toml  # generated
  rustfmt.toml  # generated
  Dockerfile  # generated: cargo build stage, non-root runtime on debian:trixie-slim
  src/
    main.rs  # generated: starts the service
    lib.rs  # generated: declares app and modules
    app/  # what the whole service shares
      mod.rs  # generated: service(): the name and the migrations folder
      state.rs  # generated: the state every handler receives
      routes.rs  # generated: the route table, the routes of every module
    modules/  # one folder per feature
      mod.rs  # generated: the list of modules
      products/  # generated: the reference CRUD API
        routes.rs  # paths and scopes
        controller.rs  # HTTP in and out
        request.rs  # what a client may send, and its rules
        model.rs  # what the API returns
        service.rs  # the rules: unique SKU, not found, optimistic concurrency
        repository.rs  # the SQL
  migrations/
    V1__create_products.sql  # generated: the products table
  dispatch/
    catalog.events.json  # generated: the Dispatch event contracts, empty at first
  tests/
    health.rs  # generated: the service starts and answers through the PSO pipeline
    product_request.rs  # generated: unit tests of the request rules
    products.rs  # generated: the API through the real pipeline, against PostgreSQL
  .pso/
    vendor/cargo/  # generated, not committed: the PSO crates as source
```

A feature is a folder of `src/modules/`, and every folder has the same files, each with one job. A reader who knows one module knows where everything is in the others, and a module that grows does not mix HTTP, rules and SQL in one file:

| File | Its job | What it must not do |
|---|---|---|
| `routes.rs` | the paths of the feature and the access rule of each | contain handlers |
| `controller.rs` | read the request (body, path, query), call the service, build the response | hold a business rule or SQL |
| `request.rs` | the request body and query, and their validation | touch the database |
| `model.rs` | the types the API returns, and how a row becomes one | decide anything |
| `service.rs` | the business rules, and what a database answer means (`404`, `409`) | build HTTP responses |
| `repository.rs` | one function per SQL statement, with bound parameters | decide what a result means |

The service starts in two lines, and the route table lists the modules:

```rust title="src/main.rs"
//! catalog: reads the PSO environment, applies the migrations, and serves until Ctrl+C or SIGTERM.

fn main() -> std::process::ExitCode {
    app::service().run(app::routes)
}
```

```rust title="src/app/routes.rs"
//! The route table: the routes of every module, served under `PSO_SERVICE_PREFIX`. `pso make:controller` adds a new module's routes
//! here; PSO authenticates every request, and each route declares what it needs.

use pso::{Context, Router};

use super::State;

/// The routes, and the state their handlers receive.
pub fn routes(context: Context) -> (State, Router<State>) {
    let routes = Router::new();
    let routes = routes.merge(crate::modules::products::routes());
    (State::new(context), routes)
}
```

`Service::run` reads and validates the whole configuration ([Configuration](/backends/rust/configuration)), opens the PostgreSQL pool, applies the migrations ([Database](/backends/rust/database)), sets up JWT validation ([Security](/backends/rust/security)), checks the routes, and serves until Ctrl+C or SIGTERM. On SIGTERM it accepts no new connection, answers new requests on open connections with `503`, and gives the requests in flight 30 seconds to finish. When any step fails, the process prints why and exits with code 1.

The library crate is named `app` (`[lib] name = "app"` in `Cargo.toml`), so `main.rs` and the tests reach the service as `app::service`, `app::routes` and `app::modules::products::...`.

A feature's own files are short. Its routes are a table, one row per route: the method, the path, who may call it, and the handler of its controller. The table is checked when the service compiles ([Security](/backends/rust/security#declaring-access)):

```rust title="src/modules/products/routes.rs"
/// The routes of `/products`.
pub fn routes() -> Router<State> {
    pso::routes! {
        scopes = ["products:read", "products:write"];

        POST   "/products"      scopes("products:write") => controller::create,
        GET    "/products"      scopes("products:read")  => controller::list,
        GET    "/products/{id}" scopes("products:read")  => controller::find,
        PUT    "/products/{id}" scopes("products:write") => controller::update,
        DELETE "/products/{id}" scopes("products:write") => controller::delete,
    }
}
```

```rust title="src/modules/products/controller.rs"
/// `POST /products`: `201` with the product and its `Location`.
pub(super) async fn create(state: Arc<State>, request: Request) -> HandlerResult {
    let input = request.json::<ProductRequest>()?.validate()?;
    let product = service::create(&state.db, &input).await?;
    Ok(Response::created(&format!("{}/{}", request.path(), product.id), &product))
}
```

A handler returns `HandlerResult`: an `Err(Problem)`, from `?` or written out, becomes the RFC 9457 response with its PSO code and the correlation id.

## Add a feature

The generators write one file per role into `src/modules/<name>/` and declare it, so the project compiles right away:

| You add | Generator | It writes |
|---|---|---|
| routes and their handlers | `pso make:controller <name> --service catalog` | `routes.rs`, `controller.rs`; adds the module to `src/modules/mod.rs` and its routes to `src/app/routes.rs` |
| a request body and its rules | `pso make:dto <name> --service catalog` | `request.rs` |
| a type the API returns, read from a row | `pso make:entity <name> --service catalog` | `model.rs` |
| business rules | `pso make:service <name> --service catalog` | `service.rs`, and `repository.rs` when the module has none |
| SQL statements | `pso make:repository <name> --service catalog` | `repository.rs` |
| a schema change | `pso make:migration <name> --service catalog` | `migrations/V<next>__<name>.sql` |
| a test | `pso make:test <Name> --service catalog` | `tests/<name>.rs` ([Testing](/backends/rust/testing)) |

Each new file is also declared in the module's `mod.rs` (created when the module is new). A declaration that is already there is left alone, and existing code is never overwritten:

```text evidence="verified"
created    src/modules/orders/controller.rs
created    src/modules/orders/routes.rs
updated    src/app/routes.rs
updated    src/modules/mod.rs
created    src/modules/orders/mod.rs
```

Generators the runtime has no use for stop before writing anything and say why. `pso make:middleware` and `pso make:dispatch-handler` are among them.

## Running it

| Goal | Command | What runs |
|---|---|---|
| development | `pso dev --service catalog` | `cargo run --locked` on the workspace port |
| development, with PostgreSQL and the identity provider in containers | `pso dev --service catalog --with-dependencies` (needs `pso.infra.json`) | the same process, plus `.infra/env/<env>/catalog.env` |
| tests | `pso test --service catalog` | `cargo test --locked` with the PSO category ([Testing](/backends/rust/testing)) |
| a compile and lint check | `pso build --service catalog` | `cargo fetch`, `cargo build --all-targets`, then `cargo clippy --all-targets -- -D warnings` |
| the production image | `pso docker:build`, then `pso docker:up` | the release binary, as user `10001` with `PSO_ENV=production` |

`--toolchain native|docker` (or `PSO_TOOLCHAIN`) chooses between the `cargo` on your machine and the pinned image `rust:1.100.1-slim-trixie` with clippy and rustfmt. `pso doctor` shows which one a workspace uses. PSO does not install Rust or Docker.

`pso build` fails on a clippy warning. The template denies `clippy::all`, warns on `clippy::pedantic` and forbids `unsafe`, and `-D warnings` turns every warning into an error. The generated code passes this check; your code must too.

## What you will see

The service does not start without a database it can reach, because it applies its migrations first ([Database](/backends/rust/database)). With the PostgreSQL settings in `services/catalog/.env`, `pso dev` gives the service a development identity and starts it:

```text evidence="verified"
[pso] catalog: environment: the process environment, services/catalog/.env (5 variables)
[pso] catalog: development identity: PSO_JWT_ALGORITHMS, PSO_JWT_AUDIENCE, PSO_JWT_ISSUER, PSO_JWT_JWKS_URI
[catalog] {"ts":"2026-12-21T14:55:51.326Z","level":"info","logger":"pso.data","message":"migrations applied","service":"catalog","versions":[1]}
[catalog] {"ts":"2026-12-21T14:55:51.326Z","level":"info","logger":"pso.http","message":"service started","service":"catalog","address":"127.0.0.1:8081","prefix":"/catalog","tls":false}

Ready:
  catalog            http://127.0.0.1:8081      READY/UP
```

With a token from `pso dev:token --scopes products:read,products:write`, a product is created under the prefix. The id, the times and the correlation id change on every run:

```http evidence="verified"
HTTP/1.1 201 Created
content-type: application/json
location: /catalog/products/fc8ee824-abe3-4731-a6f3-ac3eeb4b0907
x-correlation-id: aca5eb15-d250-4c82-9ac4-50e8d6f1c975
x-content-type-options: nosniff
referrer-policy: no-referrer
x-frame-options: DENY
cache-control: no-store

{"id":"fc8ee824-abe3-4731-a6f3-ac3eeb4b0907","sku":"KB-100","name":"Keyboard","description":null,"price":"49.90","active":true,"createdAt":"2026-12-21T14:56:01.317Z","updatedAt":"2026-12-21T14:56:01.317Z"}
```

## How it fits the workspace

The service owns its endpoints under its prefix and checks every token itself. The orchestrator forwards public routes to it by name and may check scopes early, but the service's own access rules decide ([Security](/backends/rust/security)). It calls other services by name through `pso::ServiceClient` or a typed client of `pso make:client`, with mutual TLS, retries, an optional circuit breaker and service credentials ([Calls to other services](/backends/rust/http-client)). It publishes and consumes PSO Dispatch events over Redis Streams, RabbitMQ or Kafka ([Dispatch](/backends/rust/dispatch)).

## Limits and what goes wrong

- **`--template empty`** leaves out the products module, its migration and its tests. `src/modules/mod.rs` and `src/app/routes.rs` then list no module, the service starts, and `pso test` runs `tests/health.rs`.
- **No database, no start.** `PSO: the service cannot start: the migrations cannot run: the database is unavailable: connection refused`, then exit code 1. Give the service PostgreSQL ([Database](/backends/rust/database)).
- **A setting of a capability the runtime does not have** (token revocation or introspection) stops the start with "is not available in the experimental Rust runtime yet". It is never silently ignored ([Configuration](/backends/rust/configuration)).
- **`pso build` fails on lints** that `cargo build` alone accepts. Read the clippy message; it names the lint and the fix.
- What no runtime of this version generates is listed in [Runtimes: limits](/backends/runtimes#limits-and-what-is-not-supported).
