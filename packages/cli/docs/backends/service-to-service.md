---
title: Service-to-service communication
description: What PSO provides for calls between services - the gateway path, the Spring HTTP client with TLS and mTLS, events - and what you decide yourself, with the safety rules each path enforces.
order: 40
status: implemented
keywords: [service to service, communication, mtls, token propagation, PsoHttpClient, dispatch, upstream]
related: [orchestrator/connections/upstream-clients, security/transport/service-identity, backends/spring/http-client, concepts/choices/http-or-dispatch]
---
> [!STATUS]
> Gateway forwarding, synchronous clients in every runtime, Dispatch events, bounded retries and an opt-in per-upstream circuit breaker in every runtime's outbound calls, and typed clients generated from a service's contract (`pso make:client`) for every runtime are implemented and verified.
>
> **Not validated:** the generated clients of the ASP.NET Core, Laravel, FastAPI and Django runtimes inside a booted application; they were compiled and run against a real server.
>
> **By design:** circuit-breaker state is kept per process, as in common resilience libraries; replicas do not share it. A service mesh is not part of PSO. TLS and mutual TLS between services are configuration, with certificates from the [infrastructure engine](/operations/engine/security-and-certificates) or your own authority.

There are three ways for work to cross a service boundary. They have different guarantees; choosing among them is a design decision ([HTTP or Dispatch?](/concepts/choices/http-or-dispatch)).

