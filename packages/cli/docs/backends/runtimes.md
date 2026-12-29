---
title: Backend runtimes
description: Spring Boot stays the default; ASP.NET Core, Laravel, FastAPI and Django services (and, experimentally, Rust and NestJS) are created, built, tested, run and deployed by the same CLI, each with its ecosystem's own tools and practices, behind the same PSO security, observability and messaging contracts.
order: 50
status: implemented
keywords: [runtime, spring boot, dotnet, asp.net core, laravel, php, fastapi, django, python, rust, nestjs, experimental, toolchain, sdk, nuget, composer, uv, cargo, npm]
related: [backends/spring/project-structure, backends/spring/persistence, dispatch/overview, reference/environment-variables]
---
> [!STATUS]
> **Implemented and verified (0.3.0).** Each runtime is created, built and tested through the CLI. A heterogeneous Docker stack (edge, Node orchestrator, the four native services with mutual TLS, PostgreSQL, the development identity provider) passed its end-to-end checks, and Dispatch interoperability was checked between Node, Spring Boot, ASP.NET Core, Laravel, FastAPI and Django on Redis, RabbitMQ and Kafka (every producer to every consumer, plus refused forged publishers). The same five runtimes ran behind Keycloak and PSO Edge with the Angular and Vue shells in real Chrome, and were deployed to an isolated Linux host over SSH with mutual TLS, verification and rollback.

A workspace can mix runtimes. The **orchestrator is always the Node orchestrator**, and **Spring Boot is the default** for services: `--runtime` is optional and a workspace created with 0.2 keeps working unchanged.

```bash
pso create service orders                      # Spring Boot (default)
pso create service billing --runtime dotnet    # ASP.NET Core (.NET 10 LTS)
pso create service inventory --runtime laravel # Laravel 13 on PHP 8.4
pso create service intelligence --runtime fastapi
pso create service reports --runtime django    # Django 5.2 LTS + Django REST framework
pso create service catalog --runtime rust --experimental  # PSO for Rust (experimental)
pso create service offers --runtime nestjs --experimental # NestJS on Node.js 24 (experimental)
```

An unknown runtime is refused before any file is written. The runtime is recorded in `pso.workspace.json`, so `pso build`, `pso test`, `pso dev`, the `make:*` generators, Docker and the infrastructure commands find it on their own.

## What each runtime is built with

Each runtime has its own group under Backends: configuration, database, security, calls to other services, events and testing, written for that runtime. The name in the first column opens its overview.

