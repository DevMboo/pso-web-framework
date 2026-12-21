---
title: Make an event follow a database commit
description: Add PSO Dispatch and the transactional outbox to the generated Product API of a service in your backend (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django), publish products.created in the same transaction as the product, prove it with the service's own tests, and learn how the relay, failures and replays behave.
order: 6
keywords: [tutorial, outbox, transactional outbox, pso_outbox, transaction, relay, replay, idempotency, spring boot, asp.net core, laravel, fastapi, django, dispatch:outbox]
related: [dispatch/operate/outbox, dispatch/operate/reliability, tutorials/event-driven, concepts/choices/outbox-or-direct-publish, concepts/structure/reference-crud]
---
> [!STATUS]
> **By design:** there is no TypeScript outbox ([why](/concepts/why/why-no-typescript-outbox)): an event that follows a database commit
> is published by the service that owns the database. Delivery stays at least once, as with any outbox.

A product is saved, and other services must learn about it through a `products.created` event. The obvious code saves, then
publishes. It has two gaps:

```flow title="Why save-then-publish is not enough"
[Crash] INSERT product -> COMMIT -> the process dies -> publish never runs # the product exists, the event is lost
[Rollback] publish products.created -> INSERT product fails -> ROLLBACK # the event announces a product that does not exist
[Outbox] INSERT product -> INSERT pso_outbox row -> COMMIT | both or neither -> the relay publishes the row later # what this tutorial builds
```

The outbox closes both gaps. The event is written as a row of the `pso_outbox` table **in the same transaction** as the product. A
relay reads committed rows and publishes them to the broker afterwards. The table, its columns and the relay's rules are the same in
every backend, so a Spring Boot relay and a Django relay behave the same way.

```architecture title="What you will build"
client (client) # POST /catalog/products
  catalog, your backend (service) # creates the product | the reference Product API, changed to publish through the outbox
    PostgreSQL (database) # one transaction | products and pso_outbox, committed together
    relay (service) # reads committed rows | inside the application, or in the worker for Laravel and Django
      Redis (broker) # publishes products.created | marks the row published after the acknowledgement
```

Pick your backend with the selector at the top of the page. Every step was run for each backend on a new workspace, and each
service's own tests pass with the change. The output marked *Verified* comes from those runs.

| Checkpoint | What you should know before moving on |
|---|---|
| After step 2 | the service has a broker provider, the `pso_outbox` table and a declared `products.created` |
| After step 3 | creating a product stores its event in the same transaction, and a rollback removes both |
| After step 4 | the service's tests prove the row is written, without a broker |
| After step 5 | you know when the relay publishes, retries, gives up, and how a failed row is replayed |

## 1. A service with the Product API

```bash tech="spring"
pso create workspace shop
cd shop
pso create service catalog
```

```bash tech="dotnet"
pso create workspace shop
cd shop
pso create service catalog --runtime dotnet
```

```bash tech="laravel"
pso create workspace shop
cd shop
pso create service catalog --runtime laravel
```

```bash tech="fastapi"
pso create workspace shop
cd shop
pso create service catalog --runtime fastapi
```

```bash tech="django"
pso create workspace shop
cd shop
pso create service catalog --runtime django
```

The service comes with the reference Product API: a controller, a service class with the business rules, the `products` table and
tests ([Build your first application](/tutorials/first-application) reads every layer). The outbox changes one method: the one that
creates a product. These are the files this tutorial touches:

```tree tech="spring" title="services/catalog (the files of the outbox)"
services/catalog/
  src/main/resources/db/migration/V2__pso_outbox.sql  # generated in step 2: the pso_outbox table
  src/main/resources/dispatch/catalog.events.json  # generated in step 2: declares products.created
  src/main/resources/application-test.yml  # changed in step 4: Dispatch enabled for the tests
  src/main/java/com/pso/catalog/application/
    event/ProductsCreatedEvent.java  # generated in step 2: the payload record
    service/ProductService.java  # changed in step 3: create() publishes through the outbox
  src/test/java/com/pso/catalog/application/rest/ProductControllerTests.java  # changed in step 4: two outbox tests
```

```tree tech="dotnet" title="services/catalog (the files of the outbox)"
services/catalog/
  src/Catalog/
    Data/CatalogDbContext.cs  # generated: m.AddPsoOutbox() maps pso_outbox
    Data/Migrations/20260101000000_InitialCreate.cs  # generated: creates products and pso_outbox
    dispatch/catalog.events.json  # generated in step 2: declares products.created
    Program.cs  # generated: pso.AddPsoDatabase<CatalogDbContext>() registers IPsoOutbox
    Services/ProductService.cs  # changed in step 3: CreateAsync adds the event
  tests/Catalog.Tests/ProductsApiTests.cs  # changed in step 4: Dispatch enabled, one outbox test
```

