---
title: Build a CRUD API
description: The generated Product CRUD from the first command to real requests - one request followed through every layer of the orchestrator and of your backend (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django), how each layer enforces its rules, then lists, filters, conflicts, updates and deletes with the real answers of each backend.
order: 2
status: implemented
keywords: [tutorial, crud, products, postgresql, validation, pagination, filtering, orchestrator, provider, upstream, jwt, spring boot, asp.net core, laravel, fastapi, django]
prerequisites: [Node 24 or newer, Docker, the pso CLI]
related: [tutorials/first-application, concepts/structure/reference-crud, concepts/structure/overview, concepts/structure/typescript-orchestrator, concepts/structure/generators, backends/runtimes]
---

Every new PSO workspace starts with a complete, tested Product API: a microservice that owns the data in PostgreSQL, and the
orchestrator module that publishes it. This tutorial follows one request through every layer of both, then exercises the whole API:
lists, filters, a conflict, an update and a delete. Nothing here is written by hand, and every answer shown was returned by a real run
of each backend.

Choose your backend with the selector at the top of the page. If you have not created the workspace yet, the
[first tutorial](/tutorials/first-application) does it in four commands; this one goes deeper into the same code.

```architecture title="One request through the layers"
client (client)
  gateway, Node + TypeScript, :3000 (orchestrator) # 1 route  2 controller  3 service  4 provider
    catalog, your backend, :8081 (service) # 5 controller  6 business rules  7 queries
      PostgreSQL (database) # 8 the table and its constraints
```

## 1. Create the workspace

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

```bash tech="nestjs"
pso create orchestrator gateway
```

```bash tech="pso"
pso create orchestrator gateway --runtime pso
```

## 2. One request, layer by layer

Follow `POST /products` with a token that holds `products:write`. The first four layers are the orchestrator, the same for every
backend and almost the same in NestJS and PSO; the last four are your service.

### The orchestrator

**1. The route** decides that the URL exists, who may call it, and which services its action may call. Nothing that is not declared
here is reachable, whatever a controller's decorators say.

```ts title="orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts"
    { method: "POST", path: "/products", controller: ProductController, action: "create", security: { guard: "jwt", scopes: ["products:write"] }, metadata: { services: ["catalog"] }, responses: { 201: "ProductResponse", 400: "problem", 409: "problem" } },
```

The `jwt` guard (`src/.app/guards/jwt.guard.ts`) validates the token against the identity provider's key set and checks the scope: a
missing token is `401`, a missing scope `403`, before any code of the module runs.

**2. The controller** validates the body against its DTO (unknown properties, types, lengths, the money format: a `400` lists every
field at fault) and answers `201` with a `Location` header:

```ts tech="nestjs" title="orchestrators/gateway/src/modules/products/controllers/product.controller.ts"
  @Post("/")
  async create(@Body() body: CreateProductDto) {
    const product = await this.products.create(body);
    return created(product, `/products/${product.id}`);
  }
```

```ts tech="pso" title="orchestrators/gateway/src/modules/products/controllers/product.controller.ts"
  @Post("/")
  async create(@Body(CreateProductDto) body: CreateProductDto) {
    const product = await this.products.create(body);
    return created(product, `/products/${product.id}`);
  }
```

**3. The service** coordinates: it calls the provider and maps the answer to the public response. It persists nothing and does not
repeat the rules the microservice owns.

```ts title="orchestrators/gateway/src/modules/products/services/product.service.ts"
  async create(body: CreateProductDto): Promise<ProductResponse> {
    return toProductResponse(await this.provider.create(toWrite(body)));
  }
```

**4. The provider** calls the microservice **by name**. `UpstreamClient` resolves `catalog` through the workspace declaration (no URL
in code), applies its prefix (`/catalog`), uses its TLS material, propagates the correlation id and the trace, and forwards the
caller's token (`credentials: "caller"`). A `404`, `409` or `400` of the service becomes the same problem here; a service that is down
becomes a stable `502`, `503` or `504`.

```ts title="orchestrators/gateway/src/modules/products/providers/product.provider.ts"
  create(body: ProductWrite): Promise<ProductRecord> {
    return translate(this.client.post<ProductRecord>(PRODUCT_SERVICE, "/products", body, { credentials: "caller" }));
  }
```

`PRODUCT_SERVICE` is the binding constant of `contracts/product.contract.ts`; `pso crud:bind products --to <service>` changes it
together with the routes' `metadata.services`.

### Your service

**5. The controller** receives `/catalog/products`. The PSO kit has already validated the same token again; the endpoint checks the
same scope. Going around the orchestrator gains nothing.

