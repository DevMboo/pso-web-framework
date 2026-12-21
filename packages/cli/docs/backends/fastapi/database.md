---
title: FastAPI persistence and migrations
description: PostgreSQL through async SQLAlchemy 2 and asyncpg, the PSO_DB_* settings, Alembic migrations, the development database and what the generated Product CRUD does.
order: 3
keywords: [fastapi, postgresql, sqlalchemy, asyncpg, alembic, migrations, session, PSO_DB, crud, optimistic concurrency, outbox table]
related: [backends/fastapi/overview, backends/fastapi/configuration, backends/fastapi/dispatch, operations/local/local-development, dispatch/operate/outbox]
prerequisites: [A FastAPI service created with the CRUD template (the default)]
---
A FastAPI service stores its data in its own PostgreSQL database. The stack is the one a Python developer expects: SQLAlchemy 2 in asyncio mode, the `asyncpg` driver and Alembic migrations. PSO adds the engine's configuration from the environment, a request-scoped session dependency, a readiness check and the transactional outbox table. It adds no repository layer and no schema generation at start-up.

## Starting state

`pso create service billing --runtime fastapi` uses the CRUD template, which declares `"db": "postgres"` for the service in `pso.workspace.json`. The infrastructure engine reads that declaration and provisions a database named `billing` with a user `billing` and a generated password. `--db postgres` is the default; `--db none` is refused with the CRUD template, because the reference API persists its data.

## The engine and the session

The engine is created in the application's lifespan **only when `PSO_DB_USER` is set**, and disposed at shutdown. A service without database settings still starts, which keeps the probes and unrelated routes usable.

| Variable | Default | Notes |
|---|---|---|
| `PSO_DB_HOST` / `PSO_DB_PORT` | `localhost` / `5432` | |
| `PSO_DB_NAME` | the service name with `_` for `-` | |
| `PSO_DB_USER` | empty: no database | setting it turns the database on |
| `PSO_DB_PASSWORD` | empty | `DB_PASSWORD` is accepted too, which is what `PSO_SECRET_FILES=DB_PASSWORD` provides from `/run/secrets` |
| `PSO_DB_SSLMODE` | `prefer` | `require` encrypts without verifying; `verify-ca` and `verify-full` both verify the certificate and the host name against the system trust store |
| `PSO_DB_POOL_SIZE` | `10` | per process: multiply by `PSO_WORKERS` and replicas |

Every connection uses the `UTC` time zone and the service name as `application_name`, and `pool_pre_ping` replaces connections the server closed. The database is part of readiness: `/health/ready` answers `503` while `SELECT 1` fails.

A route receives an `AsyncSession` from the `session` dependency. Transactions are explicit: the generated service calls `commit()`; your code can also use `async with s.begin():`, which commits on exit and rolls back on an exception.

```python title="app/routers/products.py (excerpt)"
from pso_fastapi import require, session

def service(s: AsyncSession = Depends(session)) -> ProductService:
    return ProductService(s)
```

## What the CRUD template does

The products API is the same reference CRUD every PSO runtime generates, with the same paths, scopes, payloads and problems, so a client cannot tell which runtime answers:

| Request | Scope | Answer |
|---|---|---|
| `POST /products` | `products:write` | `201` with `Location`; `409` `PSO_HTTP_CONFLICT` for a duplicate SKU |
| `GET /products?sku=&name=&active=&page=0&size=20&sort=createdAt,desc` | `products:read` | a page: `items`, `page`, `size`, `totalItems`, `totalPages` |
| `GET /products/{id}` | `products:read` | the product, or `404` `PSO_HTTP_NOT_FOUND` |
| `PUT /products/{id}` | `products:write` | the updated product; `409` when another request changed it first |
| `DELETE /products/{id}` | `products:write` | `204` |

The layers have one job each. `app/routers/products.py` declares access and HTTP status codes. `app/schemas/product.py` validates the input: a trimmed, upper-case SKU, a money value with two decimals that is serialized as a string (`"49.90"`) so no client rounds it, unknown fields refused. `app/services/product_service.py` holds the rules: page size from 1 to 100, sorting by `sku`, `name`, `price` or `createdAt` with the id as tie-breaker so a page never repeats a row, and a case-insensitive name search. `app/models/product.py` maps the table, with a `version` column that SQLAlchemy uses for optimistic concurrency: a lost update becomes `409`, never a silent overwrite.

```python title="app/models/product.py (excerpt)"
    # optimistic concurrency: a concurrent change answers 409 instead of being lost
    version: Mapped[int] = mapped_column(default=0)

    __mapper_args__ = {"version_id_col": version}
```

## Migrations

Alembic owns the schema. `migrations/env.py` connects with the same `PSO_DB_*` settings as the application. The first revision, `0001_create_pso_outbox.py`, creates PSO's `pso_outbox` table (from `pso.outbox.TABLE_SQL`) in every template, so the [transactional outbox](/backends/fastapi/dispatch#the-transactional-outbox) works without a further step. The second, `0002_create_products.py`, creates the `products` table of the reference CRUD (not generated with `--template empty`). The CHECK constraints and the `lower(name)` index are PostgreSQL DDL, which is why they live in the migration and not in the model.