```tree tech="laravel" title="services/catalog (the files of the outbox)"
services/catalog/
  composer.json  # generated: requires pso/laravel, whose migration creates pso_outbox (php artisan migrate)
  dispatch/catalog.events.json  # generated in step 2: declares products.created
  app/Services/ProductService.php  # changed in step 3: create() publishes through the outbox
  phpunit.xml  # changed in step 4: Dispatch enabled for the tests
  tests/Feature/ProductApiTest.php  # changed in step 4: one outbox test
```

```tree tech="fastapi" title="services/catalog (the files of the outbox)"
services/catalog/
  migrations/versions/0001_create_pso_outbox.py  # generated: the first Alembic revision creates pso_outbox
  dispatch/catalog.events.json  # generated in step 2: declares products.created
  app/services/product_service.py  # changed in step 3: create() publishes through the outbox
  app/routers/products.py  # changed in step 3: gives the service its Outbox
  tests/conftest.py  # changed in step 4: Dispatch enabled, pso_outbox created
  tests/test_products.py  # changed in step 4: one outbox test
```

```tree tech="django" title="services/catalog (the files of the outbox)"
services/catalog/
  config/settings.py  # generated: "pso_django" in INSTALLED_APPS, whose migration creates pso_outbox
  dispatch/catalog.events.json  # generated in step 2: declares products.created
  products/services.py  # changed in step 3: create() publishes through the outbox
  config/test_settings.py  # changed in step 4: Dispatch enabled for the tests
  products/tests/test_events.py  # added in step 4: two outbox tests
```

## 2. Dispatch, the outbox table and the event

```bash
pso dispatch:install redis --service catalog
pso dispatch:outbox --service catalog
pso make:dispatch-event products.created --service catalog --fields "productId:string,sku:string" --key productId
```

The first command installs the broker provider and leaves Dispatch disabled. The second one prepares the outbox. The third declares
the event. The output, from the run made for this page:

```text tech="spring" evidence="verified"
$ pso dispatch:install redis --service catalog
pom.xml: + pso-dispatch-redis-starter
application.yml: pso.dispatch.provider = redis (enabled stays false)
application.yml: + pso.dispatch.redis (values come from environment variables)
pom.xml: + pso-dispatch-test (test scope: the in-process adapter for this service's tests)
application-test.yml: pso.dispatch.provider = memory (the tests of this service run without a broker)
src/main/resources/dispatch/catalog.events.json: the (empty) event declarations
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
Next: declare your events, then set pso.dispatch.enabled=true (and the broker URL) to activate. See /docs/dispatch/overview.

$ pso dispatch:outbox --service catalog
src/main/resources/db/migration/V2__pso_outbox.sql: the pso_outbox table
application.yml: pso.dispatch.outbox.enabled = true
Use com.pso.spring.autoconfigure.dispatch.Outbox#publish inside your @Transactional method; the relay publishes after commit. Delivery stays at-least-once: consumers deduplicate on the event id.

$ pso make:dispatch-event products.created --service catalog --fields productId:string,sku:string --key productId
updated    src/main/resources/dispatch/catalog.events.json
created    src/main/java/com/pso/catalog/application/event/ProductsCreatedEvent.java
```

```text tech="dotnet" evidence="verified"
$ pso dispatch:install redis --service catalog
src/Catalog/Catalog.csproj: + Pso.Dispatch.Redis (version from Directory.Packages.props)
src/Catalog/Program.cs: pso.AddRedisDispatch()
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
packages.lock.json: re-locked (toolchain image mcr.microsoft.com/dotnet/sdk:10.0.404-noble)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso dispatch:outbox --service catalog
error: catalog (dotnet) has its transactional outbox in the PSO SDK already
hint: The generated service already has it: modelBuilder.AddPsoOutbox() in the DbContext and its migration, and pso.AddPsoDatabase<YourDbContext>() registers IPsoOutbox (plus the relay when PSO_DISPATCH_OUTBOX_ENABLED=true). Add IPsoOutbox.Add(...) before SaveChangesAsync; for a DbContext of your own, add modelBuilder.AddPsoOutbox() and an EF Core migration

$ pso make:dispatch-event products.created --service catalog --fields productId:string,sku:string --key productId
overwritten src/Catalog/dispatch/catalog.events.json
```

```text tech="laravel" evidence="verified"
$ pso dispatch:install redis --service catalog
composer.json: + predis/predis 3.8.0
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
warning: the lock file could not be updated now (locking the dependencies of Laravel 13 (PHP 8.4): `composer update --no-install --no-interaction --no-progress --no-scripts` failed (in pso-toolchain-php:c47ad8ca9f28e5bc)); `pso build --service catalog` updates it
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso dispatch:outbox --service catalog
error: catalog (laravel) has its transactional outbox in the PSO SDK already
hint: The pso_outbox migration ships with pso/laravel (php artisan migrate creates it). Publish with Pso\Laravel\Outbox::publish() inside DB::transaction(); php artisan pso:work relays it

$ pso make:dispatch-event products.created --service catalog --fields productId:string,sku:string --key productId
overwritten dispatch/catalog.events.json
```

