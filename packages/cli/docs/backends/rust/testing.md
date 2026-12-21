---
title: Testing Rust services
description: The tests a new Rust service contains, the pso-testing helpers that run the real PSO pipeline in-process, how categories map to Rust modules, and how pso test runs and reports them.
order: 7
status: partial
keywords: [rust, testing, cargo test, libtest, pso-testing, TestClient, TestIssuer, TestDatabase, integration, pending, experimental]
related: [testing/overview, testing/running, testing/diagnostics, backends/rust/security, backends/rust/database]
---
> [!STATUS]
> **Not implemented:** `pso test --coverage` and `pso test --watch` for a Rust service. Both are reported as unsupported options and the run goes on without them; run `cargo llvm-cov` or `cargo watch` yourself if you need them.

A Rust service is tested with Cargo's own harness (`cargo test`), and `pso test` reads its output into the PSO report: the same categories, statuses and diagnostics as every runtime. The `pso-testing` crate adds what a PSO test needs to exercise the real pipeline without a network: an in-process client, a test identity provider and a throwaway database.

## What a new service contains

| File | Category | What it checks |
|---|---|---|
| `tests/health.rs` | unit | the service starts and `/health/live` answers through the pipeline (no database) |
| `tests/product_request.rs` | unit | the rules of a product request and of a list query, without HTTP or a database |
| `tests/products.rs` | integration | the API end to end, against a PostgreSQL database created for the run |

## The helpers that make the pipeline real

| `pso_testing::` | What it is |
|---|---|
| `settings(service, overrides)` | the settings a test runs with: the process environment plus the overrides |
| `TestClient::new(app)` | sends requests to the built application in-process. Each request goes through the real parser, security, validation and problem responses (`get`, `post`, `put`, `delete`, `send`) |
| `TestIssuer::new(issuer, audience)` | a test identity provider with a throwaway ES256 key. `token(subject, scopes)` signs a token, and `authenticator(&settings)` gives the service the **real** verifier trusting that key |
| `TestDatabase::create(&settings)` | creates a fresh database next to the configured one (`<name>_test_<random>`). `settings(...)` points the service at it, and `drop_database()` removes it |
| `TestResponse` | `status`, `header(name)`, `text()`, `json()` |

The tokens are checked by the same code as in production. Their issuer, audience, expiry and signature are all verified; a test cannot pass with a token production would refuse.

## Writing a test

A unit test calls the code directly. This one is generated:

```rust title="tests/health.rs"
#[tokio::test]
async fn the_service_is_alive() {
    let settings = settings("catalog", &[("PSO_SERVICE_PREFIX", "/catalog"), ("PSO_LOG_LEVEL", "error")]).unwrap();
    let app = pso::Service::new("catalog").settings(settings).build(app::routes).await.unwrap();
    let r = TestClient::new(app).get("/health/live", &[]).await.unwrap();
    assert_eq!(r.status, 200, "{}", r.text());
    assert_eq!(r.header("content-type"), Some("application/json"));
}
```

An integration test builds the service on a fresh database, with a test identity provider, then talks HTTP to it:

```rust title="tests/products.rs (abridged)"
let database = TestDatabase::create(&settings).await.unwrap().unwrap_or_else(|| panic!("PostgreSQL is not configured: ..."));
let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
let service = app::service().settings(database.settings(&settings)).authenticator(issuer.authenticator(&settings).unwrap());
let client = TestClient::new(service.build(app::routes).await.unwrap());

let write = format!("Bearer {}", issuer.token("tester", &["products:write"]).unwrap());
let r = client.post("/catalog/products", &[("authorization", write.as_str())], &body).await.unwrap();
assert_eq!(r.status, 201, "{}", r.text());
```

`app::service()` applies the migrations to the new database, as at a real start, so the test sees the schema production has.

## Categories are modules

A test's category is the module it sits in, so a test file says what it is without any attribute of PSO's:

```rust title="tests/products.rs"
/// Integration tests (`pso test --type integration` selects this module): they need PostgreSQL.
mod integration {
    // ...
}
```

| Module | Category | `pso test` |
|---|---|---|
| none (top level) | unit | `pso test --service catalog` |
| `mod integration` | integration | `pso test --service catalog --type integration` |
| `mod contract` | contract | `--type contract` |
| `mod e2e` | e2e | `--type e2e` |

## Generating a test

`pso make:test <Name> --service catalog` finds the type or function in `src/` and writes `tests/<name>.rs` with one test per public method of `impl Name`, plus `--type` for the module. Each test starts **pending**: it is ignored with the reason `PENDING: ...`, and the report counts it as incomplete, never as passed, until you write it and remove the `#[ignore]`:

```rust title="tests/orders_request.rs (generated)"
#[test]
#[ignore = "PENDING: write the scenario of OrdersRequest.validate"]
fn validate() {
    // Arrange: a OrdersRequest with the data this scenario needs
    // Act: call app::modules::orders::request::OrdersRequest::validate
    // Assert: assert_eq!(actual, expected);
}
```

`pso make:test <event> --type contract` writes a contract test of a Dispatch event declared in `dispatch/catalog.events.json` ([Dispatch](/backends/rust/dispatch)).

## How `pso test` runs it

`pso test` runs `cargo test --locked --no-fail-fast` with the module filters of the category, reads the harness's output and prints the PSO report:

```text evidence="verified"
PSO Testing 0.3.0

Project:  catalog
Runtime:  PSO for Rust (cargo test)
Category: Unit
Runner:   cargo test (libtest)

PASS  health             1/1
PASS  product_request    5/5

Status:   PASSED
```

A failed assertion shows the actual and expected values (Rust's `left` and `right`) and the file and line. An unexpected panic shows its message. `--filter <text>` selects tests by name, and `--failed` runs again only the tests that failed last time.

## Integration tests

Integration tests need PostgreSQL. Give `pso test` the `PSO_DB_*` settings: the database named by `PSO_DB_NAME` must exist, because the test databases are created next to it. Without the settings each test fails and says what is missing:

```text evidence="verified"
FAIL  products      0/3

PSO_TEST_UNEXPECTED_EXCEPTION  The test threw an exception it did not expect

Location:
  tests/products.rs:42:36

Details:
  PostgreSQL is not configured: set PSO_DB_HOST, PSO_DB_PORT, PSO_DB_USER and PSO_DB_PASSWORD
```

With them, each test gets its own database, dropped at the end:

```text evidence="verified"
Category: Integration
Runner:   cargo test (libtest)

PASS  products      3/3
```

## What goes wrong

- **`database error 3D000` when an integration test starts.** The database in `PSO_DB_NAME` does not exist. Create it, or point `PSO_DB_NAME` at one that does (such as `postgres`).
- **A test passes alone and fails with others.** Tests in one file run in parallel threads. Give each its own data, or its own `TestDatabase` as the template does.
- **A compile error instead of a report.** `pso test` stops and shows the compiler's message; the code does not build.

## Common mistakes

- **Setting environment variables inside a test.** `std::env::set_var` is `unsafe` in edition 2024 and races between threads. Pass overrides to `pso_testing::settings` instead.
- **Making a route public so a test can reach it.** Sign a token with `TestIssuer` instead.
- **Leaving `#[ignore]` without a reason.** A plain ignored test is reported as skipped. A pending one carries `PENDING:` so the report counts it as unfinished work.
