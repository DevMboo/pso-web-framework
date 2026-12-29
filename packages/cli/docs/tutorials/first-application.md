---
title: Build your first application
description: Create a workspace with the TypeScript orchestrator and a microservice in your backend (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django), both with the reference Product CRUD; read the code of each layer, start everything with PostgreSQL and Keycloak, and call the API with real tokens.
order: 1
keywords: [tutorial, first application, workspace, gateway, service, crud, products, spring boot, asp.net core, laravel, fastapi, django]
related: [getting-started/requirements, getting-started/running, concepts/structure/overview, concepts/structure/reference-crud, orchestrator/routes, backends/runtimes]
---

In this tutorial you build a small but complete application: a public API that creates, lists, updates and deletes products,
protected by tokens, backed by PostgreSQL. It takes about fifteen minutes, most of it waiting for images to build the first time.

Pick your backend with the selector at the top of the page. Every example that depends on it changes with it; the rest is the same
for every backend, because the orchestrator in front of it is always the same TypeScript project.

```architecture title="What you will build"
client (client) # curl, Studio or your frontend
  edge, nginx, :8443 (orchestrator) # TLS, the public host api.pso.localhost
    gateway, Node + TypeScript, :3000 (orchestrator) # routes, authentication, scopes, the call to catalog
      catalog, your backend, :8081 (service) # validation, business rules, the scopes again
        PostgreSQL (database) # catalog's own database
    Keycloak (service) # issues the tokens of the development users
```

| Checkpoint | What you should know before moving on |
|---|---|
| After step 1 | `pso.workspace.json` names both projects, and the orchestrator's `products` module is bound to `catalog` |
| After step 4 | PSO accepts the structure, the routes and their security without running any code |
| After step 5 | PostgreSQL, Keycloak, `catalog`, `gateway` and the edge run in Docker and are healthy |
| After step 6 | a token with `products:write` creates a product; without a token the orchestrator answers `401` before `catalog` is called |

## Before you start