```text tech="fastapi" evidence="verified"
$ pso dispatch:install redis --service catalog
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso dispatch:outbox --service catalog
error: catalog (fastapi) has its transactional outbox in the PSO SDK already
hint: Use pso_fastapi.database.Outbox with your SQLAlchemy session (it writes to pso_outbox in the same transaction) and add the table to an Alembic revision (pso.outbox.OUTBOX_TABLE_SQL)

$ pso make:dispatch-event products.created --service catalog --fields productId:string,sku:string --key productId
overwritten dispatch/catalog.events.json
```

```text tech="django" evidence="verified"
$ pso dispatch:install redis --service catalog
pyproject.toml: pso-sdk[redis] (the redis client, locked in uv.lock)
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
uv.lock: re-locked (installed tools)
Next: declare your events in dispatch/*.events.json, then set "enabled": true in dispatch/pso.dispatch.json (or PSO_DISPATCH_ENABLED=true in an environment) with the broker address (PSO_DISPATCH_REDIS_URL). See /docs/dispatch/overview.

$ pso dispatch:outbox --service catalog
error: catalog (django) has its transactional outbox in the PSO SDK already
hint: Add "pso_django" to INSTALLED_APPS (its migration creates pso_outbox) and publish with pso_django.dispatch.outbox() inside transaction.atomic(); python manage.py pso_worker relays it

$ pso make:dispatch-event products.created --service catalog --fields productId:string,sku:string --key productId
overwritten dispatch/catalog.events.json
```

In Spring Boot, `pso dispatch:outbox` does the work: it adds the next Flyway migration and enables the relay. In the other backends
the outbox is part of the PSO SDK and the generated service already has the table, so the command changes nothing. It explains
where the outbox is and ends with exit code `1`, which a script would treat as a failure. Two hints are out of date:

- The FastAPI service already has the table in `migrations/versions/0001_create_pso_outbox.py`, which imports `pso.outbox.TABLE_SQL`
  (not `OUTBOX_TABLE_SQL`). The `Outbox` class is also exported as `pso_fastapi.Outbox`.
- In Django, `outbox` is an object, not a function: you call `outbox.publish(...)`, as in step 3.

Where the table comes from, in each backend:

| Backend | The `pso_outbox` table comes from | Created by |
|---|---|---|
| Spring Boot | `V2__pso_outbox.sql`, written by `pso dispatch:outbox` | Flyway, when the service starts |
| ASP.NET Core | `m.AddPsoOutbox()` in `CatalogDbContext` and the `InitialCreate` migration | the EF Core migrations, when the service starts |
| Laravel | the migration of the `pso/laravel` package | `php artisan migrate` |
| FastAPI | `migrations/versions/0001_create_pso_outbox.py` | Alembic |
| Django | the migration of the `pso_django` application | `python manage.py migrate` |

The table is the same everywhere. This is the Spring Boot migration; the Python SDK's `TABLE_SQL` is the same statement:

```sql title="the pso_outbox table (V2__pso_outbox.sql in Spring Boot)"
CREATE TABLE IF NOT EXISTS pso_outbox (
    id              VARCHAR(128) PRIMARY KEY,
    channel         VARCHAR(100)  NOT NULL,
    event_key       VARCHAR(256),
    envelope        TEXT          NOT NULL,
    created_at      TIMESTAMP     NOT NULL,
    attempts        INTEGER       NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP     NOT NULL,
    last_error      VARCHAR(200),
    published_at    TIMESTAMP,
    failed_at       TIMESTAMP
);
CREATE INDEX IF NOT EXISTS pso_outbox_pending ON pso_outbox (next_attempt_at) WHERE published_at IS NULL AND failed_at IS NULL;
```

| Column | Holds |
|---|---|
| `id` | the event id, the same as the envelope's `id`; consumers deduplicate on it |
| `channel` | where the relay publishes it (`products.events`) |
| `event_key` | the value of the declared key, here the product id |
| `envelope` | the complete, already validated envelope, as JSON |
| `attempts`, `next_attempt_at` | the relay's failed attempts and when it tries again |
| `last_error` | the error class of the last failure, never a message that could contain credentials |
| `published_at` | set once the broker acknowledged the event |
| `failed_at` | set when the relay gave up; the row then waits for a replay |

The partial index covers only the rows the relay still has to send, so it stays small however many published rows the table
keeps. The event declaration is the same file in every backend (`src/main/resources/dispatch/` in Spring Boot,
`src/Catalog/dispatch/` in ASP.NET Core, `dispatch/` in the others):