```java tech="spring" title="services/catalog/src/main/java/com/pso/catalog/application/rest/ProductController.java"
    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_products:write')")
    public ResponseEntity<ProductResponse> create(@Valid @RequestBody CreateProductRequest request) {
        ProductResponse created = service.create(request);
        URI location = ServletUriComponentsBuilder.fromCurrentRequestUri().path("/{id}").buildAndExpand(created.id()).toUri();
        return ResponseEntity.created(location).body(created);
    }
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Controllers/ProductsController.cs"
    [HttpPost]
    [RequireScopes("products:write")]
    public async Task<ActionResult<ProductResponse>> Create(ProductRequest request, CancellationToken ct)
    {
        var created = await service.CreateAsync(request, ct);
        return Created($"{Request.PathBase}{Request.Path}/{created.Id}", created);
    }
```

```php tech="laravel" title="services/catalog/app/Http/Controllers/ProductController.php"
    // routes/api.php puts store() behind the pso.scopes:products:write middleware;
    // ProductRequest has validated the body before this method runs
    public function store(ProductRequest $request): JsonResponse
    {
        $p = $this->service->create($request->validated());
        return (new ProductResource($p))->response()->setStatusCode(201)->header('Location', '/' . $request->path() . '/' . $p->id);
    }
```

```python tech="fastapi" title="services/catalog/app/routers/products.py"
@router.post("", status_code=status.HTTP_201_CREATED, response_model_by_alias=True, dependencies=[Depends(require("products:write"))])
async def create(body: ProductRequest, request: Request, response: Response, svc: ProductService = Depends(service)) -> ProductResponse:
    created = await svc.create(body)
    response.headers["Location"] = f"{request.url.path}/{created.id}"
    return created
```

```python tech="django" title="services/catalog/products/views.py"
    def get_permissions(self):  # type: ignore[no-untyped-def]
        scope = "products:read" if self.action in ("list", "retrieve") else "products:write"
        return [require(scope)()]

    def create(self, request: Request) -> Response:
        s = ProductSerializer(data=request.data)
        s.is_valid(raise_exception=True)
        p = services.create(s.validated_data)
        return Response(ProductSerializer(p).data, status=status.HTTP_201_CREATED, headers={"Location": f"{request.path}/{p.id}"})
```

**6. The business rules** live in one service class, never in the controller. Creating a product has one rule: the SKU is unique. The
database enforces it with a unique constraint, and the service turns a violation into a `409` problem. A check before the insert
alone would not be enough: two requests can pass it at the same moment, and only the constraint stops the second.

```java tech="spring" title="services/catalog/src/main/java/com/pso/catalog/application/service/ProductService.java"
    @Transactional
    public ProductResponse create(CreateProductRequest request) {
        if (repository.existsBySku(request.sku().strip())) {
            throw duplicateSku();                        // the common case: a clear 409 before writing
        }
        ProductEntity entity = mapper.toEntity(request);
        return mapper.toResponse(saveAndFlush(entity));  // flush now: a race is caught inside this transaction
    }

    private ProductEntity saveAndFlush(ProductEntity entity) {
        try {
            return repository.saveAndFlush(entity);
        } catch (DataIntegrityViolationException e) {
            throw translate(e);                          // uk_products_sku -> 409
        } catch (ObjectOptimisticLockingFailureException e) {
            throw new ConflictException("the product was changed by another request; read it again and retry");
        }
    }
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Services/ProductService.cs"
    public async Task<ProductResponse> CreateAsync(ProductRequest r, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var p = new Product { Id = Guid.NewGuid(), Sku = r.Sku.Trim(), Name = r.Name.Trim(), Description = r.Description?.Trim(), Price = r.Price!.Value, Active = r.Active ?? true, CreatedAt = now, UpdatedAt = now };
        db.Products.Add(p);
        await SaveAsync(p.Sku, ct);
        return ProductResponse.Of(p);
    }

    private async Task SaveAsync(string sku, CancellationToken ct)
    {
        try { await db.SaveChangesAsync(ct); }
        catch (DbUpdateConcurrencyException) { throw PsoProblemException.Conflict("the product was changed by another request; read it again and retry"); }
        catch (DbUpdateException e) when (e.InnerException?.Message.Contains("uk_products_sku", StringComparison.Ordinal) == true || e.InnerException?.Message.Contains("UNIQUE", StringComparison.Ordinal) == true)
        {
            throw PsoProblemException.Conflict($"a product with sku {sku} already exists");
        }
    }
```

```php tech="laravel" title="services/catalog/app/Services/ProductService.php"
    public function create(array $data): Product
    {
        try {
            return Product::query()->create($data)->refresh();
        } catch (UniqueConstraintViolationException) {
            throw new ProblemException('conflict', "a product with sku {$data['sku']} already exists");
        }
    }
```