Install Node.js 24 and Docker ([requirements](/getting-started/requirements)), then install the CLI. Each backend has its own tools,
but you do not have to install them: when a tool is missing or too old, the CLI runs the same command in a pinned toolchain image
([tools, installed or in a container](/backends/runtimes#tools-installed-or-the-pinned-toolchain-image)).

| Backend | Its tools, when installed | Without them |
|---|---|---|
| Spring Boot | Java 21 and Maven | `pso doctor` says what is missing; the Docker image build needs neither |
| ASP.NET Core | .NET SDK 10 | the `mcr.microsoft.com/dotnet/sdk` image |
| Laravel | PHP 8.4 and Composer | the `pso-toolchain-php` image, built once |
| FastAPI | `uv` (it installs Python 3.13 itself) | the `ghcr.io/astral-sh/uv` image |
| Django | `uv` | the `ghcr.io/astral-sh/uv` image |

`pso doctor` lists what it found on your machine and what it will use instead.

## 1. Create the workspace

Run these commands in a directory where a new `shop` folder may be created.

```bash tech="spring"
pso create workspace shop
cd shop
pso create service catalog
pso create orchestrator gateway --runtime pso
```

```bash tech="dotnet"
pso create workspace shop
cd shop
pso create service catalog --runtime dotnet
pso create orchestrator gateway --runtime pso
```

```bash tech="laravel"
pso create workspace shop
cd shop
pso create service catalog --runtime laravel
pso create orchestrator gateway --runtime pso
```

```bash tech="fastapi"
pso create workspace shop
cd shop
pso create service catalog --runtime fastapi
pso create orchestrator gateway --runtime pso
```

```bash tech="django"
pso create workspace shop
cd shop
pso create service catalog --runtime django
pso create orchestrator gateway --runtime pso
```

Three things happen:

1. `create workspace` writes `pso.workspace.json`, the single declaration of the projects, their ports and their roles.
2. `create service` writes `catalog` with the reference Product API: its controller, its business rules, its table and its tests. It
   declares that it needs PostgreSQL and serves its routes under the prefix `/catalog`. A backend other than Spring Boot also locks its
   dependencies (`packages.lock.json`, `composer.lock` or `uv.lock`) so every later build installs exactly the same versions.
3. `create orchestrator` writes `gateway` with a `products` module and binds it to `catalog`, because `catalog` is the service of this
   workspace that serves `/products`. The output says so:

```text evidence="verified"
reference CRUD: module "products" bound to service "catalog" (the service of this workspace that serves /products)
```

## 2. What was generated

The orchestrator is the same for every backend:

```tree title="orchestrators/gateway (main files)"
orchestrators/gateway/
  src/.app/guards/jwt.guard.ts  # generated: application-wide authentication
  src/modules/products/
    MODULE.pso.ts  # generated: the module's controllers and providers
    routes/ROUTES.pso.ts  # generated: the endpoints and who may call them
    controllers/product.controller.ts  # generated: reads and validates the request
    providers/product.provider.ts  # generated: calls catalog by its name
    contracts/product.contract.ts  # generated: the types both sides agree on
```

The service follows the conventions of its framework:

```tree tech="spring" title="services/catalog (main files)"
services/catalog/
  src/main/java/com/pso/catalog/
    application/rest/ProductController.java  # HTTP, validation, scopes
    application/service/ProductService.java  # transactional operations, business rules
    application/dto/request/CreateProductRequest.java  # the accepted body and its constraints
    infrastructure/entity/ProductEntity.java  # the JPA entity
    infrastructure/persistence/ProductRepository.java  # Spring Data repository and filters
  src/main/resources/db/migration/V1__create_products.sql  # the table, constraints and indexes (Flyway)
  src/test/java/com/pso/catalog/  # controller, mapper and migration tests
```

```tree tech="dotnet" title="services/catalog (main files)"
services/catalog/
  src/Catalog/
    Program.cs  # the PSO pipeline: authentication, problems, health, the database
    Controllers/ProductsController.cs  # HTTP and scopes
    Contracts/ProductContracts.cs  # the accepted body and its constraints
    Services/ProductService.cs  # business rules
    Domain/Product.cs  # the entity
    Data/CatalogDbContext.cs  # EF Core model
    Data/Migrations/  # the table, constraints and indexes (EF Core)
  tests/Catalog.Tests/  # API, contract and health tests (xUnit)
```

```tree tech="laravel" title="services/catalog (main files)"
services/catalog/
  routes/api.php  # the endpoints and their scopes
  app/Http/Controllers/ProductController.php  # HTTP
  app/Http/Requests/ProductRequest.php  # the accepted body and its rules
  app/Services/ProductService.php  # business rules
  app/Models/Product.php  # the Eloquent model
  database/migrations/2026_01_01_000001_create_products_table.php  # the table, constraints and indexes
  tests/Feature/  # API and health tests (PHPUnit)
```

```tree tech="fastapi" title="services/catalog (main files)"
services/catalog/
  app/main.py  # the PSO application and its routers
  app/routers/products.py  # HTTP and scopes
  app/schemas/product.py  # the accepted body and its constraints (Pydantic)
  app/services/product_service.py  # business rules
  app/models/product.py  # the SQLAlchemy model
  migrations/versions/  # 0001 the PSO outbox, 0002 the products table (Alembic)
  tests/  # API, schema and health tests (pytest)
```

```tree tech="django" title="services/catalog (main files)"
services/catalog/
  config/settings.py  # Django settings, PSO configured from the environment
  products/views.py  # HTTP and scopes (Django REST framework)
  products/serializers.py  # the accepted body and its constraints
  products/services.py  # business rules
  products/models.py  # the model
  products/migrations/0001_initial.py  # the table, constraints and indexes
  products/tests/  # API and rule tests (pytest-django)
```

## 3. Read the code of one request

Follow `POST /products` from the outside in. First the orchestrator. `ROUTES.pso.ts` decides which URLs exist and who may call them;
nothing that is not listed here is reachable:

```ts title="orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts (excerpt)"
export default defineRoutes({
  routes: [
    { method: "GET", path: "/products/options", controller: ProductController, action: "options", security: { public: true } },
    { method: "POST", path: "/products", controller: ProductController, action: "create",
      security: { guard: "jwt", scopes: ["products:write"] },
      metadata: { services: ["catalog"] },
      responses: { 201: "ProductResponse", 400: "problem", 409: "problem" } },
    // ... GET, PUT and DELETE are declared the same way
  ],
});
```

Read it field by field:

- `security: { guard: "jwt", scopes: ["products:write"] }`: the caller must send a valid token that holds `products:write`. Without a
  token the answer is `401`, with a token that lacks the scope `403`. Both are decided here, before any of your code runs.
- `security: { public: true }`: the only route without a token. A route has to say so explicitly; there is no "open by default".
- `metadata: { services: ["catalog"] }`: the only service this action may call. The HTTP client refuses any other.
- `responses`: what the route may answer. `pso validate` checks it against the contract, and Studio uses it to build requests.

The provider then calls `catalog` by its workspace name. There is no URL in the code: the address, the prefix `/catalog` and the TLS
material come from the declarations.

```ts title="orchestrators/gateway/src/modules/products/providers/product.provider.ts (excerpt)"
create(body: ProductWrite): Promise<ProductRecord> {
  return translate(this.client.post<ProductRecord>(PRODUCT_SERVICE, "/products", body, { credentials: "caller" }));
}
```

`credentials: "caller"` forwards the caller's own token, so `catalog` checks the same user again. Now the service. Each framework says
the same thing in its own way:

```java tech="spring" title="services/catalog/src/main/java/com/pso/catalog/application/rest/ProductController.java"
@RestController
@RequestMapping("/products")
@RequiredArgsConstructor
public class ProductController {

    private final ProductService service;

    @PostMapping
    @PreAuthorize("hasAuthority('SCOPE_products:write')")
    public ResponseEntity<ProductResponse> create(@Valid @RequestBody CreateProductRequest request) {
        ProductResponse created = service.create(request);
        URI location = ServletUriComponentsBuilder.fromCurrentRequestUri().path("/{id}").buildAndExpand(created.id()).toUri();
        return ResponseEntity.created(location).body(created);
    }

    @GetMapping
    @PreAuthorize("hasAuthority('SCOPE_products:read')")
    public PageResponse<ProductResponse> list(
            @RequestParam(required = false) String sku,
            @RequestParam(required = false) String name,
            @RequestParam(required = false) Boolean active,
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "20") int size,
            @RequestParam(required = false) String sort) {
        return service.list(sku, name, active, page, size, sort);
    }

    // find, update and delete follow the same pattern
}
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Controllers/ProductsController.cs"
[ApiController]
[Route("products")]
public sealed class ProductsController(ProductService service) : ControllerBase
{
    [HttpPost]
    [RequireScopes("products:write")]
    public async Task<ActionResult<ProductResponse>> Create(ProductRequest request, CancellationToken ct)
    {
        var created = await service.CreateAsync(request, ct);
        return Created($"{Request.PathBase}{Request.Path}/{created.Id}", created);
    }

    [HttpGet]
    [RequireScopes("products:read")]
    public Task<PageResponse<ProductResponse>> List([FromQuery] string? sku, [FromQuery] string? name, [FromQuery] bool? active,
        [FromQuery] int page = 0, [FromQuery] int size = 20, [FromQuery] string? sort = null, CancellationToken ct = default) =>
        service.ListAsync(sku, name, active, page, size, sort, ct);

    // Find, Update and Delete follow the same pattern
}
```

```php tech="laravel" title="services/catalog/routes/api.php and app/Http/Controllers/ProductController.php"
// routes/api.php: every route needs a valid token (pso.auth, deny by default); the scopes are middleware on each group
Route::middleware('pso.scopes:products:read')->group(function (): void {
    Route::get('products', [ProductController::class, 'index']);
    Route::get('products/{product}', [ProductController::class, 'show'])->whereUuid('product');
});
Route::middleware('pso.scopes:products:write')->group(function (): void {
    Route::post('products', [ProductController::class, 'store']);
    Route::put('products/{product}', [ProductController::class, 'update'])->whereUuid('product');
    Route::delete('products/{product}', [ProductController::class, 'destroy'])->whereUuid('product');
});

// app/Http/Controllers/ProductController.php: ProductRequest has validated the body before store() runs
public function store(ProductRequest $request): JsonResponse
{
    $p = $this->service->create($request->validated());
    return (new ProductResource($p))->response()->setStatusCode(201)->header('Location', '/' . $request->path() . '/' . $p->id);
}
```

```python tech="fastapi" title="services/catalog/app/routers/products.py"
router = APIRouter(prefix="/products", tags=["products"])


def service(s: AsyncSession = Depends(session)) -> ProductService:
    return ProductService(s)


@router.post("", status_code=status.HTTP_201_CREATED, response_model_by_alias=True, dependencies=[Depends(require("products:write"))])
async def create(body: ProductRequest, request: Request, response: Response, svc: ProductService = Depends(service)) -> ProductResponse:
    created = await svc.create(body)
    response.headers["Location"] = f"{request.url.path}/{created.id}"
    return created


@router.get("", response_model_by_alias=True, dependencies=[Depends(require("products:read"))])
async def list_products(sku: str | None = None, name: str | None = None, active: bool | None = None, page: int = Query(0), size: int = Query(20),
                        sort: str | None = None, svc: ProductService = Depends(service)) -> PageResponse:
    return await svc.list(sku, name, active, page, size, sort)

# find, update and delete follow the same pattern
```

```python tech="django" title="services/catalog/products/views.py"
class ProductViewSet(viewsets.ViewSet):
    lookup_value_regex = "[0-9a-fA-F-]{36}"

    def get_permissions(self):  # type: ignore[no-untyped-def]
        scope = "products:read" if self.action in ("list", "retrieve") else "products:write"
        return [require(scope)()]

    def create(self, request: Request) -> Response:
        s = ProductSerializer(data=request.data)
        s.is_valid(raise_exception=True)
        p = services.create(s.validated_data)
        return Response(ProductSerializer(p).data, status=status.HTTP_201_CREATED, headers={"Location": f"{request.path}/{p.id}"})

    # list, retrieve, update and destroy follow the same pattern
```

The five services do the same four things. Only the place where each one is written changes:

| What | Spring Boot | ASP.NET Core | Laravel | FastAPI | Django |
|---|---|---|---|---|---|
| a token is required | the PSO security starter, for every endpoint | `Pso.AspNetCore`, for every endpoint | the `pso.auth` middleware, for every route | the PSO application, for every route | the PSO middleware, for every view |
| the scope of one endpoint | `@PreAuthorize` | `[RequireScopes]` | `pso.scopes:` middleware | `Depends(require(...))` | `get_permissions` with `require` |
| the body is validated | `@Valid` on the request record | the `[ApiController]` model validation | the `ProductRequest` form request | the Pydantic `ProductRequest` | the serializer's `is_valid` |
| the answer to a new product | `201` with `Location` | `201` with `Location` | `201` with `Location` | `201` with `Location` | `201` with `Location` |

A request with an invalid body never reaches the business rules, and a failed check is always an RFC 9457 problem with a stable
`code`. The `products:write` scope is checked twice, by the orchestrator and by the service: a service never trusts that the caller
went through the orchestrator.

## 4. Check it without running anything

```bash
pso validate
pso routes:list
pso routes:inspect /products
```

`validate` reads every project and checks the structure, the routes, their security and the contracts. `routes:list` shows the public
API, and `routes:inspect` one route from end to end: where it is declared, who may call it, and the code in `catalog` that serves it.

```text tech="spring" evidence="verified"
$ pso validate
catalog: 12 resource(s), digest f4307ea2aac8
gateway: 12 resource(s), digest e010c0bcf740
OK

$ pso routes:list
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public

$ pso routes:inspect /products
GET /products  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/src/main/java/com/pso/catalog/application/rest/ProductController.java
```

```text tech="dotnet" evidence="verified"
$ pso validate
catalog: 8 resource(s), digest 36cb9d389065
gateway: 12 resource(s), digest e010c0bcf740
OK

$ pso routes:list
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public

$ pso routes:inspect /products
GET /products  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/src/Catalog/Controllers/ProductsController.cs
```

```text tech="laravel" evidence="verified"
$ pso validate
catalog: 9 resource(s), digest 260cdf9a2fed
gateway: 12 resource(s), digest e010c0bcf740
OK

$ pso routes:list
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public

$ pso routes:inspect /products
GET /products  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/routes/api.php, services/catalog/app/Http/Controllers/ProductController.php
```

```text tech="fastapi" evidence="verified"
$ pso validate
catalog: 7 resource(s), digest 5a7bb7e47740
gateway: 12 resource(s), digest e010c0bcf740
OK

$ pso routes:list
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public

$ pso routes:inspect /products
GET /products  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/app/routers/products.py
```

```text tech="django" evidence="verified"
$ pso validate
catalog: 6 resource(s), digest efb9973c60ce
gateway: 12 resource(s), digest e010c0bcf740
OK

$ pso routes:list
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public

$ pso routes:inspect /products
GET /products  ->  catalog:8081
access:   guard jwt, scopes products:read
defined:  orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/products/contracts/product.contract.ts)
handlers: services/catalog/products/urls.py, services/catalog/products/views.py
```

The number of resources differs because each framework splits the same API into a different number of files. The public API does
not: the orchestrator's routes are identical for every backend.

Studio shows the same declaration as a table (`pso studio`, **Routes**): method, path, controller action, guard, scopes and target.

![PSO Studio Routes page listing the six product routes with their controller action, jwt guard, required scope and the active status; GET /products/options is public](@/assets/screenshots/tutorial-routes.png)

*PSO Studio, Routes page, for the generated workspace. Five routes need a token with a scope; `GET /products/options` is public.*

## 5. Start everything

```bash
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
pso docker:up --vendor
```

`infra:init` writes `pso.infra.json`, the declaration of the local environment: Docker, Keycloak and two development users. `ana` gets
every scope the routes declare; `bob` only `products:read`. No password is written in it.

`docker:up` then provisions what the declaration needs: a certificate authority and a certificate for each container, the Keycloak
realm with the two users, a generated database password (kept in `.infra/`, never in your source), and the environment of each
project. It builds the images, starts the containers in dependency order (`catalog-db`, `idp`, `catalog`, `gateway`, `edge`) and
waits until each one reports healthy. `--vendor` copies the PSO packages the image builds need into the projects; later starts without
a rebuild do not need it.

```text evidence="verified"
provisioned 17 infrastructure resource(s) of "local" first (pso infra:apply)
starting 5 container(s) of "local" in dependency order: catalog-db -> idp -> catalog -> gateway -> edge
```

The first start takes several minutes: it downloads the base images and builds `catalog` and `gateway`. Later starts take seconds.

Open Studio in another terminal (`pso studio`). The Overview reads each container's own health check, and the topology shows what
runs:

![PSO Studio Overview with two of two services healthy, six active routes, the catalog and gateway containers reported healthy by their Docker health checks, and the service topology](@/assets/screenshots/tutorial-overview-running.png)

*PSO Studio, Overview page, after `pso docker:up`. Captured with a FastAPI `catalog`; the page is the same for every backend, only the runtime under the service name changes.*

**Containers** lists the five containers in the order they started, with their health; select one to read its log:

![PSO Studio Containers page with catalog-db, idp, catalog, gateway and edge running and healthy, in dependency order; only the edge publishes a port, 127.0.0.1:8443](@/assets/screenshots/tutorial-containers.png)

*PSO Studio, Containers page. Only the edge publishes a port on your machine (`127.0.0.1:8443`); the services are reachable only through it.*

## 6. Call the API

Get a real token for each development user from Keycloak, then send requests to the public host. In PowerShell:

```powershell
$ANA = pso infra:token --user ana
$BOB = pso infra:token --user bob
$API = "https://api.pso.localhost:8443"
$CA = ".infra/ca/local/ca.crt"
curl.exe --ssl-no-revoke --cacert $CA "$API/products"
curl.exe --ssl-no-revoke --cacert $CA -H "authorization: Bearer $BOB" -H "content-type: application/json" `
  -d '{"sku":"KB-100","name":"Keyboard KB-100","price":"49.90","active":true}' "$API/products"
curl.exe --ssl-no-revoke --cacert $CA -H "authorization: Bearer $ANA" -H "content-type: application/json" `
  -d '{"sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true}' "$API/products"
curl.exe --ssl-no-revoke --cacert $CA -H "authorization: Bearer $ANA" -H "content-type: application/json" `
  -d '{"sku":"k b","name":"","price":"-1"}' "$API/products"
```

On macOS or Linux, in bash:

```bash
ANA=$(pso infra:token --user ana); BOB=$(pso infra:token --user bob)
API=https://api.pso.localhost:8443; CA=.infra/ca/local/ca.crt
curl --cacert $CA "$API/products"
curl --cacert $CA -H "authorization: Bearer $BOB" -H "content-type: application/json" \
  -d '{"sku":"KB-100","name":"Keyboard KB-100","price":"49.90","active":true}' "$API/products"
curl --cacert $CA -H "authorization: Bearer $ANA" -H "content-type: application/json" \
  -d '{"sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true}' "$API/products"
curl --cacert $CA -H "authorization: Bearer $ANA" -H "content-type: application/json" \
  -d '{"sku":"k b","name":"","price":"-1"}' "$API/products"
```

`--cacert` makes curl trust the certificate authority of your local environment, so TLS is verified, not switched off. On Windows,
`curl.exe` uses the system's TLS library, which also asks the authority whether the certificate was revoked; a local authority
publishes no revocation list, so the check cannot be answered and curl refuses the connection ("the revocation status is unknown").
`--ssl-no-revoke` skips only that question.

The first two requests never reach `catalog`. The orchestrator answers them, with the same body whatever your backend is:

```http evidence="verified"
# GET /products without a token
401 Unauthorized

{"type":"urn:pso:problem:auth-unauthorized","title":"Authentication required","status":401,"detail":"Valid credentials are required to access this resource.","code":"PSO_AUTH_UNAUTHORIZED","error":"unauthorized","instance":"/products","correlationId":"b60ed15d-3c5e-4b67-97a8-02bd29aded1d"}

# POST /products as bob (products:read only)
403 Forbidden

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products","correlationId":"b7db228a-fbfc-48d1-9a3e-ea015f07802c"}
```

The body never says which check failed: that would help an attacker. The orchestrator's log does, under the same `correlationId`
(`pso docker:logs gateway`):

```log evidence="verified"
gateway-1  | {"ts":"2026-12-20T20:14:09.808Z","level":"warn","msg":"authentication failed","component":"security","reason":"missing_header","route":"GET /products"}
gateway-1  | {"ts":"2026-12-20T20:14:10.223Z","level":"warn","msg":"authorization denied","component":"security","missing":"scope:products:write","route":"POST /products","correlationId":"b7db228a-fbfc-48d1-9a3e-ea015f07802c"}
```

The last two requests reach `catalog`, and your backend answers them. These are the answers of a real run of each backend:

```http tech="spring" evidence="verified"
# POST /products as ana
201 Created
Location: /products/2da9adb4-571d-488e-8dfb-d8c399b6851d

{"id":"2da9adb4-571d-488e-8dfb-d8c399b6851d","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:14:11.246846Z","updatedAt":"2026-12-20T20:14:11.246872Z"}

# POST /products as ana, with an invalid body
400 Bad Request

{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The request is not valid; see the errors member.","code":"PSO_VALIDATION_FAILED","error":"validation_failed","instance":"/products","correlationId":"613cf7c7-1db2-4607-8c3c-610b9f708e87","errors":[{"field":"sku","message":"must contain only upper-case letters, digits and inner hyphens (for example KB-100)"},{"field":"name","message":"must have at least 1 character"},{"field":"price","message":"must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")"}]}
```

```http tech="dotnet" evidence="verified"
# POST /products as ana
201 Created
Location: /products/0271e05c-805f-495b-b31f-5cde6b5815a4

