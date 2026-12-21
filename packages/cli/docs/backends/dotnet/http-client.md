---
title: ASP.NET Core HTTP client
description: Calling other services from an ASP.NET Core service with IPsoServiceClient and the typed clients of pso make:client - upstream declaration, TLS, retries, circuit breaker, service credentials and the errors a failed call becomes.
order: 5
keywords: [IPsoServiceClient, make:client, PSO_UPSTREAM, PsoUpstreamException, retries, circuit breaker, service credentials, mtls, typed client]
related: [backends/service-to-service, backends/service-contracts, security/transport/service-identity, backends/dotnet/security, backends/dotnet/configuration]
---
A service calls another service **by its name**, never by a URL in the code. `builder.AddPso()` registers `IPsoServiceClient`, which looks the name up among the upstreams declared in the environment. It then applies TLS, retries, the circuit breaker and service credentials, and propagates the correlation id and trace context. `pso make:client` generates a typed client on top of it from the other service's contract.

## Declaring an upstream

Each upstream is one variable whose value is `host:port`. The part after `PSO_UPSTREAM_` is the name in upper case, with `_` for `-`, so `PSO_UPSTREAM_ORDERS` declares `orders` and `PSO_UPSTREAM_ORDER_HISTORY` declares `order-history`.

| Variable | Default | Meaning |
|---|---|---|
| `PSO_UPSTREAM_ORDERS` | none | `orders:8082`: the upstream's host and port |
| `PSO_UPSTREAM_ORDERS_PREFIX` | none | the upstream's service prefix (`/orders`); every path you pass is relative to it |
| `PSO_UPSTREAM_ORDERS_TLS` | `true` | `false` allows plain HTTP; refused when `PSO_ENV=production` |
| `PSO_UPSTREAM_ORDERS_TLS_CA_FILE` | system trust | the authority the upstream's certificate must chain to (the workspace CA) |
| `PSO_UPSTREAM_ORDERS_TLS_CERT_FILE`, `_TLS_KEY_FILE` | none | this service's client certificate, for an upstream that requires mutual TLS |

TLS is **on by default**. Against a plain-HTTP development process you must say `PSO_UPSTREAM_ORDERS_TLS=false` explicitly. An invalid `host:port` or prefix stops start-up like any other configuration error.

For a local process, put the declarations in `services/billing/.env.development` (for `pso dev`) or the environment you start it in:

```bash title="services/billing/.env.development (yours, not committed)"
PSO_UPSTREAM_ORDERS=127.0.0.1:8082
PSO_UPSTREAM_ORDERS_PREFIX=/orders
PSO_UPSTREAM_ORDERS_TLS=false
```

In a container, declare the services this one calls in `pso.infra.json`. The infrastructure engine then writes `PSO_UPSTREAM_ORDERS`, `_PREFIX`, `_TLS=true` and `_TLS_CA_FILE` into the service's container, plus `_TLS_CERT_FILE` and `_TLS_KEY_FILE` with a client certificate of its own (`billing-client`) when the target requires mutual TLS:

```json title="pso.infra.json (excerpt)"
{
  "services": {
    "billing": { "calls": ["orders"] }
  }
}
```

`pso infra:plan` refuses a name that is not a service of the workspace, the service itself, or the orchestrator (`PSO_INFRA_CALLS`). The address, prefix and TLS variables stay reserved in `environment`. How the service calls the upstream stays yours: `PSO_UPSTREAM_ORDERS_AUTH`, `_AUTH_SCOPE`, `_AUTH_AUDIENCE`, `_AUTH_RESOURCE`, `_RETRY_*` and `_CIRCUIT_*` may be set there.

## Calling with IPsoServiceClient

Inject `IPsoServiceClient` (namespace `Pso.Http`) anywhere:

```csharp title="src/Billing/Services/OrderLookup.cs"
using Pso.Http;

namespace Billing.Services;

public sealed record OrderDto(Guid Id, decimal Total, string Status);

public sealed class OrderLookup(IPsoServiceClient services)
{
    public Task<OrderDto?> Find(Guid id, CancellationToken ct) =>
        services.GetAsync<OrderDto>("orders", $"/orders/{id}", ct);

    public async Task<int> CountOpen(string callerToken, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/orders?status=OPEN");
        using var response = await services.SendAsync("orders", request, callerToken, ct);
        var orders = await response.Content.ReadFromJsonAsync<List<OrderDto>>(ct);
        return orders?.Count ?? 0;
    }
}
```

