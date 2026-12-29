---
title: NestJS persistence and migrations
description: How a NestJS service uses PostgreSQL with TypeORM - the settings, repositories and entities, exact decimals, unique values and optimistic concurrency - and how SQL migrations are applied at start.
order: 3
keywords: [nestjs, typeorm, postgresql, sql, migrations, repository, entity, optimistic lock, transaction, pool, experimental]
related: [backends/nestjs/overview, backends/nestjs/configuration, backends/nestjs/testing, operations/local/local-development]
prerequisites: [A NestJS service created with the CRUD template (the default), PostgreSQL the service can reach]
---
> [!STATUS]
> **Implemented and verified (experimental).** The generated repository, the migrations and two replicas starting together were tested on PostgreSQL 14.

A NestJS service uses PostgreSQL through TypeORM. PSO opens the pool, applies the migrations and reports the database in `/health/ready`; your code writes entities and repositories. TypeORM never changes the schema: its `synchronize` option and its own migrations are not used.

## Starting state

Put the settings of a PostgreSQL the service can reach in `services/catalog/.env`. The database must exist:

```bash title="services/catalog/.env"
PSO_DB_HOST=127.0.0.1
PSO_DB_PORT=5432
PSO_DB_NAME=catalog
PSO_DB_USER=catalog
PSO_DB_PASSWORD=change-me
```

With `pso.infra.json`, `pso dev --service catalog --with-dependencies` starts the workspace's PostgreSQL and passes these settings.

## Where the queries go

Only `repositories/` talks to the database. `pso validate` reports a controller or a service that imports `typeorm`, `@nestjs/typeorm` or `pg`, and a controller that imports a repository. A repository says what the database answered; the service decides what that means:

```typescript icon="nestjs" title="src/modules/products/repositories/products.repository.ts"
/** Every query on `products`. The answers say what happened; what it means for the caller is decided in the service. */
@Injectable()
export class ProductsRepository {
  constructor(@InjectRepository(ProductEntity) private readonly table: Repository<ProductEntity>) {}

  find(id: string): Promise<ProductEntity | null> {
    return this.table.findOneBy({ id });
  }
}
```

```typescript icon="nestjs" title="src/modules/products/services/products.service.ts"
  private async load(id: string): Promise<ProductEntity> {
    const product = await this.products.find(id);
    if (!product) throw notFound(id);
    return product;
  }
}

const notFound = (id: string): HttpError => new HttpError(404, "not_found", { detail: `product ${id} does not exist` });
```

Values always travel as parameters (`:sku`), never inside the SQL text. The name filter escapes `%`, `_` and the backslash, so a search for `50%` finds the text `50%`.

## Entities

An entity describes a row of a table that a migration created. Money is `numeric`, which PostgreSQL gives as text, so its exact value is kept:

```typescript icon="nestjs" title="src/modules/products/entities/product.entity.ts"
/** A row of `products`. The table is created by migrations/V1__create_products.sql: TypeORM never changes the schema. */
@Entity({ name: "products" })
export class ProductEntity {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  /** numeric(12,2): PostgreSQL gives it as text, so its exact value is kept */
  @Column({ type: "numeric", precision: 12, scale: 2 })
  price!: string;

  /** the optimistic lock; it never leaves the service */
  @Column({ type: "bigint" })
  version!: string;
}
```

Never return an entity from a controller. A mapper copies the fields of the response, so a new column does not reach clients by accident.

## Unique values and lost updates

Two requests at the same moment can both find a SKU free. The unique constraint decides, and the repository turns PostgreSQL's code `23505` into `"duplicate"`, which the service answers with `409`.

An update writes only over the version that was read. When another request changed the product in between, no row is written and the caller gets `409`, "the product was changed by another request; read it again and retry":

```typescript icon="nestjs" title="src/modules/products/repositories/products.repository.ts"
      const result = await this.table.createQueryBuilder().update().set({ ...changes, version: () => "version + 1" })
        .where("id = :id AND version = :version", { id, version }).execute();
      return result.affected ? "saved" : "stale";
```

## Transactions

A change of several tables belongs in one repository method, in a TypeORM transaction. It is committed when the function returns and rolled back when it throws:

```typescript icon="nestjs" title="a repository method that changes two tables together"
place(order: OrderEntity, lines: OrderLineEntity[]): Promise<void> {
  return this.table.manager.transaction(async (tx) => {
    await tx.insert(OrderEntity, order);
    await tx.insert(OrderLineEntity, lines);
  });
}
```

Do not call another service inside a transaction: the session stays busy while the call waits.

## Migrations

A migration is a SQL file in `migrations/`, named `V<version>__<name>.sql`. `pso make:migration add-stock --service catalog` writes the next one for you to fill:

```sql title="migrations/V1__create_products.sql"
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

They run at every start, before the port opens:

```text evidence="verified"
[catalog] {"ts":"2026-12-29T01:09:06.105Z","level":"info","msg":"database ready","component":"database","tls":false,"migrations":1,"applied":["V1__create_products.sql"]}
```

- **Each migration is all or nothing.** It runs in one transaction with its row in `pso_schema_history`. A statement PostgreSQL refuses inside a transaction, such as `CREATE INDEX CONCURRENTLY`, needs a tool of its own.
- **History is append-only.** A changed or missing applied file stops the start. The checksum ignores line ends, so a Windows checkout is not a change.
- **A late file stops the start.** A new file must have a version above the last applied one.
- **Replicas can start together.** A PostgreSQL lock lets one apply the migrations while the others wait.

## A service without a database

`pso create service relay --runtime nestjs --experimental --template empty --db none` creates a service that never connects. `make:entity`, `make:repository` and `make:migration` are refused in it.

## What goes wrong

The start stops when the database cannot be used, and the message names the variables to check, never the password:

```text evidence="verified"
{"ts":"2026-12-29T01:13:37.743Z","level":"fatal","msg":"the database ev_catalog at 127.0.0.1:1 cannot be used (ECONNREFUSED): check PSO_DB_HOST, PSO_DB_PORT, PSO_DB_NAME, PSO_DB_USER, PSO_DB_PASSWORD and PSO_DB_SSLMODE\nnothing was started","component":"startup"}
```

- **`EntityMetadataNotFoundError`** in the log of a request: the entity is not in the `TypeOrmModule.forFeature([...])` of its module. `pso make:entity` adds it.
- **`/health/ready` answers `503`** while the service runs: the database went away. `/health/live` stays `200`, so the process is not restarted for it.
- **Editing an applied migration.** The next start refuses it. Add a new one instead.
- **Reading `numeric` or `bigint` as a number.** They arrive as text on purpose; converting a price to a JavaScript number loses exactness.
