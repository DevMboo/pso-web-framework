---
title: ASP.NET Core database
description: PostgreSQL with Entity Framework Core in a generated ASP.NET Core service - the connection settings, the development database, EF Core migrations and how the reference products CRUD is built.
order: 3
keywords: [entity framework core, ef core, npgsql, postgresql, migrations, dotnet ef, DbContext, PSO_DB_HOST, AddPsoDatabase, crud]
related: [backends/dotnet/overview, backends/dotnet/configuration, backends/dotnet/dispatch, microservices/runtimes]
prerequisites: [backends/dotnet/overview]
---
A generated ASP.NET Core service stores its data in PostgreSQL through Entity Framework Core and the Npgsql provider. The reference CRUD needs a database, so `pso create service billing --runtime dotnet` declares `"db": "postgres"` in `pso.workspace.json` (`--db postgres` is the default). That declaration is what tells the infrastructure engine to give the service its own PostgreSQL, user and password secret.

## What the database integration consists of

| Piece | Where | Responsibility |
|---|---|---|
| `Npgsql.EntityFrameworkCore.PostgreSQL` | `Billing.csproj` | the EF Core provider |
| `BillingDbContext` | `Data/BillingDbContext.cs` | the model: tables, columns, indexes, constraints, and the `pso_outbox` table |
| migrations | `Data/Migrations/` | the schema, versioned; `InitialCreate` creates `products` and `pso_outbox` (the `crud` template; see below for `--template empty`) |
| `pso.AddPsoDatabase<BillingDbContext>()` | `Program.cs` | the `database` readiness check, `IPsoOutbox` and (when enabled) the outbox relay |
| `Database.MigrateAsync()` | `Program.cs` | applies pending migrations when the service starts |

The connection string comes from the PSO settings, never from a file:

```csharp title="src/Billing/Program.cs (excerpt)"
builder.Services.AddDbContext<BillingDbContext>(o => o.UseNpgsql(pso.Settings.Database.ConnectionString));
pso.AddPsoDatabase<BillingDbContext>();
```

## Connection settings

| Variable | Default | Meaning |
|---|---|---|
| `PSO_DB_HOST` | `localhost` | server host |
| `PSO_DB_PORT` | `5432` | server port |
| `PSO_DB_NAME` | the service name with `_` for `-` | database name |
| `PSO_DB_USER` | empty | user |
| `PSO_DB_PASSWORD` | `DB_PASSWORD` | password; in containers it arrives as the file `/run/secrets/DB_PASSWORD` through `PSO_SECRET_FILES` |
| `PSO_DB_SSLMODE` | `prefer` | `disable`, `prefer`, `require`, `verify-ca` or `verify-full` |
| `PSO_DB_POOL_SIZE` | `10` | Npgsql's maximum pool size |

Every session runs with `Timezone=UTC`. `DatabaseSettings.ToString()` leaves the password out, so logging the settings object can't leak it.

## A database for development

Unlike Spring Boot services, a .NET service gets no embedded development PostgreSQL. It needs a real server, and it fails at start-up if none answers, because `Program.cs` applies migrations before it serves anything. Choose one of these:

```bash
pso infra:init && pso infra:apply              # once: environment, secrets, certificates
pso dev --docker --service billing             # the service and billing-db as containers
pso dev --service billing --with-dependencies  # billing-db in a container, service local
```

With `--with-dependencies`, PSO starts `billing-db` on `127.0.0.1:5432`, the first database's port. It then passes `PSO_DB_HOST`, `PSO_DB_PORT`, `PSO_DB_NAME`, `PSO_DB_USER` and the password (resolved from `.infra/secrets/local/db-billing`) to the process. Data is kept in a Docker volume between sessions. To use a PostgreSQL of your own instead, set the `PSO_DB_*` variables in `services/billing/.env.development` ([Configuration](/backends/dotnet/configuration#where-the-values-come-from)).

Once the service runs, `/health/ready` includes the database:

