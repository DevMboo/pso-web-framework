---
title: Django persistence and migrations
description: PostgreSQL from the PSO environment, Django migrations, the development database and the reference Product CRUD that a new Django service contains.
order: 3
keywords: [django, postgresql, psycopg, migrations, makemigrations, migrate, orm, crud, products, optimistic concurrency, pso_outbox]
related: [backends/django/overview, backends/django/configuration, backends/django/testing, microservices/runtimes]
---
A Django service persists with the Django ORM on PostgreSQL (driver `psycopg` 3). PSO contributes two things: the connection settings, read from the same `PSO_DB_*` variables as every other runtime, and the reference CRUD, which shows the conventions every PSO service follows (database-enforced uniqueness, optimistic concurrency, validated paging). Models, migrations and queries are plain Django.

## The database is declared

`pso create service billing --runtime django` creates the reference CRUD, which needs PostgreSQL, so the service is registered with `"db": "postgres"` in `pso.workspace.json`. That declaration is what makes the infrastructure engine provision a database for it: a `billing-db` container in Docker environments, a database named `billing` with its own user and a generated password secret.

| Create command | Result |
|---|---|
| `pso create service billing --runtime django` | the CRUD and a declared PostgreSQL database |
| `pso create service billing --runtime django --db none` | refused: the reference CRUD persists its data |
| `pso create service billing --runtime django --template empty --db postgres` | no CRUD, a declared database; the first model you add gets its migration from `pso make:migration` |

## The connection

```python title="config/settings.py"
DATABASES = {"default": pso_django.database.default(service="billing")}
```

`pso_django.database.default()` builds Django's `DATABASES` entry from the PSO environment:

| Django key | Value |
|---|---|
| `ENGINE` | `django.db.backends.postgresql` (never another engine) |
| `HOST`, `PORT`, `NAME`, `USER`, `PASSWORD` | `PSO_DB_HOST` (`localhost`), `PSO_DB_PORT` (`5432`), `PSO_DB_NAME` (the service name with `-` as `_`), `PSO_DB_USER`, `PSO_DB_PASSWORD` or `DB_PASSWORD` |
| `OPTIONS` | `sslmode` from `PSO_DB_SSLMODE` (`prefer`), and every session in UTC (`-c timezone=UTC`) |
| `CONN_MAX_AGE`, `CONN_HEALTH_CHECKS` | `60` seconds and `True`: a connection is reused, and checked before reuse |
| `TEST.NAME` | `test_<name>` |

The `service="billing"` argument only names the database when `PSO_SERVICE_NAME` is missing. In containers the password arrives as a secret file: the generated topology sets `PSO_SECRET_FILES=DB_PASSWORD`, and the SDK reads `/run/secrets/DB_PASSWORD` into `DB_PASSWORD`.

The database is part of readiness. `/health/ready` runs `SELECT 1` on the `default` connection and answers `503` with `"database": {"status": "DOWN"}` while it fails. `/health/live` does not touch the database, so a database outage does not make the platform restart the process.

## The development database

Django has no embedded development database in PSO (the embedded PostgreSQL that `pso dev` starts is for Spring Boot services). Use the database the infrastructure engine declares:

```bash
pso infra:apply
pso dev --service billing --with-dependencies
```

`--with-dependencies` starts `billing-db` in Docker on `127.0.0.1:5432` and passes `PSO_DB_HOST`, `PSO_DB_PORT`, `PSO_DB_NAME`, `PSO_DB_USER` and the resolved password to the service. Another PostgreSQL already listening on that port makes the command stop before anything starts. Any PostgreSQL you run yourself also works: set the `PSO_DB_*` variables in `services/billing/.env`.

### Apply migrations

`runserver` does not migrate. Apply the migrations once the database runs, with the same variables the service gets, from the service directory:

```bash
uv run python manage.py migrate
```

This creates the `products` table and `pso_outbox`, the table of the transactional outbox, which comes from the `pso_django` application's own migration ([dispatch](/backends/django/dispatch)). The container image runs `python manage.py migrate --noinput` before it starts gunicorn, so in Docker environments the schema is always current.

## Add a migration

Change a model, then let Django write the migration:

```bash
pso make:migration add-product-notes --service billing
```

It runs `uv run python manage.py makemigrations --name add_product_notes` in the service, with `uv` on your machine or in the pinned image, and passes `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` itself. It reports the files Django wrote, for example `products/migrations/0002_add_product_notes.py`, or prints `No changes detected` when no model changed. `--dry-run` prints the command and writes nothing. Run by hand, `makemigrations` imports the settings, so it needs `PSO_SERVICE_NAME` like every management command:

