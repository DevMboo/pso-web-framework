---
title: Rust persistence and migrations
description: How a Rust service talks to PostgreSQL through PSO's own driver, where the SQL goes, how transactions and errors work, and how SQL migrations are applied at start.
order: 3
keywords: [rust, postgresql, sql, migrations, repository, transaction, pool, pso-data, experimental]
related: [backends/rust/overview, backends/rust/configuration, backends/rust/testing, operations/local/local-development]
prerequisites: [A Rust service created with the CRUD template (the default), PostgreSQL the service can reach]
---
A Rust service uses PostgreSQL through PSO's own driver, `pso::data`. It speaks the PostgreSQL protocol, uses TLS through rustls, and logs in with SCRAM-SHA-256 through ring. There is no ORM and no query builder: you write SQL, every value travels as a bound parameter (`$1`, `$2`...), and a row becomes a Rust type in one small function you can read.

## Starting state

The service needs PostgreSQL at start, because it applies its migrations before it serves. Give it the `PSO_DB_*` settings ([Configuration](/backends/rust/configuration)):

- **With `pso.infra.json`:** `pso dev --service catalog --with-dependencies` starts the workspace's PostgreSQL in a container and passes its settings.
- **With a PostgreSQL of your own:** put the settings in `services/catalog/.env`. The database must exist (`PSO_DB_NAME`, by default the service name with `_` for `-`).

```bash title="services/catalog/.env"
PSO_DB_HOST=127.0.0.1
PSO_DB_PORT=5432
PSO_DB_USER=catalog
PSO_DB_PASSWORD=change-me
```

Without a database the process stops at once and says so:

```text evidence="verified"
PSO: the service cannot start: the migrations cannot run: the database is unavailable: connection refused
```

## The pool and the connection

`Service::run` opens a `Pool` from the settings and hands it to `State` through the `Context`. A service function takes a connection from it for the work it does:

```rust title="src/modules/products/service.rs"
/// A product.
///
/// # Errors
/// `404` when it does not exist.
pub async fn find(db: &Pool, id: Uuid) -> Result<Product, Problem> {
    let mut db = db.get().await?;
    repository::find(&mut db, id).await?.ok_or_else(|| not_found(id))
}
```

- The pool keeps at most `PSO_DB_POOL_SIZE` sessions (default 10). A request waits at most 10 seconds for a free one, then gets `503`; it never joins an unbounded queue.
- A broken session is thrown away instead of reused. A session idle for more than five minutes is closed rather than trusted, because a proxy or a firewall may have dropped it silently.
- `/health/ready` asks the database, so an orchestrator stops sending traffic to a service whose database is gone. `/health/live` does not.

A `Connection` has five ways to run SQL:

| Method | Returns | For |
|---|---|---|
| `query(sql, params)` | `Vec<Row>` | any number of rows |
| `query_one(sql, params)` | `Row` | exactly one row (none is an error) |
| `query_opt(sql, params)` | `Option<Row>` | zero or one row |
| `execute(sql, params)` | `u64`, the rows changed | `INSERT`, `UPDATE`, `DELETE` without `RETURNING` |
| `batch(sql)` | nothing | several statements without parameters (no values allowed) |

## Where the SQL goes

The SQL of a feature lives in its `repository.rs`, one function per statement. A repository function says what the database answered and nothing more. Deciding what that answer means (a missing product is `404`, a taken SKU is `409`) is the service's job:

```rust title="src/modules/products/repository.rs"
/// A product, when it exists.
///
/// # Errors
/// The database error.
pub async fn find(db: &mut Connection, id: Uuid) -> Result<Option<Product>, DataError> {
    let row = db.query_opt(&format!("SELECT {COLUMNS} FROM products WHERE id = $1"), &[&id]).await?;
    row.as_ref().map(Product::from_row).transpose()
}
```

The row becomes the API type in `model.rs`. A column of the wrong type is an error that names the column, not a panic:

```rust title="src/modules/products/model.rs"
impl Product {
    /// The product in a row of [`COLUMNS`].
    ///
    /// # Errors
    /// When a column does not have the expected type.
    pub fn from_row(row: &Row) -> Result<Product, DataError> {
        Ok(Product {
            id: row.get("id")?,
            sku: row.get("sku")?,
            name: row.get("name")?,
            description: row.get("description")?,
            price: row.get("price")?,
            active: row.get("active")?,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
        })
    }
}
```

A value is never formatted into the SQL text. Only fixed text from your code is: the column list `COLUMNS`, or the sort column the list endpoint picks from a fixed table in `request.rs`. The `LIKE` filter on names escapes `%`, `_` and the backslash before it is bound, so a search for `50%` finds the text `50%`.

### Types

