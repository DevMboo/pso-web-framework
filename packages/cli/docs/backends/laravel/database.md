---
title: Laravel database and migrations
description: The PostgreSQL connection a Laravel service gets from PSO_DB_*, its migrations, the development database and what the generated products CRUD does.
order: 3
keywords: [laravel, eloquent, postgresql, migrations, PSO_DB_HOST, database, crud, products, optimistic concurrency, sqlite]
related: [backends/laravel/overview, backends/laravel/configuration, backends/laravel/testing, backends/laravel/dispatch, microservices/runtimes]
---
A Laravel service created with the default CRUD template owns one PostgreSQL database. It reaches it through Laravel's own `pgsql` connection, writes with Eloquent and evolves the schema with Laravel migrations. PSO's part is small and deliberate: it decides **where the connection settings come from** (the `PSO_DB_*` variables the infrastructure provides), reads the password from a mounted secret, ships the `pso_outbox` table for the transactional outbox and reports the database in the readiness probe.

Each service owns its database. Another service never reads it: it calls the owner's API or listens to its events.

## The connection

`pso create service billing --runtime laravel` registers the service with `"db": "postgres"` and writes this connection file:

```php title="config/database.php"
<?php

// The database of this service comes from the PSO environment (PSO_DB_*; the password is a mounted secret read by PSO_SECRET_FILES).
// Each service owns its database: it is never shared with another service.
return [
    'default' => env('DB_CONNECTION', 'pgsql'),
    'connections' => [
        'pgsql' => [
            'driver' => 'pgsql',
            'host' => env('PSO_DB_HOST', '127.0.0.1'),
            'port' => env('PSO_DB_PORT', '5432'),
            'database' => env('PSO_DB_NAME', 'billing'),
            'username' => env('PSO_DB_USER', ''),
            'password' => \Pso\Settings\Secrets::value('PSO_DB_PASSWORD') ?? \Pso\Settings\Secrets::value('DB_PASSWORD', ''),
            'charset' => 'utf8',
            'prefix' => '',
            'search_path' => 'public',
            'sslmode' => env('PSO_DB_SSLMODE', 'prefer'),
            'timezone' => 'UTC',
        ],
        'sqlite' => [
            'driver' => 'sqlite',
            'database' => env('DB_DATABASE', ':memory:'),
            'foreign_key_constraints' => true,
        ],
    ],
    'migrations' => ['table' => 'migrations', 'update_date_on_publish' => true],
];
```

The `sqlite` connection exists for the tests only: `phpunit.xml` selects it with `DB_CONNECTION=sqlite` and an in-memory database ([testing](/backends/laravel/testing)). Every running environment uses `pgsql`. The generated containers receive `PSO_DB_HOST=billing-db`, `PSO_DB_NAME`, `PSO_DB_USER` and `PSO_SECRET_FILES=DB_PASSWORD`, so the password arrives as the file `/run/secrets/DB_PASSWORD`, never as a plain variable. `PSO_DB_SSLMODE` defaults to `prefer`. Use `require` or `verify-full` when the database is on another host.

## Migrations

```tree title="services/billing/database/migrations"
0001_01_01_000001_create_cache_table.php      # generated: cache (rate limits, metrics)
2026_01_01_000001_create_products_table.php   # generated: the reference CRUD table
```

The kit adds a third one from inside the package, `create_pso_outbox_table`, which Laravel picks up through the service provider. `php artisan migrate` therefore also creates the outbox table that [Dispatch](/backends/laravel/dispatch) uses. You do not copy it into the service.

**Who runs them.** The production image runs `php artisan migrate --force` before it starts the server. Laravel migrations are idempotent, and the image applies only what is missing. In development nothing runs them for you: run `php artisan migrate` in `services/billing` once the database is up, and again after you add a migration.

**Adding one.** Use Laravel's own generator, then write the schema:

```bash
cd services/billing
php artisan make:migration create_invoices_table
```

```php title="database/migrations/2026_12_20_093000_create_invoices_table.php"
<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// Append-only: never edit a migration that ran somewhere; add the next one.
return new class () extends Migration {
    public function up(): void
    {
        Schema::create('invoices', function (Blueprint $t): void {
            $t->uuid('id')->primary();
            $t->string('number', 32)->unique('uk_invoices_number');
            $t->decimal('total', 12, 2);
            $t->timestampTz('created_at');
            $t->timestampTz('updated_at');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('invoices');
    }
};
```