{"id":"0271e05c-805f-495b-b31f-5cde6b5815a4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:21:25.4959378Z","updatedAt":"2026-12-20T20:21:25.4959378Z"}

# POST /products as ana, with an invalid body
400 Bad Request

{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The request is not valid; see the errors member.","code":"PSO_VALIDATION_FAILED","error":"validation_failed","instance":"/products","correlationId":"d3d6a1bf-9495-4b39-8001-b4737309ddc9","errors":[{"field":"sku","message":"must contain only upper-case letters, digits and inner hyphens (for example KB-100)"},{"field":"name","message":"must have at least 1 character"},{"field":"price","message":"must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")"}]}
```

```http tech="laravel" evidence="verified"
# POST /products as ana
201 Created
Location: /products/01a2951a-14b2-79fb-b051-11176933f2f4

{"id":"01a2951a-14b2-79fb-b051-11176933f2f4","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:17:24.000Z","updatedAt":"2026-12-20T20:17:24.000Z"}

# POST /products as ana, with an invalid body
400 Bad Request

{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The request is not valid; see the errors member.","code":"PSO_VALIDATION_FAILED","error":"validation_failed","instance":"/products","correlationId":"8c1e0aea-cf62-4c56-b212-e4e4fc444915","errors":[{"field":"sku","message":"must contain only upper-case letters, digits and inner hyphens (for example KB-100)"},{"field":"name","message":"must have at least 1 character"},{"field":"price","message":"must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")"}]}
```

```http tech="fastapi" evidence="verified"
# POST /products as ana
201 Created
Location: /products/087713c7-3b66-4472-8e8c-680752522596