```json title="services/catalog/.../dispatch/catalog.events.json"
{
  "events": [
    {
      "name": "products.created",
      "version": 1,
      "channel": "products.events",
      "key": "productId",
      "compatibility": "full",
      "schema": {
        "type": "object",
        "required": [
          "productId",
          "sku"
        ],
        "properties": {
          "productId": {
            "type": "string"
          },
          "sku": {
            "type": "string"
          }
        }
      }
    }
  ]
}
```

Without `--channel`, the channel is derived from the event name: `products.events`. Without `--consume-only`, the service may
publish the event.

## 3. Write atomically

Change the method that creates a product, so it stores the event in the transaction that creates the product:

```java tech="spring" title="services/catalog/src/main/java/com/pso/catalog/application/service/ProductService.java (excerpt)"
import com.pso.catalog.application.event.ProductsCreatedEvent;
import com.pso.spring.autoconfigure.dispatch.Outbox;
...
    private final ProductRepository repository;
    private final ProductMapper mapper;
    private final Outbox outbox;

    @Transactional
    public ProductResponse create(CreateProductRequest request) {
        if (repository.existsBySku(request.sku().strip())) {
            throw duplicateSku();
        }
        ProductEntity entity = mapper.toEntity(request);
        ProductResponse created = mapper.toResponse(saveAndFlush(entity));
        // an INSERT into pso_outbox, in this transaction: it commits or rolls back with the product
        outbox.publish("products.created", new ProductsCreatedEvent(created.id().toString(), created.sku()));
        return created;
    }
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Services/ProductService.cs (excerpt)"
using Pso.EntityFrameworkCore;
...
public sealed class ProductService(CatalogDbContext db, IPsoOutbox outbox)
{
    public async Task<ProductResponse> CreateAsync(ProductRequest r, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var p = new Product { Id = Guid.NewGuid(), Sku = r.Sku.Trim(), Name = r.Name.Trim(), Description = r.Description?.Trim(), Price = r.Price!.Value, Active = r.Active ?? true, CreatedAt = now, UpdatedAt = now };
        db.Products.Add(p);
        // a pso_outbox row in the same unit of work: the SaveChangesAsync below writes the product and its event together
        outbox.Add("products.created", new { productId = p.Id.ToString(), sku = p.Sku });
        await SaveAsync(p.Sku, ct);
        return ProductResponse.Of(p);
    }
```

```php tech="laravel" title="services/catalog/app/Services/ProductService.php (excerpt)"
use Illuminate\Support\Facades\DB;
use Pso\Laravel\Outbox;
...
class ProductService
{
    public function __construct(private readonly Outbox $outbox)
    {
    }

    public function create(array $data): Product
    {
        try {
            return DB::transaction(function () use ($data) {
                $product = Product::query()->create($data)->refresh();
                // a pso_outbox row in this transaction: it commits or rolls back with the product
                $this->outbox->publish('products.created', ['productId' => (string) $product->id, 'sku' => $product->sku]);
                return $product;
            });
        } catch (UniqueConstraintViolationException) {
            throw new ProblemException('conflict', "a product with sku {$data['sku']} already exists");
        }
    }
```

```python tech="fastapi" title="services/catalog/app/services/product_service.py and app/routers/products.py (excerpts)"
# app/services/product_service.py
from pso_fastapi import Outbox, ProblemException
...
class ProductService:
    def __init__(self, session: AsyncSession, outbox: Outbox) -> None:
        self.s = session
        self.outbox = outbox

    async def create(self, r: ProductRequest) -> ProductResponse:
        now = datetime.now(timezone.utc)
        p = Product(id=uuid.uuid4(), sku=r.sku, name=r.name, description=r.description, price=r.price, active=True if r.active is None else r.active, created_at=now, updated_at=now)
        self.s.add(p)
        # a pso_outbox row in the same session: the commit below writes the product and its event together
        await self.outbox.publish("products.created", {"productId": str(p.id), "sku": p.sku})
        await self._commit(r.sku)
        return ProductResponse.model_validate(p)

# app/routers/products.py
from pso_fastapi import Outbox, require, session
...
def service(request: Request, s: AsyncSession = Depends(session)) -> ProductService:
    # the outbox writes with the request's session; request.app.state.pso is the service PSO started (its Dispatch included)
    return ProductService(s, Outbox(s, request.app.state.pso.dispatch))
```

```python tech="django" title="services/catalog/products/services.py (excerpt)"
from pso_django.dispatch import outbox
...
def create(data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            product = Product.objects.create(**data)
            # a pso_outbox row in this transaction: it commits or rolls back with the product
            outbox.publish("products.created", {"productId": str(product.id), "sku": product.sku}, key=str(product.id))
            return product
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None
```