| Method | Use |
|---|---|
| `GetAsync<T>(service, path, ct)` | GET and decode the JSON answer |
| `PostAsync<T>(service, path, body, ct)` | POST a JSON body and decode the answer (`default` for an empty one) |
| `SendAsync(service, request, bearer, ct)` | any request; `bearer` is sent as `Authorization: Bearer ...` only when you pass it |

These rules apply to every call:

- **The path is relative.** It must start with `/`, and a `://` in it is refused with `PSO_UPSTREAM_POLICY` before anything is sent. A name that isn't declared fails with `unknown_service`.
- **No token unless you pass one.** `GetAsync` and `PostAsync` never forward the caller's token. To call as the user, pass the bearer you received to `SendAsync`; for calls of the service itself, use service credentials (below).
- **Bounded.** A connection may take 2 seconds and an attempt 5 seconds, and an answer may hold at most 2 MiB. Redirects are not followed and no proxy is used.
- **Traceable.** The current correlation id travels as `X-Correlation-ID`, and the trace context travels as `traceparent`.

## Generated clients

When the other service has a contract (a `*.contract.json` in an orchestrator or a Spring Boot service whose `service` is `orders`), let PSO write the client:

```bash
pso make:client orders --service billing
```

```text evidence="expected"
created    src/Billing/Clients/Orders/CreateOrder.cs
created    src/Billing/Clients/Orders/Order.cs
created    src/Billing/Clients/Orders/OrderStatus.cs
created    src/Billing/Clients/OrdersClient.cs
overwritten src/Billing/Program.cs

from services/orders/src/main/resources/contracts/orders.contract.json (orders 1.0.0). Declare it: PSO_UPSTREAM_ORDERS=<host>:<port> (and its TLS settings)
```

Each schema becomes a record or an enum, and each operation becomes a method. `Program.cs` gets one registration line, right after `AddPso()`:

```csharp title="src/Billing/Program.cs (excerpt)"
var pso = builder.AddPso();
builder.Services.AddSingleton<Billing.Clients.OrdersClient>(); // typed client of "orders" (pso make:client)
```

```csharp title="src/Billing/Clients/OrdersClient.cs (excerpt)"
public sealed class OrdersClient(IPsoServiceClient client)
{
    /// <summary>The workspace name of the service.</summary>
    public const string Service = "orders";
    ...
    /// <summary>GET /orders/{id} (operation "ordersGet").</summary>
    public async Task<Order> OrdersGetAsync(object id, IReadOnlyDictionary<string, string>? headers = null, string? bearer = null, CancellationToken ct = default)
    ...
    /// <summary>POST /orders (operation "ordersCreate").</summary>
    public async Task<Order> OrdersCreateAsync(CreateOrder body, IReadOnlyDictionary<string, string>? headers = null, string? bearer = null, CancellationToken ct = default)
```

Use it like any injected service. The extra `headers` carry, for example, an `Idempotency-Key`:

```csharp title="src/Billing/Services/InvoiceService.cs (excerpt)"
public sealed class InvoiceService(OrdersClient orders)
{
    public async Task<decimal> TotalOf(Guid orderId, CancellationToken ct)
    {
        var order = await orders.OrdersGetAsync(orderId, ct: ct);
        return order.Total;
    }
}
```

Every generated file starts with a `@pso-generated` line holding a digest. Running the command again after the contract changes replaces the files nobody edited. If you edited one, it's a conflict, and nothing is written without `--force`. Copy a file before changing it. The full contract format is in [generated clients](/backends/service-to-service#generated-clients).

## Retries and circuit breaker

| Variable (per upstream) | Default | Meaning |
|---|---|---|
| `PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS` | `2` | attempts in total, 1-5 |
| `PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS` / `_RETRY_MAX_BACKOFF_MS` | `100` / `2000` | exponential backoff with full jitter |
| `PSO_UPSTREAM_ORDERS_RETRY_NON_IDEMPOTENT` | `false` | `true` lets a POST or PATCH that carries an `Idempotency-Key` be retried |
| `PSO_UPSTREAM_ORDERS_CIRCUIT_BREAKER` | `false` | opt-in circuit breaker |
| `PSO_UPSTREAM_ORDERS_CIRCUIT_FAILURE_THRESHOLD` / `_CIRCUIT_OPEN_MS` / `_CIRCUIT_HALF_OPEN_PROBES` | `5` / `30000` / `1` | when it opens, how long it stays open, the trial calls |