```python tech="fastapi" title="services/catalog/app/services/product_service.py"
    async def create(self, r: ProductRequest) -> ProductResponse:
        now = datetime.now(timezone.utc)
        p = Product(id=uuid.uuid4(), sku=r.sku, name=r.name, description=r.description, price=r.price, active=True if r.active is None else r.active, created_at=now, updated_at=now)
        self.s.add(p)
        await self._commit(r.sku)
        return ProductResponse.model_validate(p)

    async def _commit(self, sku: str) -> None:
        try:
            await self.s.commit()
        except StaleDataError:
            await self.s.rollback()
            raise ProblemException("conflict", "the product was changed by another request; read it again and retry") from None
        except IntegrityError:
            await self.s.rollback()
            raise ProblemException("conflict", f"a product with sku {sku} already exists") from None
```

```python tech="django" title="services/catalog/products/services.py"
def create(data: dict[str, Any]) -> Product:
    try:
        with transaction.atomic():
            return Product.objects.create(**data)
    except IntegrityError:
        raise ProblemException("conflict", f"a product with sku {data['sku']} already exists") from None
```

`ProblemException("conflict", ...)` and its equivalents are the PSO kit's problem type: the kit writes it as an RFC 9457 problem with
the stable code `PSO_HTTP_CONFLICT`, the correlation id of the request, and content type `application/problem+json`. The same
service also rejects a stale update (optimistic concurrency on the `version` column) with a `409` of its own.

**7. Lists** are filtered, sorted and paginated **by the database**, never in memory. The sort field is checked against a list of
allowed columns (a request cannot sort by an arbitrary expression), and ties are broken by `id`, so moving through the pages never
repeats or skips a row.

```java tech="spring" title="services/catalog/src/main/java/com/pso/catalog/infrastructure/persistence/ProductRepository.java"
public interface ProductRepository extends JpaRepository<ProductEntity, UUID>, JpaSpecificationExecutor<ProductEntity> {

    boolean existsBySku(String sku);

    boolean existsBySkuAndIdNot(String sku, UUID id);
}
// ProductService.list builds a Specification from sku, name and active, and a Pageable from page, size and sort
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Services/ProductService.cs (ListAsync)"
        var q = db.Products.AsNoTracking().AsQueryable();
        if (!string.IsNullOrEmpty(sku)) q = q.Where(p => p.Sku == sku);
        if (!string.IsNullOrEmpty(name)) { var n = name.ToLower(); q = q.Where(p => p.Name.ToLower().Contains(n)); } // case-insensitive, translated by the provider
        if (active is not null) q = q.Where(p => p.Active == active);
        var total = await q.LongCountAsync(ct);
        // ... OrderBy the validated field ...
        // ties are broken by id: a page never repeats or skips a row
        var items = await ((IOrderedQueryable<Product>)q).ThenBy(p => p.Id).Skip(page * size).Take(size).ToListAsync(ct);
```

```php tech="laravel" title="services/catalog/app/Services/ProductService.php (list)"
        $q = Product::query();
        if ($sku !== null && $sku !== '') {
            $q->where('sku', $sku);
        }
        if ($name !== null && $name !== '') {
            $q->whereRaw('lower(name) like ?', ['%' . addcslashes(mb_strtolower($name), '%_\\') . '%']);
        }
        if ($active !== null) {
            $q->where('active', $active);
        }
        $total = (clone $q)->count();
        // ties are broken by id: a page never repeats or skips a row
        $items = $q->orderBy(self::SORTABLE[$parts[0]], $direction)->orderBy('id')->offset($page * $size)->limit($size)->get();
```

```python tech="fastapi" title="services/catalog/app/services/product_service.py (list)"
        q = select(Product)
        if sku:
            q = q.where(Product.sku == sku)
        if name:
            q = q.where(func.lower(Product.name).contains(name.lower(), autoescape=True))
        if active is not None:
            q = q.where(Product.active.is_(active))
        total = (await self.s.execute(select(func.count()).select_from(q.subquery()))).scalar_one()
        # ties are broken by id: a page never repeats or skips a row
        q = q.order_by(column.desc() if desc else column.asc(), Product.id.asc()).offset(page * size).limit(size)
```

```python tech="django" title="services/catalog/products/services.py (page_of)"
    total = qs.count()
    column = SORTABLE[parts[0]]
    # ties are broken by id: a page never repeats or skips a row
    items = list(qs.order_by(f"-{column}" if direction == "desc" else column, "id")[page * size : page * size + size])
    return items, {"page": page, "size": size, "totalItems": total, "totalPages": math.ceil(total / size) if total else 0}
```

A `name` filter is a case-insensitive "contains", with the wildcard characters of the user's text escaped: searching for `50%` finds
`50%`, not everything.

**8. The table** is created by a migration, never by the application at start-up. It carries the rules the service relies on: the
unique SKU, an exact `NUMERIC(12, 2)` price, a check on the price range, UTC timestamps, the `version` column for concurrency, and
indexes for the filters and the default sort.