| Path | Direction | Use for | Guarantees |
|---|---|---|---|
| **Gateway forward** | client to orchestrator to service | requests that start at a user | route policy, JWT checked at the gateway and again in the service, rate limits, correlation id, bounded retries, optional circuit breaker |
| **Service clients** (`PsoHttpClient` and the native SDKs' clients) | service to service, synchronous | a service needs another service's answer | declared destinations only, strict URL rules, no redirects, optional TLS/mTLS, bounded retries, optional circuit breaker, correlation propagation |
| **Dispatch events** | service to any number of services, asynchronous | announcing facts | at-least-once delivery, retries, dead letters, optional transactional outbox ([Dispatch](/dispatch/overview)) |

:::diagram name="distributed"

## 1. Through the orchestrator

The orchestrator forwards a request with a verified bearer token (only on guarded routes, and only under the upstream's policy); the service validates it again. This is the default path for anything that originates from a user request, because route policy and token validation apply. [Upstream clients](/orchestrator/connections/upstream-clients) explains the forwarding rules, including what is stripped (`x-pso-*`, `x-forwarded-for`, a client-supplied `x-correlation-id`).

## 2. Direct calls from a service

Each runtime's kit has the client that calls another service **by its declared name** (never by an address you write):

```java tech="spring"
// PsoHttpClient, starter pso-http-spring-boot-starter
return http.get("customers", "/customers/{id}", CustomerDto.class, id);
```

```csharp tech="dotnet"
// IPsoServiceClient, registered by the PSO SDK
var customer = await services.GetAsync<CustomerDto>("customers", $"/customers/{Uri.EscapeDataString(id)}", ct);
```

```php tech="laravel"
// Pso\Laravel\ServiceClient, from the container
$customer = app(\Pso\Laravel\ServiceClient::class)->get('customers', '/customers/' . rawurlencode($id));
```

```python tech="fastapi"
# pso.http.ServiceClient, in a router: client = Depends(pso.get_client)
customer = await client.get("customers", f"/customers/{quote(customer_id)}")
```

```python tech="django"
# pso.http.SyncServiceClient over the service's settings (pso_django.apps.service())
from pso.http import SyncServiceClient
from pso_django.apps import service

customer = SyncServiceClient(service().settings).request("customers", "GET", f"/customers/{quote(customer_id)}").json()
```

The first argument must be a declared service (`pso.http.client.services` in Spring Boot, `PSO_UPSTREAM_<NAME>` in the native runtimes); anything else is refused before any network I/O. Redirects are never followed; plain `http` to a non-loopback host is refused unless explicitly allowed; the caller's bearer token is forwarded only to services configured with `forward-bearer: true`, and only when the audience matches. Full reference: [Spring HTTP client](/backends/spring/http-client).

For back-channel calls that are not on behalf of a user, give the caller its **own** credentials (a service identity: a client certificate with mTLS, or its own token with a dedicated audience and scopes) and let the callee validate it like any other. Do not rely on network location for trust ([service identity](/security/transport/service-identity)).

![PSO Studio Containers page with the orders log: GET https://catalog:8081/catalog/products/... answered 404 then upstream call failed kind upstream_not_found, and a later GET answered 200 OK followed by POST /orders/orders status 201](@/assets/screenshots/tutorial-services-orders-log.png)

*PSO Studio, Containers page, log of an `orders` service calling `catalog` directly: a `404` reported as `upstream_not_found`, then a `200` for the order that was created.*

## Retries and circuit breaker

Every runtime applies the same rules to its calls (orchestrator `forward()` and `UpstreamClient`, `PsoHttpClient`, `IPsoServiceClient`, Laravel `ServiceClient`, Python `ServiceClient` / `SyncServiceClient`):

- **Retries**, 2 attempts in total by default: only GET, HEAD, OPTIONS, PUT and DELETE (POST and PATCH only with an `Idempotency-Key` header **and** the upstream's non-idempotent retry switch), only after a connection failure, a timeout before an answer or a `502`/`503`/`504` answer, never with a body that is a stream, never once the answer started reaching the client. Exponential backoff with full jitter; a `Retry-After` replaces it; one deadline bounds all the attempts of a call.
- **Circuit breaker**, opt-in per upstream: consecutive failures (no answer, or a `5xx` answer) open it, then calls fail at once with `503 upstream_unavailable` and `Retry-After` until a probe succeeds (half-open). The state is per process.

Configuration: `PSO_UPSTREAM_<NAME>_RETRY_*` and `PSO_UPSTREAM_<NAME>_CIRCUIT_*` in the orchestrator (also `http.upstreams.<name>.retry` / `.circuitBreaker` in `pso.config.json`) and in the .NET, Laravel and Python SDKs; `pso.http.client.services.<name>.retry` and `.circuit-breaker` in Spring Boot. Details and defaults: [upstream clients](/orchestrator/connections/upstream-clients#retries-and-circuit-breaker), [Spring HTTP client](/backends/spring/http-client#circuit-breaker), [environment variables](/reference/environment-variables). Retries multiply the load on a service that is already struggling; keep `max-attempts` low on deep call chains, and let the breaker shed the load.

## Generated clients

`pso make:client <service>` generates a typed client of another service from its [contract](/backends/service-contracts). The contract may describe its payloads (optional, backward compatible; `pso validate` checks them as `PSO_CONTRACT_SCHEMA`):

```json title="orders.contract.json (both copies)"
{
  "name": "orders",
  "version": "1.0.0",
  "service": "orders",
  "schemas": {
    "Order": { "type": "object", "required": ["id", "total"], "properties": {
      "id": { "type": "string", "format": "uuid" }, "total": { "type": "number", "format": "decimal" },
      "status": { "$ref": "OrderStatus" }, "note": { "type": "string", "nullable": true } } },
    "OrderStatus": { "type": "string", "enum": ["OPEN", "PAID"] },
    "CreateOrder": { "type": "object", "required": ["total"], "properties": { "total": { "type": "number", "format": "decimal" } } }
  },
  "operations": [
    { "id": "ordersList", "method": "GET", "path": "/orders", "query": { "status": { "type": "string" } }, "response": { "type": "array", "items": { "$ref": "Order" } } },
    { "id": "ordersGet", "method": "GET", "path": "/orders/{id}", "response": { "$ref": "Order" } },
    { "id": "ordersCreate", "method": "POST", "path": "/orders", "request": { "$ref": "CreateOrder" }, "response": { "$ref": "Order" } }
  ]
}
```

Types: `string` (formats `uuid`, `date`, `date-time`, `decimal`), `integer` (`int64`), `number` (`decimal`), `boolean`, `array` with `items`, and `$ref` to a named schema; `nullable` and `description` on any of them. Path parameters are the `{name}` segments of the path. An operation without types gives `unknown` (TypeScript), `JsonNode` (Java), `JsonElement?` (C#), `mixed` (PHP), `Any` (Python) or `Value` (Rust).

```bash
pso make:client orders --service gateway --module shop     # orchestrator: types + an UpstreamClient provider, registered in the module
pso make:client orders --service billing                   # Spring (layered): records + a PsoHttpClient @Component
pso make:client orders --service catalog                   # ASP.NET Core, Laravel, FastAPI, Django or Rust: the runtime's types + a client on its SDK's service client
```

```text evidence="expected"
created  src/modules/shop/contracts/orders-client.contract.ts
created  src/modules/shop/providers/orders-client.provider.ts
updated  src/modules/shop/MODULE.pso.ts
```

```ts title="using the generated orchestrator client"
constructor(private readonly orders: OrdersClient) {}

async summary(id: string): Promise<Order> {
  return this.orders.ordersGet({ id }); // the route declares metadata: { services: ["orders"] }
}
```

```java tech="spring"
// infrastructure/client/OrdersClient.java (generated) and infrastructure/client/orders/Order.java (a record)
List<Order> open = ordersClient.ordersList("OPEN");
```

```csharp tech="dotnet"
// Clients/OrdersClient.cs (on IPsoServiceClient, registered in Program.cs) and Clients/Orders/Order.cs (a record)
public sealed class Summary(OrdersClient orders)
{
    public async Task<Order> Get(Guid id, CancellationToken ct) => await orders.OrdersGetAsync(id, ct: ct);
    public Task<IReadOnlyList<Order>> Open(CancellationToken ct) => orders.OrdersListAsync(status: "OPEN", ct: ct);
}
```

```php tech="laravel"
// app/Clients/OrdersClient.php (on Pso\Laravel\ServiceClient, resolved by the container) and app/Clients/Orders/Order.php (a readonly DTO)
public function show(string $id, OrdersClient $orders): array
{
    $order = $orders->ordersGet($id);                     // App\Clients\Orders\Order
    $open = $orders->ordersList(status: 'OPEN');           // list<Order>
    return $order->toArray();
}
```

```python tech="fastapi"
# app/clients/orders.py: Pydantic v2 models and an async client on pso.http.ServiceClient
from app.clients.orders import Order, OrdersClient

orders = OrdersClient(pso.client)

@router.get("/summary/{order_id}")
async def summary(order_id: str) -> Order:
    return await orders.orders_get(order_id)
```

```python tech="django"
# clients/orders.py: dataclasses and a sync client on pso.http.SyncServiceClient (the service's own settings)
from clients.orders import OrdersClient

order = OrdersClient().orders_get(order_id)        # clients.orders.Order
open_orders = OrdersClient().orders_list(status="OPEN")
```

In the experimental Rust runtime ([Calls to other services](/backends/rust/http-client)):

```rust title="a Rust handler (your code)"
// src/clients/orders.rs: #[derive(Json)] types and a client on pso::ServiceClient, kept in the state
let order = state.orders.orders_get(Caller::request(&req), &id).await?; // clients::orders::Order
let open = state.orders.orders_list(Caller::request(&req), &OrdersListQuery { status: Some("OPEN".into()), ..Default::default() }).await?;
```

The calls go through `UpstreamClient`, `PsoHttpClient`, `IPsoServiceClient`, Laravel's `ServiceClient`, Python's `ServiceClient` / `SyncServiceClient` or Rust's `pso::ServiceClient`, so discovery by name, TLS, service credentials, retries, the circuit breaker and the error mapping are the ones described above: a failed call is the runtime's upstream error (`UpstreamCallError`, `PsoHttpException`, `PsoUpstreamException`, `UpstreamException`, `UpstreamError`, `pso::UpstreamError`). The TypeScript and Java types are checked by the compiler, not at run time; the native clients decode the answer into their types (System.Text.Json, `fromArray`, Pydantic, `from_json`, `#[derive(Json)]`), so an answer that does not match fails there.

| Runtime | Generated files | Types |
|---|---|---|
| ASP.NET Core | `src/<Project>/Clients/<Service>Client.cs`, `src/<Project>/Clients/<Service>/<Type>.cs`; one line in `Program.cs` registers the client | records with `required` members, string enums |
| Laravel | `app/Clients/<Service>Client.php`, `app/Clients/<Service>/<Type>.php` | `readonly` DTOs with `fromArray` / `toArray`, backed enums |
| FastAPI | `app/clients/<service>.py` (async client) | Pydantic v2 models, `StrEnum` |
| Django | `clients/<service>.py` (sync client) | frozen dataclasses with `from_json` / `to_json`, `StrEnum` |
| Rust (experimental) | `src/clients/<service>.rs`, declared in `src/clients/mod.rs` and `src/lib.rs` | `#[derive(Json)]` structs (unknown members allowed, `None` left out) and unit enums; a query struct per operation with query parameters |
| NestJS (experimental) | the client in `src/modules/<module>/providers/`, its types in `contracts/`, listed in the module (`--module` is required) | TypeScript types + an injectable client on `UpstreamClient` ([Calls to other services](/backends/nestjs/http-client)) |

In the native runtimes, `decimal` is `decimal` (C#), a `string` (PHP) or `Decimal` (Python); `date` / `date-time` are `DateOnly` / `DateTimeOffset`, `\DateTimeImmutable`, `date` / `datetime`; optional properties without a value are left out of request bodies. Method names follow the runtime (`OrdersGetAsync`, `ordersGet`, `orders_get`); each method also takes extra headers (an `Idempotency-Key`, for example) and the caller's bearer token, which the SDK forwards under its usual rules.

Every generated file starts with a `@pso-generated` line carrying a digest of its content: running the command again after the contract changed replaces the files nobody edited; an edited file is a conflict and **nothing** is written unless `--force` is given. The same contract always generates the same files, so a regeneration without changes reports them unchanged. `--dry-run` shows the plan; `--contract <name>` chooses among several contracts of one service. A Spring service without a contract for the target still gets the plain skeleton of earlier versions.

## 3. Events

When the caller does not need an answer, publish an event. The consumer is invisible to the publisher, and the broker absorbs downtime. The cost is at-least-once delivery: consumers must be idempotent.

## Making the dependency visible

A call between services is a dependency; record it:

- `pso services:register ... --depends-on` (or `dependsOn` in `pso.workspace.json`) records start-up order.
- Describe the operation in a [service contract](/backends/service-contracts).
- Declare event types with their producers and consumers ([event declarations](/dispatch/contracts)); `pso dispatch:graph` shows the topology.

## What is not provided

- Circuit-breaker state shared between replicas: each process has its own.
- A service mesh. TLS and mTLS between services are available as configuration; certificate issuance and distribution are yours.

## Common mistakes

- Calling a service by a hard-coded URL instead of a declared one.
- Forwarding the user's token everywhere. Forward only where the callee should act as the user, and bind it to an audience.
- Chaining many synchronous calls in a request path: availability multiplies down.
- Using events for something that needs an answer.

## Next steps

- [Spring HTTP client](/backends/spring/http-client)
- [Service identity and mTLS](/security/transport/service-identity)
- [Event dispatch](/dispatch/overview)