GET, HEAD, OPTIONS, PUT and DELETE are retried after a connection failure, a timeout before an answer, or a `502`, `503` or `504`. A `Retry-After` replaces the computed wait. All attempts share one deadline. While the circuit is open, calls fail at once without network I/O, and your caller gets `503` with `Retry-After`. The state is per process ([retries and circuit breaker](/backends/service-to-service#retries-and-circuit-breaker)).

## Service credentials

For calls the service makes on its own behalf, it can obtain its own token from the identity provider:

```bash title="environment of billing"
PSO_UPSTREAM_ORDERS_AUTH=client-credentials     # or token-exchange
PSO_UPSTREAM_ORDERS_AUTH_SCOPE=orders:read
PSO_OAUTH_TOKEN_URI=https://idp.example.com/oauth2/token
PSO_OAUTH_CLIENT_ID=billing
PSO_OAUTH_CLIENT_SECRET_FILE=/run/secrets/oauth-client-secret
```

The service token replaces any bearer you pass, is cached and renewed before it expires, and never travels over plain HTTP between hosts. If no token can be obtained, the call fails with `upstream_unavailable` before anything is sent to the upstream. The other settings (`_AUTH_AUDIENCE`, `_AUTH_RESOURCE`, `PSO_OAUTH_AUTH_METHOD`, `PSO_OAUTH_CA_FILE`, ...) and the security model are described in [service identity](/security/transport/service-identity#service-credentials-client-credentials-and-token-exchange).

## Errors

A failed call throws `PsoUpstreamException`. Its `Kind` is a problem kind from the shared catalog, so if you let it propagate, `UsePso()` answers your caller with the matching problem and logs the upstream, kind and status:

| What happened upstream | `Kind` | Your caller gets |
|---|---|---|
| `404` | `upstream_not_found` | `404 PSO_UPSTREAM_NOT_FOUND` |
| `409` | `upstream_conflict` | `409 PSO_UPSTREAM_CONFLICT` |
| another `4xx` | `upstream_rejected` | `502 PSO_UPSTREAM_REJECTED` |
| `500`, `502` | `bad_gateway` | `502 PSO_UPSTREAM_BAD_GATEWAY` |
| `503`, no connection, circuit open | `upstream_unavailable` | `503 PSO_UPSTREAM_UNAVAILABLE` |
| `504` or no answer in time | `upstream_timeout` | `504 PSO_UPSTREAM_TIMEOUT` |
| certificate not trusted, wrong name | `upstream_tls` | `502 PSO_UPSTREAM_TLS` |
| answer over 2 MiB | `upstream_response_too_large` | `502 PSO_UPSTREAM_RESPONSE_TOO_LARGE` |
| name not declared | `unknown_service` | `502 PSO_UPSTREAM_UNKNOWN_SERVICE` |

Catch it when the failure has a meaning in your domain:

```csharp
try
{
    return await orders.OrdersGetAsync(orderId, ct: ct);
}
catch (PsoUpstreamException e) when (e.Kind == "upstream_not_found")
{
    throw PsoProblemException.NotFound($"order {orderId} does not exist");
}
```

The upstream's own problem body is not copied to your caller. Your caller sees your service's problem, and the upstream status is only in your log (`UpstreamStatus`).

## Common mistakes

- Building a URL from configuration and using `HttpClient` directly. You lose the destination policy, TLS settings, retries and the error mapping.
- Forgetting `PSO_UPSTREAM_ORDERS_PREFIX`, so `/orders/{id}` reaches `/{id}`-style routes that don't exist (`404`).
- Passing the user's token to every upstream. Pass it only where the upstream should act as the user, and use service credentials otherwise.
- Setting `RETRY_NON_IDEMPOTENT=true` without sending an `Idempotency-Key`. Without the key, nothing is retried.

## Next steps

- [Dispatch](/backends/dotnet/dispatch): when the caller doesn't need an answer
- [HTTP or Dispatch?](/concepts/choices/http-or-dispatch)