```sql tech="spring" title="services/catalog/src/main/resources/db/migration/V1__create_products.sql (Flyway)"
CREATE TABLE products (
    id           UUID             PRIMARY KEY,
    sku          VARCHAR(64)      NOT NULL CHECK (char_length(sku) >= 3),
    name         VARCHAR(120)     NOT NULL CHECK (char_length(name) >= 1),
    description  VARCHAR(2000),
    price        NUMERIC(12, 2)   NOT NULL CHECK (price >= 0.00 AND price <= 9999999999.99),
    active       BOOLEAN          NOT NULL DEFAULT TRUE,
    created_at   TIMESTAMPTZ      NOT NULL,
    updated_at   TIMESTAMPTZ      NOT NULL,
    version      BIGINT           NOT NULL DEFAULT 0,
    CONSTRAINT uk_products_sku UNIQUE (sku)
);
CREATE INDEX ix_products_name ON products (lower(name));
CREATE INDEX ix_products_price ON products (price);
CREATE INDEX ix_products_created_at ON products (created_at, id);
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Data/CatalogDbContext.cs (the model; Data/Migrations is generated from it)"
            e.Property(x => x.Sku).HasColumnName("sku").HasMaxLength(64).IsRequired();
            e.HasIndex(x => x.Sku).IsUnique().HasDatabaseName("uk_products_sku");
            e.Property(x => x.Name).HasColumnName("name").HasMaxLength(120).IsRequired();
            e.HasIndex(x => x.Name).HasDatabaseName("ix_products_name");
            e.Property(x => x.Description).HasColumnName("description").HasMaxLength(2000);
            e.Property(x => x.Price).HasColumnName("price").HasPrecision(12, 2);
            e.HasIndex(x => x.Price).HasDatabaseName("ix_products_price");
            e.Property(x => x.Active).HasColumnName("active").HasDefaultValue(true);
            e.HasIndex(x => new { x.CreatedAt, x.Id }).HasDatabaseName("ix_products_created_at");
            e.Property(x => x.Version).HasColumnName("version").IsConcurrencyToken();
                    t.HasCheckConstraint("ck_products_sku_length", "char_length(sku) >= 3");
                    t.HasCheckConstraint("ck_products_price_range", "price >= 0.00 AND price <= 9999999999.99");
```

```php tech="laravel" title="services/catalog/database/migrations/2026_01_01_000001_create_products_table.php"
        Schema::create('products', function (Blueprint $t): void {
            $t->uuid('id')->primary();
            $t->string('sku', 64)->unique('uk_products_sku');
            $t->string('name', 120);
            $t->text('description')->nullable();
            $t->decimal('price', 12, 2);
            $t->boolean('active')->default(true);
            $t->timestampTz('created_at');
            $t->timestampTz('updated_at');
            $t->bigInteger('version')->default(0);
            $t->index('price', 'ix_products_price');
            $t->index(['created_at', 'id'], 'ix_products_created_at');
        });
```

```python tech="fastapi" title="services/catalog/migrations/versions/0002_create_products.py (Alembic)"
    op.create_table(
        "products",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("sku", sa.String(64), nullable=False),
        sa.Column("name", sa.String(120), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("price", sa.Numeric(12, 2), nullable=False),
        sa.Column("active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.BigInteger(), nullable=False, server_default="0"),
        sa.UniqueConstraint("sku", name="uk_products_sku"),
        sa.CheckConstraint("char_length(sku) >= 3", name="ck_products_sku_length"),
        sa.CheckConstraint("price >= 0.00 AND price <= 9999999999.99", name="ck_products_price_range"),
    )
```

```python tech="django" title="services/catalog/products/models.py (products/migrations/0001_initial.py is generated from it)"
class Product(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    sku = models.CharField(max_length=64)
    name = models.CharField(max_length=120)
    description = models.TextField(max_length=2000, null=True, blank=True)
    price = models.DecimalField(max_digits=12, decimal_places=2)
    active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    version = models.BigIntegerField(default=0)

    class Meta:
        db_table = "products"
        constraints = [
            models.UniqueConstraint(fields=["sku"], name="uk_products_sku"),
            models.CheckConstraint(condition=models.Q(price__gte=0) & models.Q(price__lte=9999999999.99), name="ck_products_price_range"),
        ]
        indexes = [
            models.Index(Lower("name"), name="ix_products_name"),
            models.Index(fields=["price"], name="ix_products_price"),
            models.Index(fields=["created_at", "id"], name="ix_products_created_at"),
        ]
```

The constraint names (`uk_products_sku`, `ix_products_name`, ...) are the same in every backend, so a database administrator reads the
same schema whichever framework wrote it. The answer travels back the same way it came: the service's response record, `201` with
`Location`, the orchestrator's mapper, `201` with `Location: /products/<id>` to the client.

