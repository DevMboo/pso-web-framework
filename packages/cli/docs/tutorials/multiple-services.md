---
title: Connect multiple services
description: Two services with their own databases behind one orchestrator, in any backend (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django); a typed client generated from a contract so one service calls the other by name, its declaration for local processes and containers, and the checks PSO runs before anything starts.
order: 4
keywords: [tutorial, microservices, gateway, service-to-service, make:client, calls, PSO_UPSTREAM, pso.infra.json, spring boot, asp.net core, laravel, fastapi, django]
related: [tutorials/first-application, backends/service-to-service, backends/service-registration, operations/engine/contract, orchestrator/connections/upstream-clients, backends/spring/http-client]
---

In this tutorial you split an application into two services that each own their data: `catalog` owns products and `orders` owns
orders. The public API stays in one place, the orchestrator; `orders` also asks `catalog` about a product directly, by name, through
a typed client that PSO generates from a contract. It builds on [your first application](/tutorials/first-application); read that one
first if you have not.

Pick your backend with the selector at the top of the page. Both services use it here, but nothing requires that: each service of a
workspace has its own runtime, and a Laravel `orders` can call a Spring Boot `catalog` the same way.

```architecture title="What you will build"
client (client) # curl, Studio or your frontend
  edge, nginx, :8443 (orchestrator) # TLS, api.pso.localhost
    gateway, Node + TypeScript, :3000 (orchestrator) # the public API: /products and /orders
      catalog, :8081 (service) # products
        catalog-db, PostgreSQL (database) # only catalog reads it
      orders, :8082 (service) # orders; calls catalog by name for a product
        orders-db, PostgreSQL (database) # only orders reads it
```

```flow title="Who calls whom"
[public] client -> gateway # every public request
[routes] gateway -> catalog # /products
[routes] gateway -> orders # /orders
[direct call] orders -> catalog # GET /catalog/products/{id}, typed client, TLS, by name
```

| Checkpoint | What you should know before moving on |
|---|---|
| After step 2 | the orchestrator has a module per service, and `pso routes:list` shows which service answers each route |
| After step 4 | `orders` has a typed `CatalogClient`, generated from a contract, that knows `catalog` only by name |
| After step 5 | the name `catalog` resolves to an address and a TLS setting in each place `orders` runs |
| After step 6 | `pso docker:plan` and `pso docker:inspect orders` show what the containers will get, before anything starts |

## Before you start