```json evidence="expected"
{
  "status": "UP",
  "checks": {
    "database": { "status": "UP", "detail": "Npgsql.EntityFrameworkCore.PostgreSQL" },
    "lifecycle": { "status": "UP", "detail": "serving" }
  }
}
```

When the database stops answering, the check turns `DOWN` and the probe answers `503`. The orchestrator and the container health check then stop treating the service as ready.

## The model

The generated context maps the product table explicitly: snake_case names, a unique SKU, indexes for the list queries, and an optimistic-concurrency token. The PostgreSQL-only check constraints are skipped on other providers, which is what lets the tests run the same model on SQLite.

```csharp title="src/Billing/Data/BillingDbContext.cs"
using Microsoft.EntityFrameworkCore;
using Pso.EntityFrameworkCore;
using Billing.Domain;

namespace Billing.Data;

public sealed class BillingDbContext(DbContextOptions<BillingDbContext> options) : DbContext(options)
{
    public DbSet<Product> Products => Set<Product>();

    protected override void OnModelCreating(ModelBuilder m)
    {
        m.Entity<Product>(e =>
        {
            e.ToTable("products");
            e.HasKey(x => x.Id);
            e.Property(x => x.Id).HasColumnName("id");
            e.Property(x => x.Sku).HasColumnName("sku").HasMaxLength(64).IsRequired();
            e.HasIndex(x => x.Sku).IsUnique().HasDatabaseName("uk_products_sku");
            ...
            e.Property(x => x.Version).HasColumnName("version").IsConcurrencyToken();
            if (Database.IsNpgsql()) // PostgreSQL DDL (the tests run the model on SQLite, which has no char_length)
            {
                ...
            }
        });
        m.AddPsoOutbox(); // pso_outbox: events stored in the same transaction as the data (pso dispatch:outbox)
    }
}
```