`pso make:entity invoice --service billing` writes the matching Eloquent model in `app/Models/Invoice.php` (UUID keys, `$fillable` to complete). In this version `pso make:migration` does not produce a Laravel migration: it writes a Flyway SQL file under `src/main/resources/db/migration/`, which Laravel never reads. Use `php artisan make:migration` for Laravel services.

## The development database

Unlike Spring Boot services, a Laravel service gets no embedded PostgreSQL under `pso dev`. The database comes from the workspace's infrastructure contract:

```bash
pso infra:init                                   # once: writes pso.infra.json
pso infra:apply                                  # writes .infra/env/local/billing.env
pso dev --service billing --with-dependencies    # billing-db container, then billing
```

`--with-dependencies` needs Docker. It starts the `billing-db` container of the environment, and the environment file gives the service `PSO_DB_HOST=127.0.0.1`, its port, name, user and a password reference that `pso dev` resolves when it starts the process. If you run PostgreSQL yourself instead, put the `PSO_DB_*` values in `services/billing/.env` ([development values](/backends/laravel/configuration#development-values)).

The readiness probe runs `select 1` on the default connection. `/health/ready` answers `503` with `"database": {"status": "DOWN"}` while the database is unreachable, and `pso dev` waits for it to become ready.

## What the CRUD template does

The template generates the same products API as every other runtime, written the Laravel way:

| File | Responsibility |
|---|---|
| `routes/api.php` | five routes; reading needs `products:read`, writing `products:write` |
| `app/Http/Requests/ProductRequest.php` | validation: SKU format, name length, price as a decimal with two places between 0 and 9999999999.99; trims text first |
| `app/Http/Controllers/ProductController.php` | thin HTTP layer: parses query parameters, sets `201` and `Location` |
| `app/Services/ProductService.php` | the rules: unique SKU, optimistic concurrency, paging and sorting |
| `app/Models/Product.php` | the Eloquent model: UUID keys, `price` cast to `decimal:2`, `version` hidden |
| `app/Http/Resources/ProductResource.php` | the JSON shape: camelCase, price as a string, UTC timestamps |

The design choices are worth keeping when you add your own resources:

- **Money is exact.** The column is `decimal(12,2)`, the model casts it to `decimal:2` (a string in PHP), and the API returns `"49.90"`. A float never touches it.
- **Conflicts are answers, not crashes.** A duplicate SKU raises `UniqueConstraintViolationException`, which the service turns into `ProblemException('conflict', ...)`, a `409` with code `PSO_HTTP_CONFLICT`.
- **Lost updates are refused.** `update()` writes `WHERE id = ? AND version = ?` and increments `version`. When no row changed, someone else updated it first, and the caller gets `409`, to read again and retry.
- **Paging is stable.** `page` and `size` (1 to 100) are validated, `sort` accepts `sku`, `name`, `price` or `createdAt` with `asc` or `desc`, and ties are broken by `id`, so a page never repeats or skips a row.
- **Some constraints are PostgreSQL-only.** The migration adds the `lower(name)` index and two `CHECK` constraints only when the driver is `pgsql`, because the tests run the same schema on SQLite.

```php title="app/Services/ProductService.php"
...
    public function update(Product $p, array $data): Product
    {
        try {
            $changed = Product::query()->whereKey($p->id)->where('version', $p->version)
                ->update($data + ['version' => $p->version + 1, 'updated_at' => now('UTC')]);
        } catch (UniqueConstraintViolationException) {
            throw new ProblemException('conflict', "a product with sku {$data['sku']} already exists");
        }
        if ($changed === 0) {
            throw new ProblemException('conflict', 'the product was changed by another request; read it again and retry');
        }
        return $p->refresh();
    }
}
```

## Without a database

`--db none` requires `--template empty`, because the reference CRUD stores its data in PostgreSQL. In this version the generated `config/database.php` still makes `pgsql` the default connection, and the readiness probe always checks the default connection. A service with no database therefore reports `DOWN` until you set `DB_CONNECTION` to a connection that answers, for example `sqlite` with a file database.

## Common mistakes

| Symptom | Cause and fix |
|---|---|
| `/health/ready` is `503` with `database` `DOWN` | PostgreSQL is not running or `PSO_DB_*` points elsewhere; start it with `--with-dependencies` |
| `relation "products" does not exist` (a `500` problem) | migrations were not run in development: `php artisan migrate` |
| a migration was edited and nothing changed | applied migrations never run again; add a new one |
| a `.sql` file appeared under `src/main/resources` | `pso make:migration` was used on a Laravel service; delete it and use `php artisan make:migration` |
| `PSO_DB_PASSWORD` in a compose file | secrets belong in mounted files (`PSO_SECRET_FILES`); see [secrets](/security/secrets) |