{"id":"087713c7-3b66-4472-8e8c-680752522596","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:12:24.871Z","updatedAt":"2026-12-20T20:12:24.871Z"}

# POST /products as ana, with an invalid body
400 Bad Request

{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The request is not valid; see the errors member.","code":"PSO_VALIDATION_FAILED","error":"validation_failed","instance":"/products","correlationId":"7248f68d-e55d-4c04-9200-1ab7c43eba94","errors":[{"field":"sku","message":"must contain only upper-case letters, digits and inner hyphens (for example KB-100)"},{"field":"name","message":"must have at least 1 character"},{"field":"price","message":"must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")"}]}
```

```http tech="django" evidence="verified"
# POST /products as ana
201 Created
Location: /products/ed272831-8680-4536-a36a-81e6986515fd

{"id":"ed272831-8680-4536-a36a-81e6986515fd","sku":"KB-100","name":"Keyboard KB-100","description":"Mechanical, 87 keys","price":"49.90","active":true,"createdAt":"2026-12-20T20:19:10.660084Z","updatedAt":"2026-12-20T20:19:10.660123Z"}

# POST /products as ana, with an invalid body
400 Bad Request

{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The request is not valid; see the errors member.","code":"PSO_VALIDATION_FAILED","error":"validation_failed","instance":"/products","correlationId":"4a95c088-ab7e-48ca-90da-94cbd8073647","errors":[{"field":"sku","message":"must contain only upper-case letters, digits and inner hyphens (for example KB-100)"},{"field":"name","message":"must have at least 1 character"},{"field":"price","message":"must be a decimal number with at most 10 integer and 2 fraction digits, as a string (for example \"12.50\")"}]}
```

The answers are the same in every backend, field for field: the same JSON names, the price as a decimal string, timestamps in UTC (their precision follows the database driver),
and the same problem with the same `code` and one entry per invalid field. That is the reference CRUD's contract; the orchestrator,
Studio and your frontend rely on it, not on the backend behind it.

In Studio (`pso studio`, API Client, **Reference requests**) the same requests are ready to send with a development user. Studio's
server obtains the token and never shows it.

![PSO Studio API Client response panel: 201 Created in 298 ms, TLS 1.3 verified, the URL https://api.pso.localhost:8443/products and the created product as formatted JSON](@/assets/screenshots/tutorial-api-client-201.png)

*PSO Studio, API Client: `POST /products` through the edge as `ana`. The answer is the one curl receives: `201 Created` and the product, with TLS verified against the workspace's certificate authority.*

## 7. A second resource

```bash tech="spring"
pso make:crud order --service catalog --orchestrator
pso validate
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