To add a table, write the model and a new revision. `pso make:migration` creates the revision with Alembic, with `uv` on your machine or in the pinned image:

```bash
pso make:migration create-invoices --service billing
```

It runs `uv run alembic revision -m "create invoices" --rev-id=<yyyymmddhhmmss>` in `services/billing` and reports the new file under `migrations/versions/`. The revision is empty (not `--autogenerate`): you write the schema. `--dry-run` prints the command and writes nothing. To choose the revision id yourself, run Alembic directly:

```bash
cd services/billing
uv run alembic revision -m "create invoices" --rev-id 0003
```

Fill in the generated file. A revision is append-only: once applied anywhere, it is never edited; the next change is the next revision.

```python title="migrations/versions/0003_create_invoices.py (completed by you)"
def upgrade() -> None:
    op.create_table(
        "invoices",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("number", sa.String(32), nullable=False),
        sa.Column("total", sa.Numeric(12, 2), nullable=False),
        sa.Column("paid_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("number", name="uk_invoices_number"),
        sa.CheckConstraint("total >= 0", name="ck_invoices_total"),
    )


def downgrade() -> None:
    op.drop_table("invoices")
```

```python title="app/models/invoice.py (your code)"
import uuid
from datetime import datetime
from decimal import Decimal

from sqlalchemy import DateTime, Numeric, String, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class Invoice(Base):
    """The table comes from migrations/versions/0003_create_invoices.py."""

    __tablename__ = "invoices"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    number: Mapped[str] = mapped_column(String(32), unique=True)
    total: Mapped[Decimal] = mapped_column(Numeric(12, 2))
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
```

Review the SQL before it reaches a database. Offline mode needs no server, only `PSO_DB_USER` so the settings describe a database:

```bash
PSO_DB_USER=billing uv run alembic upgrade 0002:0003 --sql
```

```text evidence="expected"
-- Running upgrade 0002 -> 0003

CREATE TABLE invoices (
    id UUID NOT NULL,
    number VARCHAR(32) NOT NULL,
    total NUMERIC(12, 2) NOT NULL,
    paid_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL,
    PRIMARY KEY (id),
    CONSTRAINT uk_invoices_number UNIQUE (number),
    CONSTRAINT ck_invoices_total CHECK (total >= 0)
)
...
```

If you use `alembic revision --autogenerate`, import the new model module in `migrations/env.py` next to `from app.models import product`; autogenerate only compares the models it has imported, and it needs a reachable database.

## When migrations run

| Where | Who applies them |
|---|---|
| the container image | the `Dockerfile` command: `alembic upgrade head`, then the server. A failed migration stops the container before it serves |
| `pso dev` (a local process) | nobody: PSO starts Uvicorn only. Run `uv run alembic upgrade head` in `services/billing` with the same `PSO_DB_*` values the process receives |

## The development database

At level 0 (no `pso.infra.json`) `pso dev` gives a FastAPI service **no database**: the embedded development PostgreSQL is a Spring Boot feature. Create the infrastructure contract once and start the service with its dependencies:

```bash
pso infra:init
pso dev --service billing --with-dependencies
```

The database runs in a container published on `127.0.0.1`, and `.infra/env/<env>/billing.env` gives the process `PSO_DB_HOST`, `PSO_DB_PORT`, `PSO_DB_NAME`, `PSO_DB_USER` and the password as a secret reference, resolved into the process only ([Local development](/operations/local/local-development)). `pso dev:env --service billing` shows which of them arrived.

## Tests

The generated tests do not use PostgreSQL. `tests/conftest.py` replaces the session factory with SQLite in memory (`aiosqlite`) and creates the tables with `Base.metadata.create_all`. That keeps `pso test` fast and Docker-free, at a cost: the migration's CHECK constraints and PostgreSQL-specific SQL are not exercised. Cover them with an integration test against a real database ([Testing](/backends/fastapi/testing)).

## What goes wrong

| Symptom | Cause and fix |
|---|---|
| `500` on every products request, the log names `pso_sessions` | no `PSO_DB_USER`, so no engine was created; start with `--with-dependencies` or set the variables |
| `/health/ready` is `503` with `"database"` `DOWN` | PostgreSQL is unreachable or the credentials are wrong |
| `relation "invoices" does not exist` | the revision was not applied: `uv run alembic upgrade head` |
| `409` on an update nobody else made | the client sent stale data after another request changed the row (optimistic concurrency) |
| a CHECK constraint passes in tests and fails in production | SQLite tests do not run the migration; add a PostgreSQL integration test |

## Common mistakes

- Calling `Base.metadata.create_all` in application code. The schema belongs to Alembic.
- Editing an applied revision instead of adding the next one.
- Holding a session across requests, or sharing one between concurrent tasks: an `AsyncSession` is not safe for concurrent use.