What makes the two writes one transaction is different in each backend, and worth knowing:

| Backend | The transaction | What the outbox call does |
|---|---|---|
| Spring Boot | `@Transactional` on `create` | `outbox.publish` runs an `INSERT` with the same connection |
| ASP.NET Core | the one `SaveChangesAsync` inside `SaveAsync` | `outbox.Add` adds an entity to the `DbContext`; nothing is written before `SaveChangesAsync` |
| Laravel | `DB::transaction(...)` | `publish` inserts with the same connection; outside a transaction it throws `PSO_DISPATCH_OUTBOX_TRANSACTION` |
| FastAPI | the request's `AsyncSession`, committed by `_commit` | `publish` adds an object to the session; the commit writes both |
| Django | `transaction.atomic()` | `publish` inserts in the atomic block; outside one it throws `PSO_DISPATCH_OUTBOX_TRANSACTION` |

In every backend, the outbox call applies the same checks as a direct publish (declared, publishable, schema, size) and returns
the event id. An invalid event therefore fails inside your transaction, and the product is not created either. Nothing is sent
yet: the relay sends committed rows. The FastAPI router builds the `Outbox` from `request.app.state.pso` rather than importing `pso`
from `app.main`, because `app.main` imports this router before it creates `pso`.

## 4. Prove it with the service's tests

The outbox needs Dispatch to be **enabled**, even though it sends nothing itself: it validates and signs the envelope. With
Dispatch disabled (the generated default), the outbox call throws `PSO_DISPATCH_DISABLED`, and creating a product fails. The tests
enable Dispatch with the in-process `memory` provider, so they need no broker:

```yaml tech="spring" title="services/catalog/src/main/resources/application-test.yml"
pso:
  dispatch:
    enabled: true      # the outbox stores events only while Dispatch is enabled
    provider: memory   # tests publish and consume in process (com.pso:pso-dispatch-test): no broker is needed
```

```csharp tech="dotnet" title="services/catalog/tests/Catalog.Tests/ProductsApiTests.cs (the environment of the test host)"
foreach (var (k, v) in new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "catalog", ["PSO_SERVICE_PREFIX"] = "/catalog", ["PSO_JWT_ISSUER"] = Issuer,
    ["PSO_JWT_AUDIENCE"] = Audience, ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks", ["PSO_JWT_ALGORITHMS"] = "ES256", ["PSO_LOG_FORMAT"] = "text", ["PSO_RATE_LIMIT_BURST"] = "1000",
    ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory" }) // the outbox needs Dispatch; memory: no broker
    Environment.SetEnvironmentVariable(k, v);
```

```xml tech="laravel" title="services/catalog/phpunit.xml (added lines)"
    <env name="PSO_DISPATCH_ENABLED" value="true"/>
    <env name="PSO_DISPATCH_PROVIDER" value="memory"/>
```

```python tech="fastapi" title="services/catalog/tests/conftest.py (changed lines)"
os.environ.update({"PSO_SERVICE_NAME": "catalog", "PSO_SERVICE_PREFIX": "/catalog", "PSO_JWT_ISSUER": ISSUER, "PSO_JWT_AUDIENCE": AUDIENCE,
                   "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_LOG_FORMAT": "text", "PSO_RATE_LIMIT_BURST": "1000",
                   "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "memory"})  # the outbox needs Dispatch; memory: no broker
...
from pso_fastapi import PsoBase  # noqa: E402
...
async def _create_schema(engine) -> None:  # type: ignore[no-untyped-def]
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
        await conn.run_sync(PsoBase.metadata.create_all)  # pso_outbox (an Alembic revision in production)
```

```python tech="django" title="services/catalog/config/test_settings.py (added lines, before the settings import)"
os.environ.setdefault("PSO_DISPATCH_ENABLED", "true")  # outbox.publish() needs Dispatch
os.environ.setdefault("PSO_DISPATCH_PROVIDER", "memory")  # in process, refused in production
```

The ASP.NET Core variables are process-wide, so they go into the factory that every API test uses. Set in only one test class,
they would make the other classes depend on the order in which the tests run.

Then assert the row the code wrote. The tests read `pso_outbox` directly, because the event is a row until a relay sends it:

```java tech="spring" title="services/catalog/src/test/java/com/pso/catalog/application/rest/ProductControllerTests.java (added)"
    @BeforeEach
    void empty() {
        jdbc.update("DELETE FROM pso_outbox");
        jdbc.update("DELETE FROM products");
    }
...
    @Test
    void creatingAProductStoresItsEventInTheOutbox() throws Exception {
        MvcResult created = send(sample(0), "products:write");
        assertThat(created.getResponse().getStatus()).isEqualTo(201);
        String id = JSON.readTree(created.getResponse().getContentAsString()).get("id").asText();

        JsonNode envelope = JSON.readTree(jdbc.queryForObject("SELECT envelope FROM pso_outbox WHERE event_key = ?", String.class, id));
        assertThat(envelope.get("type").asText()).isEqualTo("products.created");
        assertThat(envelope.get("payload").get("sku").asText()).isEqualTo("KB-100");
    }

    @Test
    void aConflictStoresNoSecondEvent() throws Exception {
        send(sample(0), "products:write");
        assertThat(send(sample(0), "products:write").getResponse().getStatus()).isEqualTo(409);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM pso_outbox", Integer.class)).isEqualTo(1);
    }
```

```csharp tech="dotnet" title="services/catalog/tests/Catalog.Tests/ProductsApiTests.cs (added)"
    [Fact]
    public async Task CreatingAProductStoresItsEventInTheOutbox()
    {
        var created = await _http.SendAsync(Req(HttpMethod.Post, "/products", new { sku = "OB-100", name = "Outbox", price = "10.00" }, "products:write"));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var id = (string)JsonNode.Parse(await created.Content.ReadAsStringAsync())!["id"]!;

        using var scope = _app.Services.CreateScope();
        var row = await scope.ServiceProvider.GetRequiredService<CatalogDbContext>().Set<OutboxMessage>().SingleAsync(m => m.EventKey == id);
        var envelope = JsonNode.Parse(row.Envelope)!;
        Assert.Equal("products.events", row.Channel);
        Assert.Equal("products.created", (string)envelope["type"]!);
        Assert.Equal("OB-100", (string)envelope["payload"]!["sku"]!);
        Assert.Null(row.PublishedAt); // the relay is not running in the tests (PSO_DISPATCH_OUTBOX_ENABLED is not set)
    }
```

```php tech="laravel" title="services/catalog/tests/Feature/ProductApiTest.php (added)"
    public function testCreatingAProductStoresItsEventInTheOutbox(): void
    {
        $r = $this->postJson('/catalog/products', ['sku' => 'OB-100', 'name' => 'Outbox', 'price' => '10.00'], $this->auth('products:write'));
        $r->assertCreated();

        $this->assertDatabaseCount('pso_outbox', 1);
        $row = \Illuminate\Support\Facades\DB::table('pso_outbox')->where('event_key', $r->json('id'))->first();
        $envelope = json_decode($row->envelope, true);
        $this->assertSame(['products.events', 'products.created', 'OB-100'], [$row->channel, $envelope['type'], $envelope['payload']['sku']]);
    }
```

```python tech="fastapi" title="services/catalog/tests/test_products.py (added)"
def test_creating_a_product_stores_its_event_in_the_outbox(client) -> None:  # type: ignore[no-untyped-def]
    r = client.post(BASE, json={"sku": "OB-100", "name": "Outbox", "price": "10.00"}, headers=auth("products:write"))
    assert r.status_code == 201, r.text
    rows = client.portal.call(_outbox_rows)
    assert len(rows) == 1
    channel, key, envelope = rows[0]
    assert channel == "products.events" and key == r.json()["id"]
    assert json.loads(envelope)["type"] == "products.created" and json.loads(envelope)["payload"]["sku"] == "OB-100"


async def _outbox_rows() -> list:  # type: ignore[type-arg]
    async with app.state.pso_sessions() as s:
        return list((await s.execute(text("SELECT channel, event_key, envelope FROM pso_outbox"))).all())
```

```python tech="django" title="services/catalog/products/tests/test_events.py"
"""products.created leaves through the transactional outbox, with the product."""

import json
from decimal import Decimal

import pytest
from django.db import transaction

from products import services
from pso_django.models import OutboxEvent


@pytest.mark.django_db
def test_creating_a_product_stores_its_event_in_the_outbox() -> None:
    product = services.create({"sku": "OB-100", "name": "Outbox", "price": Decimal("10.00")})

    row = OutboxEvent.objects.get()
    envelope = json.loads(row.envelope)
    assert row.channel == "products.events" and row.event_key == str(product.id)
    assert envelope["type"] == "products.created"
    assert envelope["payload"] == {"productId": str(product.id), "sku": "OB-100"}


@pytest.mark.django_db
def test_a_rolled_back_creation_leaves_no_event() -> None:
    with pytest.raises(RuntimeError), transaction.atomic():
        services.create({"sku": "OB-200", "name": "Rolled back", "price": Decimal("10.00")})
        raise RuntimeError("the surrounding operation failed")

    assert OutboxEvent.objects.count() == 0
```

The FastAPI test also imports `json`, `from sqlalchemy import text` and `from app.main import app` at the top of the file. Run the
tests:

```bash
pso test --service catalog
```