`make:crud ... --orchestrator` writes the orchestrator side of `order` for every backend: the module, its routes with the scopes
`orders:read` and `orders:write`, the provider bound to `catalog`, tests and a request collection.

For a Spring Boot service, `make:crud` also writes the service side: entity, Flyway migration (`V2__create_orders.sql`), repository,
service, controller and tests, like the products ones. Describe the columns with `--fields` ([generators](/concepts/structure/generators)).

For ASP.NET Core, Laravel, FastAPI and Django there is no service-side `make:crud` yet. `make:controller` writes the endpoint with its
scopes already declared (`Controllers/OrdersController.cs`, `app/Http/Controllers/OrdersController.php`, `app/routers/orders.py` or
`products/views_orders.py`). Add the `Order` model next to `Product`, following the products files, which are the full example; then
`pso make:migration create-orders --service catalog` creates the next migration with the framework's own tool (EF Core, a Laravel
migration, an Alembic revision or `makemigrations`), from the model you added.

## What can go wrong

| What you see | Why | What to do |
|---|---|---|
| `curl: (60) schannel: the revocation status is unknown` | Windows `curl.exe` asks the local authority for a revocation list it does not publish | add `--ssl-no-revoke` |
| every `/products` request answers `502` | the module is bound to a service that does not exist (`pso validate` warns `PSO_CRUD_UNBOUND`) | `pso crud:bind products --to catalog` |
| `docker:up` reports a port in use | another process listens there; the message names it | stop it, or change the port in the declaration |
| a request returns `404` | the path is not declared | compare it with `pso routes:list` |
| `docker:up` says an image "was not built by this workspace" | another workspace with the same name built it | nothing: it is built again for this workspace |
| Maven cannot resolve `com.pso` artifacts (Spring Boot) | the PSO Java artifacts are not in your local repository | `pso java:install` |

More in [first-run troubleshooting](/getting-started/troubleshooting).

## Variations

- `--template empty` on `create service` or `create orchestrator`: the same foundations without the products example. An empty
  service still builds and passes `pso test`; it starts with a health test.
- Create the orchestrator first: its `products` module still starts, `pso validate` warns `PSO_CRUD_UNBOUND`, and `pso create service`
  binds it when the service exists.
- `pso infra:init --identity pso-dev`: a small development key server signs the tokens instead of Keycloak ([identity providers](/operations/engine/contract)).

## Clean up

```bash
pso docker:down
```

stops and removes the containers and keeps the database. `pso docker:down --volumes --yes` deletes the database too.