```bash
PSO_SERVICE_NAME=billing uv run python manage.py makemigrations products --name add_product_notes
```

Migrations are append-only: never edit one that has been applied anywhere; add the next one. Django compares the migration history with the database and only warns when it cannot reach it.

## The reference CRUD

The `products` application is the same Product API every PSO runtime generates. It answers under the service prefix:

| Method and path | Scope | Answer |
|---|---|---|
| `GET /billing/products?page=0&size=20&sort=createdAt,desc` | `products:read` | a page: `items`, `page`, `size`, `totalItems`, `totalPages` |
| `POST /billing/products` | `products:write` | `201` with `Location`, or `409` for a duplicate SKU |
| `GET /billing/products/{id}` | `products:read` | the product, or `404` |
| `PUT /billing/products/{id}` | `products:write` | the updated product; `409` when it changed meanwhile |
| `DELETE /billing/products/{id}` | `products:write` | `204` |

The list filters by `sku` (exact), `name` (contains, case-insensitive) and `active`, and sorts by `sku`, `name`, `price` or `createdAt`.

### The model

```python title="products/models.py"
class Product(models.Model):
    """A product of the catalog (the reference CRUD of every new PSO service). Money is an exact decimal, timestamps are UTC."""

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sku = models.CharField(max_length=64)
    ...
    price = models.DecimalField(max_digits=12, decimal_places=2)
    ...
    # optimistic concurrency: an update applies only to the version it read (see ProductService.update)
    version = models.BigIntegerField(default=0)

    class Meta:
        db_table = "products"
        constraints = [
            models.UniqueConstraint(fields=["sku"], name="uk_products_sku"),
            models.CheckConstraint(condition=models.Q(price__gte=0) & models.Q(price__lte=9999999999.99), name="ck_products_price_range"),
        ]
```

The rules that must hold for every writer live in the database: a unique SKU and a price range. The model says so to Django, and `products/migrations/0001_initial.py` creates them. Money is a `DecimalField`, never a float.

### The rules

`products/services.py` holds the business rules as plain functions; the views call them.

```python title="products/services.py"
def create(data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            return Product.objects.create(**data)
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None


def update(product: Product, data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            changed = Product.objects.filter(id=product.id, version=product.version).update(**data, updated_at=timezone.now(), version=F("version") + 1)
    ...
    if changed == 0:
        raise ProblemException("conflict", "the product was changed by another request; read it again and retry")
    return Product.objects.get(id=product.id)
```

Why it is written this way:

- **Uniqueness by the database, not a pre-check.** Checking "does this SKU exist?" before inserting races with a concurrent insert. The insert is attempted and the constraint violation becomes a `409` problem. The serializer turns off DRF's own unique validator for the same reason (`validators = []`).
- **Optimistic concurrency.** The update applies only where `version` is still the one that was read, and increments it. When another request won, no row matches, and the caller gets a `409` telling it to read again. No row stays locked while a user edits.
- **`ProblemException`.** Raising `ProblemException("conflict", ...)` anywhere in a request produces the PSO problem (`409` `PSO_HTTP_CONFLICT`); views do not build error responses.
- **Paging is validated.** `page_of()` refuses a negative page, a size outside 1 to 100 and an unknown sort field with a `400` problem, and breaks ties by `id` so that a page never repeats or skips a row.

### The API shape

`products/serializers.py` decides what leaves the service. The price is a JSON string (`"49.90"`, exact), timestamps are `createdAt` / `updatedAt`, `version` never appears, and an unknown field is refused with a `400` on that field instead of being ignored.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `/health/ready` answers `503` with `"database": {"status": "DOWN"}` | PostgreSQL is not reachable with the `PSO_DB_*` values; check host, port and password |
| `relation "products" does not exist` | the migrations were not applied: `uv run python manage.py migrate` |
| `pso dev --with-dependencies` reports a port in use | another PostgreSQL listens on 5432; stop it or use it through `PSO_DB_*` without `--with-dependencies` |
| a management command hangs | it is trying to reach a database that does not answer; check `PSO_DB_HOST` |
| tests pass and PostgreSQL rejects the same data | the tests use SQLite ([testing](/backends/django/testing)); a PostgreSQL-only behaviour needs a test against PostgreSQL |

## Common mistakes

- Editing `0001_initial.py` after it was applied: add a migration instead.
- Writing raw SQL with string formatting: use the ORM or query parameters.
- Catching `IntegrityError` around a whole view: catch it around the one statement whose constraint you expect, as `create()` does.