```text tech="spring" evidence="verified"
PASS  com.pso.catalog.ApplicationTests                           6/6
PASS  com.pso.catalog.DatabaseMigrationTests                     2/2
PASS  com.pso.catalog.application.mapper.ProductMapperTests      1/1
PASS  com.pso.catalog.application.rest.ProductControllerTests   10/10

Results:
  Total:        19
  Passed:       19
  Failed:        0
Status:   PASSED
```

```text tech="dotnet" evidence="verified"
PASS  Catalog.Tests.ProductContractTests    2/2
PASS  Catalog.Tests.HealthTests             2/2
PASS  Catalog.Tests.ProductsApiTests        3/3

Results:
  Total:         7
  Passed:        7
  Failed:        0
Status:   PASSED
```

```text tech="laravel" evidence="verified"
PASS  Tests.Unit.ProductRulesTest     6/6
PASS  Tests.Feature.HealthTest        2/2
PASS  Tests.Feature.ProductApiTest    3/3

Results:
  Total:        11
  Passed:       11
  Failed:        0
Status:   PASSED
```

```text tech="fastapi" evidence="verified"
PASS  tests.test_health            2/2
PASS  tests.test_product_schema    6/6
PASS  tests.test_products          3/3

Results:
  Total:        11
  Passed:       11
  Failed:        0
Status:   PASSED
```

```text tech="django" evidence="verified"
PASS  products.tests.test_api       2/2
PASS  products.tests.test_events    2/2
PASS  tests.test_health             2/2
PASS  products.tests.test_rules    10/10

Results:
  Total:        16
  Passed:       16
  Failed:        0
Status:   PASSED
```