| PostgreSQL | Rust |
|---|---|
| `boolean` | `bool` |
| `smallint`, `integer`, `bigint` | `i16`, `i32`, `i64` |
| `double precision` | `f64` |
| `numeric` | `pso::Decimal` (exact; money is never a float) |
| `text`, `varchar` | `String` (`&str` as a parameter) |
| `uuid` | `pso::Uuid` |
| `timestamptz` | `pso::Timestamp` (UTC) |
| `jsonb` | `pso::json::Value` |
| `bytea` | `Vec<u8>` |
| a column that can be `NULL` | `Option<T>` of the above |

## Errors

`DataError` converts into a `Problem` with `?`, so a handler never answers with a driver message:

| Database outcome | Problem |
|---|---|
| unique or foreign-key violation, serialization failure, deadlock | `409` "the change conflicts with the current data; read it again and retry" |
| unreachable, no free session in time, TLS or login failure | `503` `PSO_STORAGE_UNAVAILABLE` |
| `query_one` found no row | `404` |
| anything else | `500`, with the cause in the log only |

When a conflict needs a better message, the service checks it first, as the template does for the SKU:

```rust title="src/modules/products/service.rs"
fn sku_taken(error: DataError, sku: &str) -> Problem {
    if error.is_unique_violation() && error.constraint() == Some("uk_products_sku") {
        Problem::conflict().detail(format!("a product with sku {sku} already exists"))
    } else {
        error.into()
    }
}
```

## Transactions

`transaction()` starts one on a connection. It is committed only by `commit()`. A transaction dropped without `commit()` (an early return through `?`, a panic) is rolled back before the session is used again:

```rust title="a service function that changes two tables together"
pub async fn place(db: &Pool, input: &OrderInput) -> Result<Order, Problem> {
    let mut db = db.get().await?;
    let mut tx = db.transaction().await?;
    let order = repository::insert_order(&mut tx, input).await?;
    repository::reserve_stock(&mut tx, &input.lines).await?;
    tx.commit().await?;
    Ok(order)
}
```

A `Transaction` dereferences to a `Connection`, so the same repository functions work inside and outside one.

## Optimistic concurrency

The products table has a `version` column. An update reads the version, then writes only `WHERE id = $7 AND version = $8`. When another request changed the product in between, no row is written and the service answers `409`, "the product was changed by another request; read it again and retry". Nothing is overwritten without the writer having seen it.

## Migrations

A migration is a SQL file in `migrations/`, named `V<version>__<name>.sql`. `pso make:migration add-stock --service catalog` writes the next one (`V2__add_stock.sql`) for you to fill:

```sql title="migrations/V1__create_products.sql"
-- The products of the default CRUD. Money is numeric (exact); times are UTC; version is the optimistic lock and never leaves the service.
CREATE TABLE products (
    id          uuid           PRIMARY KEY,
    sku         varchar(64)    NOT NULL,
    name        varchar(120)   NOT NULL,
    description text,
    price       numeric(12, 2) NOT NULL,
    active      boolean        NOT NULL DEFAULT true,
    created_at  timestamptz    NOT NULL,
    updated_at  timestamptz    NOT NULL,
    version     bigint         NOT NULL DEFAULT 0,
    CONSTRAINT uk_products_sku UNIQUE (sku),
    CONSTRAINT ck_products_sku_length CHECK (char_length(sku) >= 3),
    CONSTRAINT ck_products_price_range CHECK (price >= 0.00 AND price <= 9999999999.99)
);
```

### When migrations run

At every start, before the port opens. The service records what it applied in the `pso_schema_history` table and logs the versions it applied this time:

```text evidence="verified"
[catalog] {"ts":"2026-12-21T14:55:51.326Z","level":"info","logger":"pso.data","message":"migrations applied","service":"catalog","versions":[1]}
```

- **Each migration is all or nothing.** It runs in one transaction together with its history row. A statement PostgreSQL refuses inside a transaction, such as `CREATE INDEX CONCURRENTLY`, needs a tool of its own.
- **History is append-only.** If an applied file changed or disappeared, the start stops. Fix forward with a new migration. The checksum ignores line endings, so a Windows checkout does not count as a change.
- **No gaps.** A file older than the last applied version that was never applied stops the start.
- **Replicas can start together.** A PostgreSQL advisory lock lets one of them apply the migrations, and the others then find the work done.

## What goes wrong

- **The start stops at the migrations.** Read the line after "the migrations cannot run". `connection refused` means the host or the port is wrong. `database authentication` means the user or the password. `database error 3D000` means the database does not exist; create it.
- **`503 Storage unavailable` while serving.** The database went away, or every session was busy for 10 seconds. `/health/ready` reports it too.
- **`column price is not ...`** The SQL type and the Rust type disagree. Read the [Types](#types) table.

## Common mistakes

- **Formatting a value into the SQL** (`format!("... WHERE sku = '{sku}'")`). Bind it: `WHERE sku = $1` with `&[&sku]`. A value in the SQL text is an injection.
- **Editing an applied migration.** The next start refuses it. Add a new one instead.
- **Holding a connection across a slow call.** Take it from the pool for the database work only, so a busy service does not run out of sessions.