The tools are the same as in the [first application](/tutorials/first-application#before-you-start): Node.js 24, Docker and the CLI.
A backend tool that is missing runs in its pinned toolchain image.

Create a second service only when it owns a separate responsibility or data boundary. Two services that share a database are one
service with two deployments: every schema change has to be released in both.

## 1. Create the workspace and both services

```bash tech="spring"
pso create workspace shop
cd shop
pso create service catalog
pso create service orders --template empty --db postgres
pso create orchestrator gateway
```

```bash tech="dotnet"
pso create workspace shop
cd shop
pso create service catalog --runtime dotnet
pso create service orders --runtime dotnet --template empty --db postgres
pso create orchestrator gateway
```

```bash tech="laravel"
pso create workspace shop
cd shop
pso create service catalog --runtime laravel
pso create service orders --runtime laravel --template empty --db postgres
pso create orchestrator gateway
```

```bash tech="fastapi"
pso create workspace shop
cd shop
pso create service catalog --runtime fastapi
pso create service orders --runtime fastapi --template empty --db postgres
pso create orchestrator gateway
```

```bash tech="django"
pso create workspace shop
cd shop
pso create service catalog --runtime django
pso create service orders --runtime django --template empty --db postgres
pso create orchestrator gateway
```

`catalog` starts with the reference Product CRUD. `orders` starts empty (`--template empty`) with a PostgreSQL database of its own
(`--db postgres`). Why empty: two services with the reference CRUD would both serve `/products`, and `pso create orchestrator` would
ask which one its `products` module calls (`--crud-service`) instead of guessing.

Each service gets the next free port, recorded in `pso.workspace.json`:

```text evidence="verified"
registered "catalog" in pso.workspace.json (port 8081)
registered "orders" in pso.workspace.json (port 8082)
registered "gateway" in pso.workspace.json (port 3000)
reference CRUD: module "products" bound to service "catalog" (the service of this workspace that serves /products)
```

## 2. Give orders its resource and its routes

```bash tech="spring"
pso make:crud order --service orders --orchestrator --fields "productId:string,quantity:integer:min=1"
```

```bash tech="dotnet"
pso make:controller orders --service orders
pso make:crud order --orchestrator --to orders --fields "productId:string,quantity:integer:min=1"
```

```bash tech="laravel"
pso make:controller orders --service orders
pso make:crud order --orchestrator --to orders --fields "productId:string,quantity:integer:min=1"
```

```bash tech="fastapi"
pso make:controller orders --service orders
pso make:crud order --orchestrator --to orders --fields "productId:string,quantity:integer:min=1"
```

```bash tech="django"
pso make:app orders --service orders
pso make:controller orders --service orders
pso make:crud order --orchestrator --to orders --fields "productId:string,quantity:integer:min=1"
```

`--fields` gives an order the two fields step 4 reads, `productId` (the catalog product) and `quantity`; without it the resource
gets the default fields (`name`, ...) and the orchestrator refuses `productId` with `400` `is not allowed`.

The orchestrator side is the same for every backend: a module `orders` with its routes, the scopes `orders:read` and `orders:write`,
a provider bound to `orders`, tests and a request collection. For a Spring Boot service `make:crud` also writes the service side
(entity, Flyway migration, repository, service, controller, tests). For the other backends `make:controller` writes the endpoint with
its scopes declared; you add the model following the products files of `catalog` and create the migration with
`pso make:migration create-orders --service orders` ([first application, step 7](/tutorials/first-application#7-a-second-resource)).

Where the new endpoint is registered depends on the framework. Spring Boot and ASP.NET Core find it on their own (annotations,
attributes). Laravel, FastAPI and Django need a line or two from you, which the generated file names in its first comment:

```java tech="spring" unavailable
Spring Boot registers @RestController classes on its own: make:crud wrote the controller and nothing else is needed.
```

```csharp tech="dotnet" unavailable
ASP.NET Core maps controllers by their attributes: nothing to register.
```

```php tech="laravel" title="services/orders/routes/api.php (added)"
Route::middleware('pso.scopes:orders:read')->group(function () {
    Route::get('/orders', [\App\Http\Controllers\OrdersController::class, 'index']);
});
```

```python tech="fastapi" title="services/orders/app/main.py (added lines, at the end of the file)"
# at the end, after Pso.from_environment(...): the router of step 4 imports the object created above
from app.routers import orders  # noqa: E402

app.include_router(orders.router, prefix=pso.prefix)   # under the service prefix, like products in catalog
```

```python tech="django" title="services/orders: orders/urls.py, config/urls.py and config/settings.py (added lines)"
# orders/urls.py
from orders.views_orders import OrdersViewSet
router.register("orders", OrdersViewSet, basename="orders")

# config/urls.py, after the pso_django line: the app under the service prefix, like products in catalog
path(f"{_prefix}/" if _prefix else "", include("orders.urls")),

# config/settings.py
INSTALLED_APPS = [..., "orders"]
```

An empty Django service has no application yet: `make:controller` refuses with `No Django application yet` until
`pso make:app orders --service orders` creates one.

```tree title="orchestrators/gateway/src/modules (after this step)"
modules/
  products/  # bound to catalog (created with the orchestrator)
    routes/ROUTES.pso.ts  # /products, scopes products:read / products:write
    providers/product.provider.ts  # calls "catalog" by name
  orders/  # bound to orders (make:crud --orchestrator)
    routes/ROUTES.pso.ts  # /orders, scopes orders:read / orders:write
    providers/order.provider.ts  # calls "orders" by name
```

Neither provider has a URL. The orchestrator receives the address of each service from the environment (`PSO_UPSTREAM_CATALOG`,
`PSO_UPSTREAM_ORDERS`), which `pso dev` and the infrastructure engine write for it ([upstream contract](/orchestrator/connections/upstream-clients)).

## 3. A contract for catalog

A typed client is generated from a **contract**: a JSON file that names the service, its schemas and its operations. Write the part
of `catalog` that `orders` needs, here one operation, in the orchestrator's contracts folder:

```json title="orchestrators/gateway/src/.app/contracts/catalog.contract.json"
{
  "name": "catalog",
  "version": "1.0.0",
  "service": "catalog",
  "schemas": {
    "Product": {
      "type": "object",
      "required": ["id", "sku", "name", "price", "active"],
      "properties": {
        "id": { "type": "string", "format": "uuid" },
        "sku": { "type": "string" },
        "name": { "type": "string" },
        "price": { "type": "string", "format": "decimal" },
        "active": { "type": "boolean" }
      }
    }
  },
  "operations": [
    { "id": "productsGet", "method": "GET", "path": "/products/{id}", "response": { "$ref": "Product" } }
  ]
}
```

| Member | Meaning |
|---|---|
| `service` | the workspace name of the service the operations belong to: `make:client catalog` looks for this value |
| `schemas` | the types both sides agree on; `price` is a decimal **string**, as the reference CRUD returns it |
| `operations[].path` | relative to the service's endpoint prefix (`/catalog`): the client adds the prefix, never the code |

Why in the orchestrator: `make:client` reads contracts from the contract folders of the workspace's projects (`src/.app/contracts`
of a Node project, `src/main/resources/contracts` of a Spring Boot service). A Spring Boot `catalog` can keep its contract in its
own `src/main/resources/contracts`; the other backends have no contract folder of their own, and `pso make:contract` is not
available for them, so the orchestrator's folder is the place for it.

## 4. Generate the client in orders

```bash
pso make:client catalog --service orders
```

`make:client <target> --service <caller>` writes the client into the caller, in the caller's language. The output says what it
wrote and what is still missing: the declaration of where `catalog` is.

```text tech="spring" evidence="verified"
$ pso make:client catalog --service orders
created    src/main/java/com/pso/orders/infrastructure/client/CatalogClient.java
created    src/main/java/com/pso/orders/infrastructure/client/catalog/Product.java

from orchestrators/gateway/src/.app/contracts/catalog.contract.json (catalog 1.0.0). Declare it: pso.http.client.services.catalog.base-url
```

```text tech="dotnet" evidence="verified"
$ pso make:client catalog --service orders
created    src/Orders/Clients/Catalog/Product.cs
created    src/Orders/Clients/CatalogClient.cs
overwritten src/Orders/Program.cs

from orchestrators/gateway/src/.app/contracts/catalog.contract.json (catalog 1.0.0). Declare it: PSO_UPSTREAM_CATALOG=<host>:<port> (and its TLS settings)
```

```text tech="laravel" evidence="verified"
$ pso make:client catalog --service orders
created    app/Clients/Catalog/Product.php
created    app/Clients/CatalogClient.php

from orchestrators/gateway/src/.app/contracts/catalog.contract.json (catalog 1.0.0). Declare it: PSO_UPSTREAM_CATALOG=<host>:<port> (and its TLS settings)
```

```text tech="fastapi" evidence="verified"
$ pso make:client catalog --service orders
created    app/clients/catalog.py

from orchestrators/gateway/src/.app/contracts/catalog.contract.json (catalog 1.0.0). Declare it: PSO_UPSTREAM_CATALOG=<host>:<port> (and its TLS settings)
```

```text tech="django" evidence="verified"
$ pso make:client catalog --service orders
created    clients/catalog.py

from orchestrators/gateway/src/.app/contracts/catalog.contract.json (catalog 1.0.0). Declare it: PSO_UPSTREAM_CATALOG=<host>:<port> (and its TLS settings)
```

This is the generated client. Every one of them carries the contract and its digest in the first line, so a changed contract is
visible; regenerate it with the same command instead of editing it.

```java tech="spring" title="services/orders/src/main/java/com/pso/orders/infrastructure/client/CatalogClient.java"
// @pso-generated make:client contract=catalog@1.0.0 digest=12b93701ff801188 (regenerate with pso make:client; edit a copy, not this file)
package com.pso.orders.infrastructure.client;

import com.pso.orders.infrastructure.client.catalog.*;
import com.pso.spring.http.PsoHttpClient;
import com.pso.spring.http.PsoRequest;
import org.springframework.http.HttpMethod;
import org.springframework.stereotype.Component;

@Component
public class CatalogClient {

    public static final String SERVICE = "catalog";

    private final PsoHttpClient http;

    public CatalogClient(PsoHttpClient http) {
        this.http = http;
    }

    /** GET /products/{id} (operation "productsGet"). */
    public Product productsGet(Object id) {
        return http.exchange(PsoRequest.of(HttpMethod.GET, SERVICE, "/products/{id}", id), Product.class);
    }
}
```

```csharp tech="dotnet" title="services/orders/src/Orders/Clients/CatalogClient.cs (excerpt)"
// @pso-generated make:client contract=catalog@1.0.0 digest=7e8d2e54cf88a098 (regenerate with pso make:client; edit a copy, not this file)
namespace Orders.Clients;

public sealed class CatalogClient(IPsoServiceClient client)
{
    /// <summary>The workspace name of the service.</summary>
    public const string Service = "catalog";

    /// <summary>GET /products/{id} (operation "productsGet").</summary>
    public async Task<Product> ProductsGetAsync(object id, IReadOnlyDictionary<string, string>? headers = null, string? bearer = null, CancellationToken ct = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/products/{Segment(id)}");
        return await Read<Product>(await Send(request, headers, bearer, ct), ct);
    }

    private async Task<HttpResponseMessage> Send(HttpRequestMessage request, IReadOnlyDictionary<string, string>? headers, string? bearer, CancellationToken ct)
    {
        foreach (var (name, value) in headers ?? new Dictionary<string, string>()) request.Headers.TryAddWithoutValidation(name, value);
        return await client.SendAsync(Service, request, bearer, ct);
    }
    // Read<T>, Text and Segment: JSON reading and path escaping
}
```

```php tech="laravel" title="services/orders/app/Clients/CatalogClient.php (excerpt)"
<?php // @pso-generated make:client contract=catalog@1.0.0 digest=8986287301bc8348 (regenerate with pso make:client; edit a copy, not this file)

namespace App\Clients;

use App\Clients\Catalog\Product;
use Pso\Laravel\ServiceClient;

final class CatalogClient
{
    public const SERVICE = 'catalog';

    public function __construct(private readonly ServiceClient $client)
    {
    }

    public function productsGet(string|int $id, array $headers = [], ?string $bearer = null): Product
    {
        $data = $this->call('GET', '/products/' . rawurlencode((string) $id), [], $headers, $bearer);
        return Product::fromArray($data);
    }

    private function call(string $method, string $path, array $options, array $headers, ?string $bearer): mixed
    {
        $response = $this->client->send(self::SERVICE, $method, $path, $options + ['headers' => $headers], $bearer);
        return $response->body() === '' ? null : $response->json();
    }
}
```

```python tech="fastapi" title="services/orders/app/clients/catalog.py (excerpt)"
# @pso-generated make:client contract=catalog@1.0.0 digest=27dd7534a529779c (regenerate with pso make:client; edit a copy, not this file)
from pso.http import ServiceClient
from pydantic import BaseModel, ConfigDict, TypeAdapter

SERVICE = "catalog"


class Product(BaseModel):
    """Product of the catalog API."""

    id: uuid.UUID
    sku: str
    name: str
    price: Decimal
    active: bool


class CatalogClient:
    """Use one per application: ``CatalogClient(pso.client)`` (in a router: ``Depends(lambda: CatalogClient(pso.client))``)."""

    def __init__(self, client: ServiceClient) -> None:
        self._client = client

    async def products_get(self, id: str | int, *, headers: Mapping[str, str] | None = None, bearer: str | None = None) -> Product:
        """GET /products/{id} (operation "productsGet")."""
        r = await self._client.request(SERVICE, "GET", f"/products/{_segment(id)}", headers=headers, bearer=bearer)
        return _load(Product, r.content)
```

```python tech="django" title="services/orders/clients/catalog.py (excerpt)"
# @pso-generated make:client contract=catalog@1.0.0 digest=cb8ce98b83f78dd8 (regenerate with pso make:client; edit a copy, not this file)
from pso.http import SyncServiceClient

SERVICE = "catalog"


@dataclass(frozen=True, kw_only=True, slots=True)
class Product:
    """Product of the catalog API."""

    id: uuid.UUID
    sku: str
    name: str
    price: Decimal
    active: bool

    @classmethod
    def from_json(cls, data: Mapping[str, Any]) -> Product:
        return cls(id=uuid.UUID(data["id"]), sku=data["sku"], name=data["name"], price=Decimal(data["price"]), active=data["active"])


class CatalogClient:
    """``CatalogClient()`` uses the process-wide service client of this service (pso_django settings)."""

    def __init__(self, client: SyncServiceClient | None = None) -> None:
        self._client = client if client is not None else _default_client()

    def products_get(self, id: str | int, *, headers: Mapping[str, str] | None = None, bearer: str | None = None) -> Product:
        """GET /products/{id} (operation "productsGet")."""
        r = self._client.request(SERVICE, "GET", f"/products/{_segment(id)}", headers=headers, bearer=bearer)
        return Product.from_json(_json(r.content))
```

What the five clients have in common, and where each framework shows through:

| | Spring Boot | ASP.NET Core | Laravel | FastAPI | Django |
|---|---|---|---|---|---|
| built on | `PsoHttpClient` | `IPsoServiceClient` | `Pso\Laravel\ServiceClient` | `pso.http.ServiceClient` (async) | `pso.http.SyncServiceClient` |
| the `Product` type | a Java record | a C# record | a PHP class with `fromArray` | a Pydantic v2 model | a frozen dataclass |
| how you get it | injected (`@Component`) | injected (registered in `Program.cs`) | injected by the container | `CatalogClient(pso.client)` | `CatalogClient()` |
| a failed call | `PsoHttpException` | `PsoUpstreamException` | `UpstreamException` | `UpstreamError` | `UpstreamError` |
| where `catalog` is | `pso.http.client.services.catalog` | `PSO_UPSTREAM_CATALOG` | `PSO_UPSTREAM_CATALOG` | `PSO_UPSTREAM_CATALOG` | `PSO_UPSTREAM_CATALOG` |

None of them contains an address. The ASP.NET Core run rewrote `Program.cs` for one line, the registration of the client:

```csharp title="services/orders/src/Orders/Program.cs (ASP.NET Core: the added line)"
builder.Services.AddSingleton<Orders.Clients.CatalogClient>(); // typed client of "catalog" (pso make:client)
```

### Use it

The client is called from your code like any other dependency. A failed call is an exception whose kind is a PSO problem kind;
letting it propagate answers the matching problem (see [What happens when catalog fails](#what-happens-when-catalog-fails)).

```java tech="spring" title="services/orders/.../application/service/OrderService.java (your code, excerpt)"
private final CatalogClient catalog;

public OrderResponse create(CreateOrderRequest request) {
    Product product = catalog.productsGet(request.productId());   // GET https://catalog:8081/catalog/products/{id}
    if (!product.active()) throw new IllegalStateException("product " + product.sku() + " is not for sale");
    // save the order with product.price() ...
}
```

```csharp tech="dotnet" title="services/orders/src/Orders/Controllers/OrdersController.cs (your code, excerpt)"
public sealed class OrdersController(CatalogClient catalog) : ControllerBase
{
    [HttpPost]
    public async Task<IActionResult> Create(CreateOrder body, CancellationToken ct)
    {
        var product = await catalog.ProductsGetAsync(body.ProductId, ct: ct);
        if (!product.Active) return Conflict();
        // save the order with product.Price ...
    }
}
```

```php tech="laravel" title="services/orders/app/Http/Controllers/OrdersController.php (your code, excerpt)"
public function store(Request $request, CatalogClient $catalog): JsonResponse
{
    $product = $catalog->productsGet($request->string('productId'));
    abort_unless($product->active, 409);
    // save the order with $product->price ...
}
```

```python tech="fastapi" title="services/orders/app/routers/orders.py (your code, excerpt)"
from app.clients.catalog import CatalogClient
from app.main import pso


@router.post("", status_code=201, dependencies=[Depends(require("orders:write"))])
async def create(body: CreateOrder, request: Request, catalog: CatalogClient = Depends(lambda: CatalogClient(pso.client))):
    caller = request.headers["authorization"].removeprefix("Bearer ")   # catalog checks the caller's token again
    product = await catalog.products_get(body.product_id, bearer=caller)
    if not product.active:
        raise HTTPException(409)
    # save the order with product.price ...
```

```python tech="django" title="services/orders/orders/views_orders.py (your code, excerpt)"
from clients.catalog import CatalogClient


class OrdersViewSet(viewsets.ViewSet):
    def create(self, request: Request) -> Response:
        product = CatalogClient().products_get(request.data["productId"])
        if not product.active:
            return Response(status=409)
        # save the order with product.price ...
```

`catalog` checks the caller's token again, so `orders` needs a token that `catalog` accepts: forward the caller's (`bearer=` in
every client, `forward-bearer: true` in Spring Boot) or give `orders` credentials of its own (`PSO_UPSTREAM_CATALOG_AUTH`,
`pso.http.client.services.catalog.auth`). The choice and its consequences are in
[service-to-service communication](/backends/service-to-service).

## 5. Tell orders where catalog is

The client knows a name. Where that name points depends on where `orders` runs: a local process during development, a container
on the private network of the stack.

```flow title="One name, two places"
[pso dev] orders -> 127.0.0.1:8081/catalog # plain http on loopback, from the service's local settings
[containers] orders -> catalog:8081/catalog # TLS with the workspace authority, from pso.infra.json "calls"
```

For a local process, write the declaration in the service's own settings:

```yaml tech="spring" title="services/orders/src/main/resources/application.yml (pso.http.client)"
pso:
  http:
    client:
      services:
        catalog:
          base-url: ${CATALOG_BASE_URL:http://localhost:8081/catalog}   # pso dev: plain http on loopback
          tls:
            ca-file: ${PSO_UPSTREAM_CATALOG_TLS_CA_FILE:}                 # in a container: the workspace authority
```

```bash tech="dotnet" title="services/orders/.env"
PSO_UPSTREAM_CATALOG=127.0.0.1:8081
PSO_UPSTREAM_CATALOG_PREFIX=/catalog
PSO_UPSTREAM_CATALOG_TLS=false
```

```bash tech="laravel" title="services/orders/.env"
PSO_UPSTREAM_CATALOG=127.0.0.1:8081
PSO_UPSTREAM_CATALOG_PREFIX=/catalog
PSO_UPSTREAM_CATALOG_TLS=false
```

```bash tech="fastapi" title="services/orders/.env"
PSO_UPSTREAM_CATALOG=127.0.0.1:8081
PSO_UPSTREAM_CATALOG_PREFIX=/catalog
PSO_UPSTREAM_CATALOG_TLS=false
```

```bash tech="django" title="services/orders/.env"
PSO_UPSTREAM_CATALOG=127.0.0.1:8081
PSO_UPSTREAM_CATALOG_PREFIX=/catalog
PSO_UPSTREAM_CATALOG_TLS=false
```

A Spring Boot service declares every destination in `application.yml`; nothing outside `pso.http.client.services` can be called, and
plain `http` is accepted only to a loopback host outside the `prod` profile ([HTTP client](/backends/spring/http-client)). The other
backends read the neutral `PSO_UPSTREAM_<NAME>` variables; `_TLS=false` is for local work only and is refused with
`PSO_ENV=production`.

`pso dev:env --service orders` shows which variables the process will receive and from where, never their values. This is a FastAPI
run after writing the `.env` above (abridged to the first lines and the three new ones):

```text evidence="verified"
$ pso dev:env --service orders
orders   (infrastructure environment "local": .infra/env/local/orders.env)
  HOST                               pso.workspace.json (set by pso dev)
  PORT                               pso.workspace.json (set by pso dev)
  PSO_DB_HOST                        .infra/env/local/orders.env
  PSO_DB_PASSWORD                    .infra/env/local/orders.env   [secret, resolved at start; value not shown]
  PSO_UPSTREAM_CATALOG               services/orders/.env
  PSO_UPSTREAM_CATALOG_PREFIX        services/orders/.env
  PSO_UPSTREAM_CATALOG_TLS           services/orders/.env
```

### In containers: `calls`

In the containers of the stack, `orders` reaches `catalog` on the private network, over TLS. You do not write that address: declare
the call in `pso.infra.json` (created by `pso infra:init`, as in the first application) and the infrastructure engine writes it.

```json title="pso.infra.json (the services member)"
{
  "services": {
    "orders": { "calls": ["catalog"] }
  }
}
```

```bash
pso infra:apply
pso docker:inspect orders
```

`docker:inspect` prints the container as Compose will create it, without starting it. These are its upstream variables:

```text evidence="verified"
"PSO_SERVICE_NAME": "orders",
"PSO_SERVICE_PREFIX": "/orders",
"PSO_UPSTREAM_CATALOG": "catalog:8081",
"PSO_UPSTREAM_CATALOG_PREFIX": "/catalog",
"PSO_UPSTREAM_CATALOG_TLS": "true",
"PSO_UPSTREAM_CATALOG_TLS_CA_FILE": "/run/pso/tls/ca.crt"
```

They are the variables the orchestrator gets for `catalog`. The ASP.NET Core, Laravel, FastAPI and Django kits read them directly, so
nothing else is needed. A Spring Boot service reads `application.yml`; the `${PSO_UPSTREAM_CATALOG_TLS_CA_FILE:}` placeholder above
picks up the authority, and the address is one more variable you set for the container:

```json tech="spring" title="pso.infra.json (Spring Boot: the base URL as well)"
{
  "services": {
    "orders": { "calls": ["catalog"], "environment": { "CATALOG_BASE_URL": "https://catalog:8081/catalog" } }
  }
}
```

```json tech="dotnet" title="pso.infra.json"
{
  "services": {
    "orders": { "calls": ["catalog"] }
  }
}
```

```json tech="laravel" title="pso.infra.json"
{
  "services": {
    "orders": { "calls": ["catalog"] }
  }
}
```

```json tech="fastapi" title="pso.infra.json"
{
  "services": {
    "orders": { "calls": ["catalog"] }
  }
}
```

```json tech="django" title="pso.infra.json"
{
  "services": {
    "orders": { "calls": ["catalog"] }
  }
}
```

The address, prefix and TLS variables belong to PSO: setting them in `environment` is refused. How `orders` authenticates and
retries is yours: `PSO_UPSTREAM_CATALOG_AUTH`, `_AUTH_SCOPE`, `_RETRY_*` and `_CIRCUIT_*` may be set there. When `catalog` requires
mutual TLS (`"catalog": { "mtls": true }`), PSO issues `orders` a client certificate of its own, `orders-client`, never the
orchestrator's, and adds `_TLS_CERT_FILE` and `_TLS_KEY_FILE` ([calls between services](/operations/engine/contract#calls-between-services)).

## 6. Check it without running anything

```bash
pso validate
pso routes:list
pso routes:inspect /orders
pso docker:plan
```

```text tech="spring" evidence="verified"
$ pso validate
catalog: 12 resource(s), digest f4307ea2aac8
orders: 13 resource(s), digest 134846cb81ef
gateway: 24 resource(s), digest 768a0d500c25
OK

$ pso routes:inspect /orders
GET /orders  ->  orders:8082
access:   guard jwt, scopes orders:read
defined:  orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/orders/contracts/order.contract.ts)
handlers: services/orders/src/main/java/com/pso/orders/application/rest/OrderController.java
```

```text tech="dotnet" evidence="verified"
$ pso validate
catalog: 8 resource(s), digest 36cb9d389065
orders: 2 resource(s), digest 0842d6b8d376
gateway: 24 resource(s), digest 768a0d500c25
OK

$ pso routes:inspect /orders
GET /orders  ->  orders:8082
access:   guard jwt, scopes orders:read
defined:  orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/orders/contracts/order.contract.ts)
handlers: services/orders/src/Orders/Controllers/OrdersController.cs
```

```text tech="laravel" evidence="verified"
$ pso validate
catalog: 9 resource(s), digest 260cdf9a2fed
orders: 4 resource(s), digest 7917d438dc69
gateway: 24 resource(s), digest 768a0d500c25
OK

$ pso routes:inspect /orders
GET /orders  ->  orders:8082
access:   guard jwt, scopes orders:read
defined:  orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/orders/contracts/order.contract.ts)
handlers: services/orders/routes/api.php, services/orders/app/Http/Controllers/OrdersController.php
```

```text tech="fastapi" evidence="verified"
$ pso validate
catalog: 7 resource(s), digest 5a7bb7e47740
orders: 3 resource(s), digest 5cddbe8b815e
gateway: 24 resource(s), digest 768a0d500c25
OK

$ pso routes:inspect /orders
GET /orders  ->  orders:8082
access:   guard jwt, scopes orders:read
defined:  orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/orders/contracts/order.contract.ts)
handlers: services/orders/app/routers/orders.py
```

```text tech="django" evidence="verified"
$ pso validate
catalog: 6 resource(s), digest efb9973c60ce
orders: 3 resource(s), digest be8cd3783a7d
gateway: 24 resource(s), digest 768a0d500c25
OK

$ pso routes:inspect /orders
GET /orders  ->  orders:8082
access:   guard jwt, scopes orders:read
defined:  orchestrators/gateway/src/modules/orders/routes/ROUTES.pso.ts
contract: typed (orchestrators/gateway/src/modules/orders/contracts/order.contract.ts)
handlers: services/orders/orders/urls.py, services/orders/orders/views_orders.py
```

`routes:inspect` follows one route from the orchestrator to the file of your backend that handles it. `handlers: none found`
means the service does not serve the path yet: the request would reach `orders` and get a `404`.

The public API is the same for every backend, because it is the orchestrator's:

```text evidence="verified"
$ pso routes:list
GET     /orders                  orders.list           -> orders         guard:jwt
POST    /orders                  orders.create         -> orders         guard:jwt
DELETE  /orders/:id              orders.remove         -> orders         guard:jwt
GET     /orders/:id              orders.find           -> orders         guard:jwt
PUT     /orders/:id              orders.update         -> orders         guard:jwt
GET     /orders/options          orders.options                          public
GET     /products                products.list           -> catalog        guard:jwt
POST    /products                products.create         -> catalog        guard:jwt
DELETE  /products/:id            products.remove         -> catalog        guard:jwt
GET     /products/:id            products.find           -> catalog        guard:jwt
PUT     /products/:id            products.update         -> catalog        guard:jwt
GET     /products/options        products.options                          public
```

The resource counts differ because each framework splits the same code into a different number of files.

`docker:plan` shows the containers the stack will have, in start order, without creating any (a FastAPI run; the other backends
differ only in what the images are built from):

```text evidence="verified"
$ pso docker:plan
environment local: 7 container(s), compose project shop-local (.infra/docker/local/compose.yml)
   1. catalog-db       database           postgres:17-alpine  secrets db-catalog  volume catalog-db-data (persistent)
   2. idp              identity provider  quay.io/keycloak/keycloak:26.0  secrets idp-admin,user-ana,user-bob
   3. catalog          service            shop-local-catalog:local (built from ./services/catalog)  secrets db-catalog
   4. orders-db        database           postgres:17-alpine  secrets db-orders  volume orders-db-data (persistent)
   5. orders           service            shop-local-orders:local (built from ./services/orders)  secrets db-orders
   6. gateway          orchestrator       shop-local-gateway:local (built from ./orchestrators/gateway)
   7. edge             edge gateway       pso-edge:d63c95d7e6549956 (the framework's edge image: built locally from the installed PSO, never pulled)  ports 127.0.0.1:8443 -> 8443
  networks: internal (services, databases, identity provider; isolated from the host in staging/production), edge (gateway, shells, orchestrator)

Nothing was changed.
```

Read it as the security boundary of the system:

| Container | Network | Reachable from your machine |
|---|---|---|
| `catalog-db`, `orders-db` | internal | no; each has its own generated password (`db-catalog`, `db-orders`), and neither service receives the other's |
| `catalog`, `orders`, `idp` | internal | no; `orders` reaches `catalog` here, by name, over TLS |
| `gateway` | internal and edge | no; only the edge talks to it |
| `edge` | edge | yes, `127.0.0.1:8443` only |

Start it with `pso docker:up --vendor`, then call `/products` and `/orders` with tokens as in the
[first application](/tutorials/first-application#6-call-the-api). `ana` receives the new `orders:*` scopes on the next identity
reconciliation, which `docker:up` runs.

### Start order

`pso graph` prints the order in which the projects start:

```text evidence="verified"
startup order: catalog -> gateway -> orders
```

Independent projects start in name order, so the gateway starts before `orders`: nothing declares that it depends on it. A request
to `/orders` that arrives before `orders` is up is a `503`, and the gateway reports ready earlier than the system is usable. Declare
the dependency when it matters: add `orders` to the gateway's `dependsOn` in `pso.workspace.json`, then `pso graph` shows `orders`
first. The call from `orders` to `catalog` is not a start-up dependency either: a client that fails while `catalog` starts gets
`upstream_unavailable` and may retry.

## What happens when catalog fails

Every client maps a failed call to one PSO problem kind, the same in every backend. Letting the exception propagate makes `orders`
answer with the matching status:

| What `catalog` does | Kind in `orders` | What `orders` answers |
|---|---|---|
| `404` (no such product) | `upstream_not_found` | `404` |
| `409` | `upstream_conflict` | `409` |
| another `4xx` (for example `401`: no token was forwarded, or `403`: it lacks `products:read`) | `upstream_rejected` | `502` |
| `5xx` | `bad_gateway` | `502` |
| connection refused, open circuit | `upstream_unavailable` | `503` |
| too slow, or its name no longer resolves | `upstream_timeout` | `504` |
| wrong certificate or authority | `upstream_tls` | `502` |

The orchestrator then answers its own client with its public problems: a `404` of `orders` becomes `404` `PSO_HTTP_NOT_FOUND`
("A resource this request depends on does not exist in an upstream service"), and any `5xx` becomes `502`
`PSO_UPSTREAM_BAD_GATEWAY`. The kind is in the log of `orders` (`upstream call failed`, with the same `correlationId`).

Catch the exception where you can do better, for example answer `409` when the product does not exist. Test the behavior once the
stack runs:

1. Stop `catalog` with `docker compose -f .infra/docker/local/compose.yml stop catalog`. `POST /orders` waits for the client's
   timeout (about 4 s) and answers `502` `PSO_UPSTREAM_BAD_GATEWAY`: the name of a stopped container no longer resolves on the
   private network, so `orders` logs `upstream_timeout` and answers `504`, which the orchestrator passes on as `502`.
   `GET /orders` still works, because listing orders does not need `catalog`.
2. `pso docker:ps` shows the `catalog` container stopped, and Studio's Overview counts one service fewer as healthy.
   (`pso services:health` probes the ports on your machine; containers do not publish theirs, so it is the command for `pso dev`.)
3. `pso docker:up --service catalog`. The next `POST /orders` succeeds, with no restart of `orders` or the gateway.

These pictures are from a run of this tutorial with FastAPI services, in Studio (`pso studio`). The three services are healthy:

![PSO Studio Overview with three of three services healthy: catalog and orders (FastAPI) and the gateway, twelve active routes in two modules, and the service topology](@/assets/screenshots/tutorial-services-overview.png)

*PSO Studio, Overview page, with `catalog`, `orders` and `gateway` running in containers.*

An order for a product that exists is accepted; `orders` asked `catalog` first, with the caller's token:

![PSO Studio API Client: POST /orders as ana answered 201 Created with the order's id, productId, quantity and timestamps](@/assets/screenshots/tutorial-services-order-201.png)

*PSO Studio, API Client: `POST /orders` through the edge as `ana`, for a product created a moment before.*

An order for a product that does not exist gets the `404` of `catalog`, turned by the orchestrator into its public problem:

![PSO Studio API Client: POST /orders with an unknown productId answered 404 PSO_HTTP_NOT_FOUND, detail: A resource this request depends on does not exist in an upstream service](@/assets/screenshots/tutorial-services-order-404.png)

*PSO Studio, API Client: the order is refused with `404` `PSO_HTTP_NOT_FOUND`; nothing is saved.*

The log of `orders` (**Containers**, select `orders`) shows each call to `catalog` by its private name, the answer and the kind
the client gave a failure, all with the request's `correlationId`:

![PSO Studio Containers page with the orders log: GET https://catalog:8081/catalog/products/... answered 404 then upstream call failed kind upstream_not_found, and a later GET answered 200 OK followed by POST /orders/orders status 201](@/assets/screenshots/tutorial-services-orders-log.png)

*PSO Studio, Containers page, log of `orders`: `GET https://catalog:8081/catalog/products/<id>` answered `404` (`upstream_not_found`) and then `200`, for the order that was created.*

## What can go wrong

| What you see | Why | What to do |
|---|---|---|
| `error: No contract describes service "catalog"` | no `*.contract.json` with `"service": "catalog"` in a contract folder | write it as in step 3; the hint `pso make:contract ... --service catalog` works only for a Spring Boot `catalog` |
| `make:contract is not available for a fastapi service` (or dotnet, laravel, django) | only Node projects and Spring Boot services have a contract folder | put the contract in `orchestrators/gateway/src/.app/contracts/` |
| `502 PSO_UPSTREAM_UNKNOWN_SERVICE` from `orders` | `PSO_UPSTREAM_CATALOG` is not set for this process | `pso dev:env --service orders`; add it to `services/orders/.env` |
| `PsoHttpException` of kind `POLICY` (Spring Boot), before any request | `catalog` is not under `pso.http.client.services` | declare it as in step 5 |
| every call answers `404` | the base URL or `_PREFIX` lacks `/catalog`, so the path misses the service's prefix | include the prefix; the contract's paths are relative to it |
| `routes:inspect /orders` names the FastAPI router, but `/orders` answers `404` | `routes:inspect` reads the router file; the application serves it only after `include_router` | add the two lines of step 2 to `app/main.py` |
| `PSO_INFRA_CALLS` from `pso infra:plan` | `calls` names something that is not a service of the workspace, the service itself, or the orchestrator | name another service |
| the Spring Boot `orders` started with `pso dev --with-dependencies` calls `https://catalog:8081` | `environment` values also go into `.infra/env/local/orders.env`, which fills what the process does not set | set `CATALOG_BASE_URL=http://localhost:8081/catalog` in the shell that runs `pso dev` |
| `catalog` answers `403` to `orders` | the call carried no token, or one without `products:read` | forward the caller's token or give `orders` its own credentials (step 4, *Use it*) |

## Common mistakes

- Sharing a database between `catalog` and `orders` "to save time": the second service then cannot change its schema alone.
- Writing `https://catalog:8081` in code. The name is the contract; the address belongs to the environment.
- Reading start-up order as a dependency order, without declaring `dependsOn`.
- Creating every service with the reference CRUD: only one service should own `/products`.
- Making a chain of synchronous calls (`orders` → `catalog` → `pricing` → ...). Each hop adds latency and a way to fail; when `orders`
  only needs to *know* that a product changed, use an event ([HTTP or Dispatch?](/concepts/choices/http-or-dispatch)).

## Variations

| You want | Do |
|---|---|
| `orders` in another backend than `catalog` | `pso create service orders --runtime laravel ...`: the contract, `make:client` and `calls` are the same |
| `orders` to call `catalog` with its own identity | `PSO_UPSTREAM_CATALOG_AUTH=client-credentials` in `environment` (Spring Boot: `auth.mode`) |
| `catalog` to accept only `orders` and the orchestrator | `"catalog": { "mtls": true }` in `pso.infra.json` |
| a second operation in the client | add it to the contract's `operations`, run `pso make:client catalog --service orders` again |

## Clean up

```bash
pso docker:down
```

stops and removes the containers and keeps both databases. `pso docker:down --volumes --yes` deletes them too.