The Spring Boot tests run against an embedded PostgreSQL with the real Flyway migrations, `V2__pso_outbox.sql` included. The other
backends test on SQLite in memory. Before the Laravel run, `composer.lock` had to be repaired: see [What can go
wrong](#what-can-go-wrong). Without that repair, `pso test` stops with `PSO_TEST_DEPENDENCY_MISSING` before any test runs.

## 5. How the relay behaves

The relay is the part that sends committed rows. Where it runs, and what turns it on:

| Backend | Where the relay runs | Turned on by |
|---|---|---|
| Spring Boot | inside the application | `pso.dispatch.outbox.enabled: true`, written by `pso dispatch:outbox` |
| ASP.NET Core | inside the application, as a hosted service | `PSO_DISPATCH_OUTBOX_ENABLED=true` |
| Laravel | in the worker, `php artisan pso:work` | `PSO_DISPATCH_OUTBOX_ENABLED=true` |
| FastAPI | inside the application, in its lifespan | `PSO_DISPATCH_OUTBOX_ENABLED=true`, with the database configured |
| Django | in the worker, `python manage.py pso_worker` | always, unless the worker runs with `--no-relay` |

Dispatch must be enabled as well (`PSO_DISPATCH_ENABLED=true`, or `pso.dispatch.enabled` in Spring Boot), with the broker address.
Then each pass of the relay does the following:

```flow title="One relay pass"
[Send] SELECT due rows | FOR UPDATE SKIP LOCKED, a batch at a time -> publish the stored envelope -> the broker acknowledges -> UPDATE published_at # the same event id as in your transaction
[Broker down] publish fails -> attempts + 1 | last_error = the error class -> next_attempt_at later | growing delay -> after max attempts: failed_at # never retried again by itself
```

- `FOR UPDATE SKIP LOCKED` lets several instances relay at once, without two of them sending the same row concurrently.
- A row is marked published only **after** the broker acknowledged it. A crash between the acknowledgement and the update sends the
  row again, with the **same event id**. The outbox is still at least once, so consumers deduplicate on the id.
- A row that reached the maximum attempts gets `failed_at` and stays. Nothing deletes it and nothing retries it: you replay it once
  the cause is fixed. The native relays give up after 20 attempts; Spring Boot uses `pso.dispatch.outbox.max-attempts`.
- Spring Boot deletes published rows older than `pso.dispatch.outbox.retention`. Pending and failed rows are never deleted.

## 6. Check it yourself

Against the service's database, while the service runs:

```sql
SELECT id, attempts, published_at IS NOT NULL AS published, failed_at IS NOT NULL AS failed, left(coalesce(last_error, ''), 40) AS last_error FROM pso_outbox ORDER BY created_at;
```

A row right after the commit has `attempts = 0` and `published = false`. After the relay's next pass, `published = true`. With the
broker down, the row stays unpublished, `attempts` grows and `last_error` names the error class. After the maximum attempts,
`failed = true`. These states come from the relay's rules above, which the framework's own tests cover against a real PostgreSQL and
Redis. They were not captured for this page.

## 7. Recover from a failure

In a test environment, stop the broker, then create a product. The response is `201`: the product and its row are committed, and
the row waits. Start the broker again. The relay publishes the row at its next attempt, and the consumer receives the event once in
business terms.

To exercise a replay, keep the broker down until the row gets `failed_at`; lower the maximum attempts in that environment to make it
quicker. Start the broker again: the row stays failed. Replay it with the command of your backend, run in the service's container
with the same database settings:

```bash tech="spring"
# Spring Boot has no console command: call the Outbox bean from operator code (a test, a one-off task),
#   outbox.failed(100)                          -> the failed rows: id, channel, attempts, lastError, createdAt, failedAt
#   outbox.replayFailed(List.of("<event id>"))  -> ReplayResult(replayed, skipped)
# or switch on the psooutbox actuator endpoint, which is off by default (see Transactional outbox)
```

```bash tech="dotnet"
# once, in Program.cs right after `var app = builder.Build();`:
#   if (await app.RunPsoOutboxCommandAsync(args) is int code) { Environment.ExitCode = code; return; }
dotnet Catalog.dll pso:outbox failed
dotnet Catalog.dll pso:outbox replay --id <event id>
```

```bash tech="laravel"
php artisan pso:outbox-failed
php artisan pso:outbox-replay <event id>
```

```bash tech="fastapi"
python -m pso_fastapi.outbox failed
python -m pso_fastapi.outbox replay --id <event id>
```

```bash tech="django"
python manage.py pso_outbox failed
python manage.py pso_outbox replay --id <event id>
```

A replay of one failed id and one id that was already published prints:

```text evidence="expected"
replayed 1 failed outbox event(s): 0b7c4e0e-3c2a-4d4f-9a51-6f1f2b8f1d20
not replayed (not failed: unknown, pending or already published): 5d1f9a8e-7b44-4c1e-8f0a-2a9c6e3b7f11
```

The ids are examples. A replay sets `attempts` back to 0 and clears `last_error` and `failed_at`. It does not touch the stored
envelope, so the relay publishes the row with its **original** event id. An id that is not failed is reported and left as it is, and
the command then ends with a non-zero exit code. Run the query of step 6 again: the row is pending, then published after the next
pass. [Replay failed rows](/dispatch/operate/outbox#replay-failed-rows) has every option, `--all` included.

## Variations and decisions

| Question | Answer |
|---|---|
| must the event be atomic with my data? | yes: the outbox. No: a direct publish is simpler ([outbox or direct publish?](/concepts/choices/outbox-or-direct-publish)) |
| the orchestrator needs this | it has no outbox, by design ([why](/concepts/why/why-no-typescript-outbox)): publish the event from the service that owns the data |
| who consumes `products.created`? | any service that declares it with `--consume-only --from catalog` ([Publish and consume an event](/tutorials/event-driven)) |
| duplicates | possible after a crash between the acknowledgement and the update; consumers deduplicate on the event id |
| my own `DbContext` (ASP.NET Core) | add `modelBuilder.AddPsoOutbox()` and an EF Core migration, as the `dispatch:outbox` hint says |

## What can go wrong

| What you see | Why | What to do |
|---|---|---|
| every create fails with `PSO_DISPATCH_DISABLED` | Dispatch is disabled where the outbox runs (the generated default), in the tests or in the environment | enable it, with the `memory` provider in the tests |
| `PSO_DISPATCH_OUTBOX_TRANSACTION` (Laravel, Django) | the outbox call ran outside `DB::transaction()` or `transaction.atomic()` | wrap the data change and the call in one transaction |
| `payload of "products.created" violates its schema` | the payload does not match the declaration; the transaction rolls back, as intended | fix the payload, or declare a new version |
| rows stay pending | no relay runs: the relay setting is missing, the Laravel or Django worker is not running, or the broker is unreachable (`pso dispatch:doctor`) | see the relay table in step 5 |
| a row has `failed_at` set | it reached the maximum attempts | fix the cause, then replay it (step 7) |
| Laravel: `warning: the lock file could not be updated now` after `dispatch:install`, then `PSO_TEST_DEPENDENCY_MISSING` | Composer refuses the pinned `predis/predis 3.8.0` because of a security advisory, so `composer.lock` lacks it | in `composer.json`, require `predis/predis` `3.8.2`, then run `composer update predis/predis --no-install` (in the toolchain image if PHP is not installed) |
| `pso dispatch:outbox` exits with `1` in ASP.NET Core, Laravel, FastAPI or Django | these backends have the outbox in their SDK; the command only explains it | nothing to do: the table already exists |

## Common mistakes

- Publishing to the broker directly inside the transaction: a rollback cannot take the event back.
- Expecting the consumer to have run when the HTTP response returns.
- Deleting failed rows to "clean up" before understanding the error: fix the cause and replay them instead.
- Replaying failed rows before the cause is fixed: they fail again and return to `failed_at`.
- Consumers that are not idempotent: the outbox is still at least once.