| Runtime | Framework | Packages and lock | Data | Tests | Production server |
|---|---|---|---|---|---|
| [`spring-boot`](/backends/spring/overview) | Spring Boot (Java 21+) | Maven | JPA / Flyway | JUnit | the Spring Boot jar |
| [`dotnet`](/backends/dotnet/overview) | ASP.NET Core, .NET 10 LTS | NuGet, central package management, `packages.lock.json` | EF Core + migrations (Npgsql) | xUnit v3 | Kestrel, non-root |
| [`laravel`](/backends/laravel/overview) | Laravel 13, PHP 8.4 | Composer, `composer.lock` | Eloquent + migrations | PHPUnit | FrankenPHP, non-root |
| [`fastapi`](/backends/fastapi/overview) | FastAPI, Python 3.13 | `pyproject.toml` + `uv.lock` | SQLAlchemy 2 + Alembic | pytest | Uvicorn, non-root |
| [`django`](/backends/django/overview) | Django 5.2 LTS + DRF | `pyproject.toml` + `uv.lock` | Django ORM + migrations | pytest-django | Gunicorn, non-root |
| [`rust`](/backends/rust/overview) (experimental) | PSO for Rust, Rust 1.100 on Tokio | Cargo, `Cargo.lock` | SQL in repository modules + SQL migrations (PSO's own PostgreSQL driver) | `cargo test` + `pso-testing` | the release binary, non-root |
| [`nestjs`](/backends/nestjs/overview) (experimental) | NestJS 12 on Node.js 24 | npm, `package-lock.json`, PSO packages in `vendor/pso` | TypeORM repositories + SQL migrations | `node --test` | Node.js, non-root |

### The experimental runtimes

`rust` and `nestjs` are **experimental**. `pso create service <name> --runtime rust` is refused until `--experimental` is added, and `--experimental` on a runtime that is not experimental is refused too, so the flag always means the same thing. Neither is in the backend selector at the top of the docs, and the examples that follow that selector do not include them.

The Rust runtime is built on PSO's own crates. Its only third-party crates are Tokio, ring, rustls and tokio-rustls, and PSO never writes its own cryptography or TLS. It follows the same contracts as the other runtimes for security, problems, configuration, logs, tracing with OTLP export, health, migrations, calls to other services and PSO Dispatch over Redis Streams, RabbitMQ and Kafka (with the transactional outbox). What it does not have yet is refused with a message, never imitated ([its limits](/backends/rust/overview#limits-and-what-goes-wrong)).

The NestJS runtime runs NestJS on the packages of the Node orchestrator: the same token validation, DTO rules, problems, limits and policy for calls to other services, in the folders of an orchestrator module. The orchestrator itself stays `@pso/http`. PSO Dispatch, PSO Channels and the export over OTLP do not exist in it; their commands and settings say so ([its limits](/backends/nestjs/overview#limits-and-what-goes-wrong)).

Every direct dependency is pinned to an exact version and the full resolution is locked. No floating versions are generated. Each runtime gets the same reference Product CRUD as the Spring template, with the same API, the same Problem Details and the same scopes, so a client cannot tell them apart.

## The same endpoint in each runtime

The reference CRUD is generated in every runtime with the conventions of its framework. Two operations of it, as generated, show where
the route, the scope and the business service sit. The examples follow the backend chosen at the top of the page.

```java tech="spring" title="application/rest/ProductController.java"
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
}
```

```csharp tech="dotnet" title="src/Billing/Controllers/ProductsController.cs"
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

    [HttpGet("{id:guid}")]
    [RequireScopes("products:read")]
    public Task<ProductResponse> Find(Guid id, CancellationToken ct) => service.FindAsync(id, ct);
}
```

```php tech="laravel" title="routes/api.php and app/Http/Controllers/ProductController.php"
Route::middleware('pso.scopes:products:write')->group(function (): void {
    Route::post('products', [ProductController::class, 'store']);
});

class ProductController
{
    public function __construct(private readonly ProductService $service)
    {
    }

    public function store(ProductRequest $request): JsonResponse
    {
        $p = $this->service->create($request->validated());
        return (new ProductResource($p))->response()->setStatusCode(201)->header('Location', '/' . $request->path() . '/' . $p->id);
    }
}
```

```python tech="fastapi" title="app/routers/products.py"
router = APIRouter(prefix="/products", tags=["products"])


@router.post("", status_code=status.HTTP_201_CREATED, response_model_by_alias=True, dependencies=[Depends(require("products:write"))])
async def create(body: ProductRequest, request: Request, response: Response, svc: ProductService = Depends(service)) -> ProductResponse:
    created = await svc.create(body)
    response.headers["Location"] = f"{request.url.path}/{created.id}"
    return created


@router.get("/{product_id}", response_model_by_alias=True, dependencies=[Depends(require("products:read"))])
async def find(product_id: uuid.UUID, svc: ProductService = Depends(service)) -> ProductResponse:
    return await svc.find(product_id)
```

```python tech="django" title="products/views.py"
class ProductViewSet(viewsets.ViewSet):
    lookup_value_regex = "[0-9a-fA-F-]{36}"

    def get_permissions(self):
        scope = "products:read" if self.action in ("list", "retrieve") else "products:write"
        return [require(scope)()]

    def create(self, request: Request) -> Response:
        s = ProductSerializer(data=request.data)
        s.is_valid(raise_exception=True)
        p = services.create(s.validated_data)
        return Response(ProductSerializer(p).data, status=status.HTTP_201_CREATED, headers={"Location": f"{request.path}/{p.id}"})
```

### Validation

The request body is validated by the framework's own mechanism before the business service runs; a violation is a `400` problem that
lists each field, with the same messages in every runtime.

```java tech="spring" title="application/dto/request/CreateProductRequest.java"
public record CreateProductRequest(
        @NotBlank @Size(min = 3, max = 64) @Pattern(regexp = "^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$", message = "must contain only upper-case letters, digits and inner hyphens (for example KB-100)") String sku,
        @NotBlank @Size(min = 1, max = 120) String name,
        @Size(max = 2000) String description,
        @NotNull @Digits(integer = 10, fraction = 2) @DecimalMin("0.00") @DecimalMax("9999999999.99") BigDecimal price,
        Boolean active) {
}
```

```csharp tech="dotnet" title="src/Billing/Contracts/ProductContracts.cs"
public sealed record ProductRequest(
    [Required, StringLength(64, MinimumLength = 3), RegularExpression("^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$", ErrorMessage = "must contain only upper-case letters, digits and inner hyphens (for example KB-100)")] string Sku,
    [Required, StringLength(120, MinimumLength = 1)] string Name,
    [StringLength(2000)] string? Description,
    [Required, Range(typeof(decimal), "0.00", "9999999999.99", ParseLimitsInInvariantCulture = true)][property: JsonNumberHandling(JsonNumberHandling.AllowReadingFromString)] decimal? Price,
    bool? Active);
```

```php tech="laravel" title="app/Http/Requests/ProductRequest.php"
class ProductRequest extends FormRequest
{
    public function rules(): array
    {
        return [
            'sku' => ['required', 'string', 'min:3', 'max:64', 'regex:/^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$/D'],
            'name' => ['required', 'string', 'min:1', 'max:120'],
            'description' => ['nullable', 'string', 'max:2000'],
            'price' => ['required', 'decimal:0,2', 'gte:0', 'lte:9999999999.99'],
            'active' => ['sometimes', 'boolean'],
        ];
    }
}
```

```python tech="fastapi" title="app/schemas/product.py"
Sku = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=64, pattern=r"^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$")]
Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


class ProductRequest(BaseModel):
    """The body of POST /products and PUT /products/{id}."""

    model_config = ConfigDict(extra="forbid")
    sku: Sku
    name: Name
    description: Annotated[str | None, StringConstraints(strip_whitespace=True, max_length=2000)] = None
    price: Money
    active: bool | None = None
```

```python tech="django" title="products/serializers.py"
class ProductSerializer(serializers.ModelSerializer):
    sku = serializers.RegexField(r"^[A-Z0-9][A-Z0-9-]*[A-Z0-9]\Z", min_length=3, max_length=64, trim_whitespace=True,
                                 error_messages={"invalid": "must contain only upper-case letters, digits and inner hyphens (for example KB-100)"})
    name = serializers.CharField(min_length=1, max_length=120, trim_whitespace=True)
    description = serializers.CharField(max_length=2000, required=False, allow_null=True, trim_whitespace=True)
    price = serializers.DecimalField(max_digits=12, decimal_places=2, min_value=Decimal("0.00"), max_value=Decimal("9999999999.99"), coerce_to_string=True)
    active = serializers.BooleanField(required=False, default=True)
```

### Migrations

Each runtime keeps its schema changes where its own migration tool expects them; the first migration creates the products table (and, where the runtime keeps it in the service's own migrations, the `pso_outbox` table).

```tree tech="spring" title="services/catalog"
src/main/resources/db/migration/
  V1__create_products.sql   # generated: Flyway, applied at start-up
```

```tree tech="dotnet" title="services/billing"
src/Billing/Data/Migrations/
  20260101000000_InitialCreate.cs   # generated: EF Core migration
  BillingDbContextModelSnapshot.cs   # generated: the model EF Core compares the next migration with
```

```tree tech="laravel" title="services/inventory"
database/migrations/
  2026_01_01_000001_create_products_table.php   # generated: Laravel migration
```

```tree tech="fastapi" title="services/intelligence"
migrations/
  env.py   # generated: Alembic environment
  versions/
    0001_create_pso_outbox.py   # generated: the pso_outbox table (every template)
    0002_create_products.py   # generated: the products table
```

```tree tech="django" title="services/reports"
products/migrations/
  0001_initial.py   # generated: Django migration of the products app
```

`pso make:migration <name> --service <service>` adds the next migration with the runtime's own tool, installed or in the pinned toolchain image ([below](#tools-installed-or-the-pinned-toolchain-image)), and lists the files it created. `--dry-run` shows what it would do and writes nothing.

| Runtime | What `pso make:migration add-notes` does |
|---|---|
| Spring Boot | writes the next Flyway file, `src/main/resources/db/migration/V<n>__add_notes.sql` |
| ASP.NET Core | runs `dotnet ef migrations add AddNotes --project src/<Project> --output-dir Data/Migrations` |
| Laravel | writes an empty migration, `database/migrations/<yyyy_mm_dd_hhmmss>_add_notes.php` |
| FastAPI | runs `uv run alembic revision -m "add notes" --rev-id=<yyyymmddhhmmss>`: an empty revision you complete |
| Django | runs `uv run python manage.py makemigrations --name add_notes` (`No changes detected` when no model changed) |
| Rust | writes the next SQL file, `migrations/V<n>__add_notes.sql`, applied at the service's next start |
| NestJS | the same: the next SQL file in `migrations/` |

The tool runs with the service's `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX`, so the settings load without a `.env` file.

`--template empty` creates the same project without the reference CRUD: the shared files (the `DbContext` and `Program.cs`, `routes/api.php`, `app/main.py`, `settings.py` and `urls.py`, the `Dockerfile`) do not mention products, every runtime keeps a generated health test, and `pso build` and `pso test` pass on the new service. A .NET service created this way has no migration yet: the first `pso make:migration initial` creates the `pso_outbox` table its `DbContext` declares.

## Tools: installed, or the pinned toolchain image

The CLI uses the ecosystem's own tool (`dotnet`, `php` + `composer`, `uv`, `cargo`, `node` + `npm`) when it is installed and new enough. Otherwise it runs the same command in a pinned toolchain image (Docker), with the project mounted. **PSO never installs a language runtime or changes your system.** Choose explicitly with `--toolchain native|docker` or `PSO_TOOLCHAIN`. `pso doctor` shows, for every runtime, which tools it found and what will be used:

```text evidence="expected"
missing dotnet     not found  (dotnet: .NET SDK (build, test, EF Core migrations), >= 10.0.100 - install: https://dotnet.microsoft.com/download/dotnet/10.0)
ok      => dotnet  toolchain image mcr.microsoft.com/dotnet/sdk:10.0.404-noble  (used by this workspace)
ok      php        8.5.11  (laravel: PHP (artisan, tests), >= 8.3.0)
```

## The PSO SDKs

Generated services consume versioned PSO packages, never copied source: `Pso.AspNetCore`, `Pso.EntityFrameworkCore` and `Pso.Dispatch.*` (NuGet), `pso/laravel` (Composer), `pso-sdk`, `pso-fastapi` and `pso-django` (Python), and the `pso` crates (Rust, vendored as source). They are vendored per service into `.pso/vendor/<ecosystem>` from the development kit that ships with the CLI (`node_modules/@pso/cli/dependency/`, organized as `dotnet/nuget`, `php/composer`, `python/wheels` and `rust/cargo` with a `kit.json` that records the SHA-256 of every package; a copy that does not match is refused). `PSO_SDK_DIR` points at another kit. Every SDK implements the same contracts:

- **Security.** JWT validation with asymmetric algorithms only, exact issuer, audience, required `exp` and `sub`, a JWKS access policy (private addresses refused unless approved, no redirects), scopes from `scope` and `scp`, roles from a configurable claim, deny by default, and access decided before the body is parsed.
- **Transport.** TLS and mutual TLS from `PSO_TLS_*`, and service-to-service clients with bounded retries for idempotent requests (a POST or PATCH only with an `Idempotency-Key` and `PSO_UPSTREAM_<NAME>_RETRY_NON_IDEMPOTENT=true`) and an opt-in circuit breaker.
- **Errors.** RFC 9457 Problem Details with the PSO member order and the shared catalog.
- **Operations.** Redacted JSON logs with correlation ids, rate limiting, health (`/health/live`, `/health/ready`), metrics, graceful shutdown, and secrets read from files (`PSO_SECRET_FILES`).
- **Messaging.** PSO Dispatch: the same envelope, signatures, idempotency, retry and dead letters as everywhere else (see [Dispatch in the native runtimes](/dispatch/native-runtimes)).

The Rust crates implement the security, errors and operations contracts, tracing with their own OTLP exporter, the service-to-service client, and Dispatch over Redis Streams, RabbitMQ and Kafka with the transactional outbox ([Rust Dispatch](/backends/rust/dispatch), [Rust calls to other services](/backends/rust/http-client), [Rust configuration](/backends/rust/configuration#traces-and-log-export)).

A NestJS service does not use this kit. Its PSO packages are the npm ones of the orchestrator plus `@pso/nestjs`, packed into `vendor/pso` and committed with the project.

All of them read the same neutral environment (`PSO_SERVICE_NAME`, `PSO_JWT_*`, `PSO_DB_*`, `PSO_DISPATCH_*` and the rest; see the [environment variables](/reference/environment-variables)).

## Generators

`make:*` follows the runtime. `pso make:controller invoices --service billing` writes a C# controller, a Laravel controller, a FastAPI router, a DRF view set, or a Rust module folder (`src/modules/invoices/routes.rs` and `controller.rs`, declared and added to the route table). In a NestJS service the generators take a module and a name, as in the orchestrator (`pso make:controller invoices --service offers`, [the list](/backends/nestjs/overview#add-a-feature)). A generator that has no meaning in a runtime (a Spring port or adapter, for example) fails **before** any file is written and names the native equivalent. Django applications are created with `pso make:app <name> --service <service>`. `pso make:client <service> --service <native service>` generates a typed client of another service from its contract in each runtime's idiom (C# records, PHP readonly DTOs, Pydantic models for FastAPI, dataclasses for Django, `#[derive(Json)]` types for Rust) on top of the SDK's service client ([generated clients](/backends/service-to-service#generated-clients)).

## Limits and what is not supported

Other backend frameworks are not generated. A service written by hand in any language can still join the workspace as a registered upstream (see service registration). Local `pso dev` reload uses each framework's own development server. Production images are built with `pso docker:build` / `pso docker:up`.