## 3. Start it

```bash
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
pso docker:up --vendor
```

PostgreSQL with a generated password, Keycloak with the two users, `catalog`, `gateway` and the edge start in dependency order, each
one waiting until the previous is healthy. The migration of step 8 runs when `catalog` starts, before it accepts requests.

## 4. Exercise the whole API

In PowerShell (on macOS or Linux, the same with `curl` and `ANA=$(pso infra:token --user ana)`; the
[first tutorial](/tutorials/first-application#6-call-the-api) explains `--ssl-no-revoke`):

```powershell
$ANA = pso infra:token --user ana
$BOB = pso infra:token --user bob
$API = "https://api.pso.localhost:8443"
$CA = ".infra/ca/local/ca.crt"
function Send($m, $p, $t, $b) { if ($b) { curl.exe --ssl-no-revoke --cacert $CA -X $m -H "authorization: Bearer $t" -H "content-type: application/json" -d $b "$API$p" } else { curl.exe --ssl-no-revoke --cacert $CA -X $m -H "authorization: Bearer $t" "$API$p" } }
Send POST /products $ANA '{"sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true}'
Send POST /products $ANA '{"sku":"MS-200","name":"Mouse MS-200","price":"19.90","active":true}'
Send POST /products $ANA '{"sku":"MN-300","name":"Monitor MN-300","price":"189.00","active":false}'
Send POST /products $ANA '{"sku":"KB-100","name":"Keyboard KB-100","price":"49.90","active":true}'   # the same SKU again
Send GET "/products?page=0&size=2&sort=sku,asc" $BOB
Send GET "/products?name=keyboard" $BOB
Send PUT /products/<id> $ANA '{"sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true}'
Send DELETE /products/<id> $BOB
Send DELETE /products/<id> $ANA
Send GET /products/<id> $BOB
```

Replace `<id>` with the `id` the first `POST` returned. The answers of a real run of each backend (identifiers and timestamps as
returned):

```http tech="spring" evidence="verified"
# POST /products as ana, the same SKU again
409 Conflict

{"type":"urn:pso:problem:http-conflict","title":"Conflict","status":409,"detail":"a product with this sku already exists","code":"PSO_HTTP_CONFLICT","error":"conflict","instance":"/products","correlationId":"f8a1df71-00a1-44c6-b7d0-f14b2672deb5"}

# GET /products?page=0&size=2&sort=sku,asc as bob
200 OK

{"items":[{"id":"2da9adb4-571d-488e-8dfb-d8c399b6851d","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:14:11.246846Z","updatedAt":"2026-12-20T20:14:11.246872Z"},{"id":"f40c84b7-c5d8-4253-befd-d93ec713949e","sku":"MN-300","name":"Monitor MN-300","description":null,"price":"189.00","active":false,"createdAt":"2026-12-20T20:14:12.023602Z","updatedAt":"2026-12-20T20:14:12.023619Z"}],"page":0,"size":2,"totalItems":3,"totalPages":2}

# GET /products?name=keyboard as bob
200 OK

{"items":[{"id":"2da9adb4-571d-488e-8dfb-d8c399b6851d","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:14:11.246846Z","updatedAt":"2026-12-20T20:14:11.246872Z"}],"page":0,"size":20,"totalItems":1,"totalPages":1}

# PUT /products/2da9adb4-571d-488e-8dfb-d8c399b6851d as ana
200 OK

{"id":"2da9adb4-571d-488e-8dfb-d8c399b6851d","sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true,"createdAt":"2026-12-20T20:14:11.246846Z","updatedAt":"2026-12-20T20:14:14.164022Z"}

# DELETE /products/2da9adb4-571d-488e-8dfb-d8c399b6851d as bob
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products/2da9adb4-571d-488e-8dfb-d8c399b6851d","correlationId":"e5a56088-d9f5-4ee1-8a5f-13993b1758a9"}

# DELETE /products/2da9adb4-571d-488e-8dfb-d8c399b6851d as ana
204 No Content

# GET /products/2da9adb4-571d-488e-8dfb-d8c399b6851d as bob, after the delete
404 Not Found

{"type":"urn:pso:problem:http-not-found","title":"Resource not found","status":404,"detail":"product 2da9adb4-571d-488e-8dfb-d8c399b6851d does not exist","code":"PSO_HTTP_NOT_FOUND","error":"not_found","instance":"/products/2da9adb4-571d-488e-8dfb-d8c399b6851d","correlationId":"b20bbf08-d75e-422d-af52-23cb5c0141c2"}
```

```http tech="dotnet" evidence="verified"
# POST /products as ana, the same SKU again
409 Conflict

{"type":"urn:pso:problem:http-conflict","title":"Conflict","status":409,"detail":"a product with sku KB-100 already exists","code":"PSO_HTTP_CONFLICT","error":"conflict","instance":"/products","correlationId":"d09f2416-f76c-4207-bf56-41b9c8590811"}

# GET /products?page=0&size=2&sort=sku,asc as bob
200 OK

{"items":[{"id":"0271e05c-805f-495b-b31f-5cde6b5815a4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:21:25.495937Z","updatedAt":"2026-12-20T20:21:25.495937Z"},{"id":"c2d4e787-1bae-42af-87dd-c9c72022b141","sku":"MN-300","name":"Monitor MN-300","description":null,"price":"189.00","active":false,"createdAt":"2026-12-20T20:21:26.559452Z","updatedAt":"2026-12-20T20:21:26.559452Z"}],"page":0,"size":2,"totalItems":3,"totalPages":2}

# GET /products?name=keyboard as bob
200 OK

{"items":[{"id":"0271e05c-805f-495b-b31f-5cde6b5815a4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:21:25.495937Z","updatedAt":"2026-12-20T20:21:25.495937Z"}],"page":0,"size":20,"totalItems":1,"totalPages":1}

# PUT /products/0271e05c-805f-495b-b31f-5cde6b5815a4 as ana
200 OK

{"id":"0271e05c-805f-495b-b31f-5cde6b5815a4","sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true,"createdAt":"2026-12-20T20:21:25.495937Z","updatedAt":"2026-12-20T20:21:28.9424051Z"}

# DELETE /products/0271e05c-805f-495b-b31f-5cde6b5815a4 as bob
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products/0271e05c-805f-495b-b31f-5cde6b5815a4","correlationId":"578a07ef-92de-4053-907b-b8a3ee98f829"}

# DELETE /products/0271e05c-805f-495b-b31f-5cde6b5815a4 as ana
204 No Content

# GET /products/0271e05c-805f-495b-b31f-5cde6b5815a4 as bob, after the delete
404 Not Found

{"type":"urn:pso:problem:http-not-found","title":"Resource not found","status":404,"detail":"product 0271e05c-805f-495b-b31f-5cde6b5815a4 does not exist","code":"PSO_HTTP_NOT_FOUND","error":"not_found","instance":"/products/0271e05c-805f-495b-b31f-5cde6b5815a4","correlationId":"9c3d1452-309e-46d4-9fa7-1a510da1a491"}
```

```http tech="laravel" evidence="verified"
# POST /products as ana, the same SKU again
409 Conflict

{"type":"urn:pso:problem:http-conflict","title":"Conflict","status":409,"detail":"a product with sku KB-100 already exists","code":"PSO_HTTP_CONFLICT","error":"conflict","instance":"/products","correlationId":"130596e8-cb8d-408c-bbc7-dedc7727ee36"}

# GET /products?page=0&size=2&sort=sku,asc as bob
200 OK

{"items":[{"id":"01a2951a-14b2-79fb-b051-11176933f2f4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:17:24.000Z","updatedAt":"2026-12-20T20:17:24.000Z"},{"id":"01a2951a-1ea4-7116-a414-6d3a757f5258","sku":"MN-300","name":"Monitor MN-300","description":null,"price":"189.00","active":false,"createdAt":"2026-12-20T20:17:26.000Z","updatedAt":"2026-12-20T20:17:26.000Z"}],"page":0,"size":2,"totalItems":3,"totalPages":2}

# GET /products?name=keyboard as bob
200 OK

{"items":[{"id":"01a2951a-14b2-79fb-b051-11176933f2f4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:17:24.000Z","updatedAt":"2026-12-20T20:17:24.000Z"}],"page":0,"size":20,"totalItems":1,"totalPages":1}

# PUT /products/01a2951a-14b2-79fb-b051-11176933f2f4 as ana
200 OK

{"id":"01a2951a-14b2-79fb-b051-11176933f2f4","sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true,"createdAt":"2026-12-20T20:17:24.000Z","updatedAt":"2026-12-20T20:17:32.000Z"}

# DELETE /products/01a2951a-14b2-79fb-b051-11176933f2f4 as bob
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products/01a2951a-14b2-79fb-b051-11176933f2f4","correlationId":"4ba9caed-99f0-4f62-a6d3-af8b901f131b"}

# DELETE /products/01a2951a-14b2-79fb-b051-11176933f2f4 as ana
204 No Content

# GET /products/01a2951a-14b2-79fb-b051-11176933f2f4 as bob, after the delete
404 Not Found

{"type":"urn:pso:problem:http-not-found","title":"Resource not found","status":404,"detail":"No resource matches the request.","code":"PSO_HTTP_NOT_FOUND","error":"not_found","instance":"/products/01a2951a-14b2-79fb-b051-11176933f2f4","correlationId":"d7c39adc-d3cd-4fb9-b929-f4e7339ac5e0"}
```

```http tech="fastapi" evidence="verified"
# POST /products as ana, the same SKU again
409 Conflict

{"type":"urn:pso:problem:http-conflict","title":"Conflict","status":409,"detail":"a product with sku KB-100 already exists","code":"PSO_HTTP_CONFLICT","error":"conflict","instance":"/products","correlationId":"3e60248a-2861-46d5-a61e-d8274fe8e0f5"}

# GET /products?page=0&size=2&sort=sku,asc as bob
200 OK

{"items":[{"id":"087713c7-3b66-4472-8e8c-680752522596","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:12:24.871Z","updatedAt":"2026-12-20T20:12:24.871Z"},{"id":"c97c3a99-6d97-4619-8d5a-b57a17c468d0","sku":"MN-300","name":"Monitor MN-300","description":null,"price":"189.00","active":false,"createdAt":"2026-12-20T20:12:25.588Z","updatedAt":"2026-12-20T20:12:25.588Z"}],"page":0,"size":2,"totalItems":3,"totalPages":2}

# GET /products?name=keyboard as bob
200 OK

{"items":[{"id":"087713c7-3b66-4472-8e8c-680752522596","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:12:24.871Z","updatedAt":"2026-12-20T20:12:24.871Z"}],"page":0,"size":20,"totalItems":1,"totalPages":1}

# PUT /products/087713c7-3b66-4472-8e8c-680752522596 as ana
200 OK

{"id":"087713c7-3b66-4472-8e8c-680752522596","sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true,"createdAt":"2026-12-20T20:12:24.871Z","updatedAt":"2026-12-20T20:12:27.667Z"}

# DELETE /products/087713c7-3b66-4472-8e8c-680752522596 as bob
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products/087713c7-3b66-4472-8e8c-680752522596","correlationId":"379c61be-1f12-42a0-b87c-b909e38ea7eb"}

# DELETE /products/087713c7-3b66-4472-8e8c-680752522596 as ana
204 No Content

# GET /products/087713c7-3b66-4472-8e8c-680752522596 as bob, after the delete
404 Not Found

{"type":"urn:pso:problem:http-not-found","title":"Resource not found","status":404,"detail":"product 087713c7-3b66-4472-8e8c-680752522596 does not exist","code":"PSO_HTTP_NOT_FOUND","error":"not_found","instance":"/products/087713c7-3b66-4472-8e8c-680752522596","correlationId":"0f2cede0-48b5-4fb6-9358-a92c118d8133"}
```

```http tech="django" evidence="verified"
# POST /products as ana, the same SKU again
409 Conflict

{"type":"urn:pso:problem:http-conflict","title":"Conflict","status":409,"detail":"a product with sku KB-100 already exists","code":"PSO_HTTP_CONFLICT","error":"conflict","instance":"/products","correlationId":"6b7de4f2-8557-4acf-86d0-75f346c7af43"}

# GET /products?page=0&size=2&sort=sku,asc as bob
200 OK

{"items":[{"id":"ed272831-8680-4536-a36a-81e6986515fd","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:19:10.660084Z","updatedAt":"2026-12-20T20:19:10.660123Z"},{"id":"e03cb63b-2870-41e0-8b1a-6edc135218b6","sku":"MN-300","name":"Monitor MN-300","description":null,"price":"189.00","active":false,"createdAt":"2026-12-20T20:19:11.479665Z","updatedAt":"2026-12-20T20:19:11.479674Z"}],"page":0,"size":2,"totalItems":3,"totalPages":2}

# GET /products?name=keyboard as bob
200 OK

{"items":[{"id":"ed272831-8680-4536-a36a-81e6986515fd","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:19:10.660084Z","updatedAt":"2026-12-20T20:19:10.660123Z"}],"page":0,"size":20,"totalItems":1,"totalPages":1}

# PUT /products/ed272831-8680-4536-a36a-81e6986515fd as ana
200 OK

{"id":"ed272831-8680-4536-a36a-81e6986515fd","sku":"KB-100","name":"Keyboard KB-100 TKL","description":"Mechanical, 87 keys","price":"44.90","active":true,"createdAt":"2026-12-20T20:19:10.660084Z","updatedAt":"2026-12-20T20:19:13.470573Z"}

# DELETE /products/ed272831-8680-4536-a36a-81e6986515fd as bob
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products/ed272831-8680-4536-a36a-81e6986515fd","correlationId":"07f50182-0056-4662-a1cf-9a0741963c64"}

# DELETE /products/ed272831-8680-4536-a36a-81e6986515fd as ana
204 No Content

# GET /products/ed272831-8680-4536-a36a-81e6986515fd as bob, after the delete
404 Not Found

{"type":"urn:pso:problem:http-not-found","title":"Resource not found","status":404,"detail":"product ed272831-8680-4536-a36a-81e6986515fd does not exist","code":"PSO_HTTP_NOT_FOUND","error":"not_found","instance":"/products/ed272831-8680-4536-a36a-81e6986515fd","correlationId":"325e0de4-5ba0-4bdc-a5c3-1f16991db898"}
```

Read the answers in order:

- **The conflict** comes from the unique constraint of step 8, through the service of step 6. The orchestrator passes the service's
  problem through: the same status, `code` and `detail`.
- **The page** has two items, sorted by SKU, and says how many exist in total (`totalItems`) and how many pages that makes.
- **The filter** `name=keyboard` matches `Keyboard KB-100` without regard to case.
- **The update** changes `updatedAt` and keeps `createdAt`.
- **The delete** needs `products:write`: `bob` gets `403` and nothing is deleted; `ana` gets `204`, and the next read is `404`.
  (Laravel's `404` has the generic detail of its route-model binding, which looks the product up before the controller runs.)

![PSO Studio API Client response panel: 200 OK for GET /products?page=0&size=5&sort=name,asc as bob, with the page's items formatted as JSON](@/assets/screenshots/tutorial-api-client-list.png)

*PSO Studio, API Client: a paged, sorted list sent as `bob` (only `products:read`). Studio's history keeps each request with the user, the status and the time, never the token or the body.*

Sorting accepts the fields `/products/options` lists, with `,asc` or `,desc`; `size` is at most 100. Every error is an RFC 9457
problem with a stable `code`; [the reference CRUD page](/concepts/structure/reference-crud#requests-and-answers) lists all of them.

## 5. A second resource

```bash tech="spring"
pso make:crud order --service catalog --orchestrator --fields "code:string:unique:length=3-32:filter:sort,total:decimal:precision=12:scale=2:min=0:sort,paid:boolean:default=false:filter"
pso validate
pso docker:up --build --vendor
```

```bash tech="dotnet"
pso make:controller orders --service catalog
pso make:crud order --orchestrator --to catalog
pso validate
```

```bash tech="laravel"
pso make:controller orders --service catalog
pso make:crud order --orchestrator --to catalog
pso validate
```

```bash tech="fastapi"
pso make:controller orders --service catalog
pso make:crud order --orchestrator --to catalog
pso validate
```

```bash tech="django"
pso make:controller orders --service catalog
pso make:crud order --orchestrator --to catalog
pso validate
```

`make:crud ... --orchestrator` writes the orchestrator's `orders` module for every backend: DTOs, contract, provider bound to
`catalog`, service, mapper, controller, routes with `orders:read` and `orders:write`, a public `/orders/options` and a Studio
collection. The next reconciliation gives `ana` the new scopes in Keycloak without a restart.

For a Spring Boot service, `make:crud` also writes all eight layers of this tutorial for `order`: the entity, the next migration
(`V2__create_orders.sql`) with the constraints and indexes `--fields` describes, repository and filters, request and response
records, mapper, transactional service, controller and tests.

For ASP.NET Core, Laravel, FastAPI and Django, the service side is not generated yet. `make:controller` writes the endpoint with its
scopes declared; add the model, the business rules and the queries by following the products files of steps 5 to 8, then run
`pso make:migration create-orders --service catalog` to create the migration from your model with the framework's own tool.

## Common mistakes

| Mistake | What you see | Do instead |
|---|---|---|
| the price sent as a number | `400`: price must be a decimal string (`"12.50"`) | send money as a string; it stays exact end to end |
| editing a migration after it ran | Flyway refuses to start (checksum mismatch); EF Core, Laravel, Alembic and Django do not run it again, so the change never reaches the database | add the next migration with `pso make:migration` |
| checking uniqueness only in code | two simultaneous requests both pass the check | keep the unique constraint and translate its violation, as step 6 does |
| calling `catalog` directly from a client | `401` without a token; the public API is the orchestrator | call the orchestrator; Studio labels direct requests as diagnostics |
| a second service also created with the reference CRUD | `pso create orchestrator` asks which one with `--crud-service` | create it with `--template empty`, or remove its example |
| `curl -k` to get past TLS | it works, and hides a real certificate problem | `--cacert .infra/ca/local/ca.crt` (and `--ssl-no-revoke` with Windows `curl.exe`) |

## Next steps

- [The reference CRUD](/concepts/structure/reference-crud): every file, how to remove it, all the recorded answers.
- Your backend's data page: [Spring Boot](/backends/spring/postgresql-crud), [ASP.NET Core](/backends/dotnet/database),
  [Laravel](/backends/laravel/database), [FastAPI](/backends/fastapi/database), [Django](/backends/django/database).
- [Generators](/concepts/structure/generators) and the `--fields` options of `make:crud`.
- [Protect an API with JWT scopes](/tutorials/authentication): the `401` and `403` of this API in detail.