`m.AddPsoOutbox()` adds the shared `pso_outbox` table to *your* model, so your migrations create it next to your tables. The table is the same in every runtime ([Dispatch](/backends/dotnet/dispatch#transactional-outbox)).

## The reference CRUD, layer by layer

| Layer | File | What it decides |
|---|---|---|
| HTTP | `Controllers/ProductsController.cs` | routes, status codes, the scope of each action (`products:read`, `products:write`) |
| contract | `Contracts/ProductContracts.cs` | the request record and its validation; the response record (price as a string such as `"49.90"`, UTC timestamps); the page record |
| rules | `Services/ProductService.cs` | trimming, unique SKU, optimistic concurrency, paging and sorting limits |
| data | `Domain/Product.cs`, `Data/BillingDbContext.cs` | the entity and its mapping |

The endpoints, under the prefix:

| Request | Scope | Answer |
|---|---|---|
| `POST /billing/products` | `products:write` | `201` with `Location`; `409 PSO_HTTP_CONFLICT` for a duplicate SKU |
| `GET /billing/products?sku=&name=&active=&page=0&size=20&sort=createdAt,desc` | `products:read` | a page: `items`, `page`, `size`, `totalItems`, `totalPages` |
| `GET /billing/products/{id}` | `products:read` | the product, or `404 PSO_HTTP_NOT_FOUND` |
| `PUT /billing/products/{id}` | `products:write` | the updated product; `409` if another request changed it first |
| `DELETE /billing/products/{id}` | `products:write` | `204` |

`size` is limited to 1-100. `sort` takes `sku`, `name`, `price` or `createdAt`, with `,asc` or `,desc`. `name` matches a case-insensitive substring. Ties are broken by id, so a page never repeats or skips a row.

The service turns database outcomes into PSO problems with `PsoProblemException`. The caller gets a stable code, and EF Core's message never leaves the service:

```csharp title="src/Billing/Services/ProductService.cs (excerpt)"
private async Task SaveAsync(string sku, CancellationToken ct)
{
    try { await db.SaveChangesAsync(ct); }
    catch (DbUpdateConcurrencyException) { throw PsoProblemException.Conflict("the product was changed by another request; read it again and retry"); }
    ...
}
```

## Migrations

Schema changes are EF Core migrations. The `dotnet-ef` tool is pinned in `.config/dotnet-tools.json`, so every developer and CI job uses the same version. Create one with `pso make:migration`, from the workspace root:

```bash
pso make:migration add-invoices --service billing
```

It runs `dotnet ef migrations add AddInvoices --project src/Billing --output-dir Data/Migrations` with the installed .NET SDK, or in the pinned SDK image (`--toolchain native|docker` chooses). It restores the tools and packages first and passes `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` itself. `--dry-run` prints the command and writes nothing. With the .NET SDK installed, the same command run from `services/billing` does the same:

```bash
dotnet tool restore
dotnet ef migrations add AddInvoices --project src/Billing --output-dir Data/Migrations
```

Two files appear in `Data/Migrations/` (the migration and its designer file), and `BillingDbContextModelSnapshot.cs` is updated. Commit all three. EF Core compares the next migration with the snapshot, so the snapshot must match the migrations. The service applies pending migrations the next time it starts.

A service created with `--template empty` has no migration yet. Its `DbContext` already declares the `pso_outbox` table (`m.AddPsoOutbox()`), so the first `pso make:migration initial --service billing` creates it.

### Adding a table

`pso make:entity invoice --service billing` writes the entity class:

```csharp title="src/Billing/Domain/Invoice.cs"
namespace Billing.Domain;

/// <summary>Map it in the DbContext (OnModelCreating), then: pso make:migration add-invoice --service &lt;service&gt;.</summary>
public sealed class Invoice
{
    public Guid Id { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
}
```

Add your properties, then map the entity in the context. In this runtime, the migration step that the comment names is `dotnet ef migrations add`, shown above.

```csharp title="src/Billing/Domain/Invoice.cs (after your changes)"
namespace Billing.Domain;

public sealed class Invoice
{
    public Guid Id { get; set; }
    public string Number { get; set; } = "";
    public decimal Total { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
}
```

```csharp title="src/Billing/Data/BillingDbContext.cs (your additions)"
public DbSet<Invoice> Invoices => Set<Invoice>();

// inside OnModelCreating, before m.AddPsoOutbox():
m.Entity<Invoice>(e =>
{
    e.ToTable("invoices");
    e.HasKey(x => x.Id);
    e.Property(x => x.Id).HasColumnName("id");
    e.Property(x => x.Number).HasColumnName("number").HasMaxLength(32).IsRequired();
    e.HasIndex(x => x.Number).IsUnique().HasDatabaseName("uk_invoices_number");
    e.Property(x => x.Total).HasColumnName("total").HasPrecision(12, 2);
    e.Property(x => x.CreatedAt).HasColumnName("created_at");
    e.Property(x => x.UpdatedAt).HasColumnName("updated_at");
});
```

### Applying migrations yourself

By default, every instance applies pending migrations at start-up, which is convenient for development and a single instance. If you would rather migrate as a separate deployment step, set `PSO_DB_MIGRATE=false` on the service and apply the migrations with EF Core's own tools (`dotnet ef database update`, or a migration bundle). The generated tests set it to `false` and build the schema with `EnsureCreated()` on SQLite.

## Common mistakes

- Editing a migration that already ran somewhere. Add a new migration instead.
- Deleting `BillingDbContextModelSnapshot.cs`, so the next migration re-creates every table.
- Removing `m.AddPsoOutbox()` from the model. The next migration then drops `pso_outbox`, and `IPsoOutbox` stops working.
- Catching `DbUpdateException` and returning its message to the caller. Throw `PsoProblemException` with your own detail.
- Using `DateTime.Now`. The model stores UTC, and the generated code uses `DateTime.UtcNow`.

## Next steps

- [Security](/backends/dotnet/security): the scopes on these endpoints
- [Dispatch](/backends/dotnet/dispatch): publishing events in the same transaction
- [Testing](/backends/dotnet/testing): the CRUD tests on SQLite
