---
title: Laravel HTTP client
description: Calling other services from Laravel with Pso\Laravel\ServiceClient and typed clients from pso make:client, declaring upstreams with PSO_UPSTREAM_<NAME>, retries, the circuit breaker, service credentials and the problems a failed call becomes.
order: 5
keywords: [laravel, ServiceClient, make:client, PSO_UPSTREAM, upstream, retries, circuit breaker, client credentials, token exchange, mtls]
related: [backends/laravel/security, backends/laravel/configuration, backends/service-to-service, backends/service-contracts, security/transport/service-identity, concepts/choices/http-or-dispatch]
---
When a Laravel service needs another service's answer, it calls it **by name** through `Pso\Laravel\ServiceClient`, never through a URL written in the code. The client sits on Laravel's HTTP client (Guzzle) and adds what every PSO runtime applies to service-to-service calls: only declared destinations, TLS verified against the workspace authority, optional mutual TLS, no redirects, bounded time and size, correlation id and trace context propagated, bounded retries and an opt-in circuit breaker. A failure becomes an exception whose kind is a PSO problem, so letting it propagate answers the caller correctly.

Ask first whether the call should be an event instead ([HTTP or Dispatch?](/concepts/choices/http-or-dispatch)). A synchronous call couples your availability to the other service's.

## Declare the upstream

The destination is configured in the environment of the **calling** service:

| Variable | Default | Meaning |
|---|---|---|
| `PSO_UPSTREAM_<NAME>` | none | `host:port` of the service; `<NAME>` is the service name in upper case with `-` written `_` (`catalog`, `order-history` is `ORDER_HISTORY`) |
| `PSO_UPSTREAM_<NAME>_PREFIX` | empty | the prefix that service applies, for example `/catalog` |
| `PSO_UPSTREAM_<NAME>_TLS` | `true` | `false` is accepted outside production only |
| `PSO_UPSTREAM_<NAME>_TLS_CA_FILE` | system trust | the authority that issued the service's certificate |
| `PSO_UPSTREAM_<NAME>_TLS_CERT_FILE`, `_TLS_KEY_FILE` | none | this service's client certificate, for mutual TLS |

A malformed value stops the start, like every other setting ([configuration](/backends/laravel/configuration)). In a container, declare the services this one calls in `pso.infra.json`. The infrastructure engine then writes `PSO_UPSTREAM_CATALOG`, `_PREFIX`, `_TLS=true` and `_TLS_CA_FILE` (the environment's authority, mounted at `/run/pso/tls/ca.crt`) into the service's container, plus `_TLS_CERT_FILE` and `_TLS_KEY_FILE` with a client certificate of its own (`billing-client`) when the target requires mutual TLS:

```json title="pso.infra.json (excerpt)"
{
  "services": {
    "billing": { "calls": ["catalog"] }
  }
}
```

`pso infra:plan` refuses a name that is not a service of the workspace, the service itself, or the orchestrator (`PSO_INFRA_CALLS`). The address, prefix and TLS variables stay reserved in `environment`. How the service calls the upstream stays yours: `PSO_UPSTREAM_CATALOG_AUTH`, `_AUTH_SCOPE`, `_AUTH_AUDIENCE`, `_AUTH_RESOURCE`, `_RETRY_*` and `_CIRCUIT_*` may be set there.

For a local `pso dev` session, where services speak plain HTTP on loopback, `services/billing/.env` can say `PSO_UPSTREAM_CATALOG=127.0.0.1:8083`, `PSO_UPSTREAM_CATALOG_PREFIX=/catalog` and `PSO_UPSTREAM_CATALOG_TLS=false`.

## Call it

`ServiceClient` is a container singleton. Inject it, or resolve it with `app()`:

```php title="app/Services/InvoiceService.php"
<?php

namespace App\Services;

use Pso\Laravel\ServiceClient;

class InvoiceService
{
    public function __construct(private readonly ServiceClient $services)
    {
    }

    /** @return array<string, mixed> the product, as decoded JSON */
    public function product(string $id): array
    {
        return $this->services->get('catalog', '/products/' . rawurlencode($id));
    }

    public function reserve(string $sku, int $quantity, string $key): mixed
    {
        // a POST is retried only with an Idempotency-Key AND _RETRY_NON_IDEMPOTENT=true
        return $this->services->post('catalog', '/reservations',
            ['sku' => $sku, 'quantity' => $quantity], ['Idempotency-Key' => $key]);
    }
}
```

| Method | Use |
|---|---|
| `get($service, $path, $query = [])` | decoded JSON of a GET |
| `post($service, $path, $body, $headers = [])` | decoded JSON of a POST with a JSON body |
| `send($service, $method, $path, $options, $bearer = null)` | any method; returns Laravel's `Response`; `$options` takes `query`, `json`, `headers` |
| `to($service, $bearer = null)` | a configured `PendingRequest` for Laravel's own fluent API (no retries or breaker) |

The path must start with `/` and may not be a URL: anything else is refused before a byte is sent. The prefix comes from the declaration, so write `/products/...`, not `/catalog/products/...`. A call to a name that is not declared fails with `unknown_service`.

**Whose token.** By default no `Authorization` header is sent. Pass the caller's token as `$bearer` to call on the user's behalf, when the other service expects the same audience. For back-channel calls, give the upstream service credentials (below) instead of forwarding user tokens.

## Typed clients from a contract

When the other service publishes a [service contract](/backends/service-contracts) (`*.contract.json` in a Node orchestrator or a Spring Boot service), `pso make:client` generates a typed client on top of `ServiceClient`:

```bash
pso make:client catalog --service billing
```

```text evidence="expected"
created    app/Clients/Catalog/Product.php
created    app/Clients/CatalogClient.php

from services/catalog/src/main/resources/contracts/catalog.contract.json (catalog 1.0.0). Declare it: PSO_UPSTREAM_CATALOG=<host>:<port> (and its TLS settings)
```

Each schema becomes a `final readonly` DTO with `fromArray()` and `toArray()`, and each operation a method. A generated method, from a contract with the operation `productsGet` (`GET /products/{id}`):

```php title="app/Clients/CatalogClient.php"
...
final class CatalogClient
{
    public const SERVICE = 'catalog';

    public function __construct(private readonly ServiceClient $client)
    {
    }

    /**
     * GET /products/{id} (operation "productsGet").
     *
     * @param array<string, string> $headers e.g. ['Idempotency-Key' => $key]
     */
    public function productsGet(string|int $id, array $headers = [], ?string $bearer = null): Product
    {
        $data = $this->call('GET', '/products/' . rawurlencode((string) $id), [], $headers, $bearer);
        return Product::fromArray($data);
    }
...
```

Inject `CatalogClient` where you need it: `$this->catalog->productsGet($id)->price` is a string, because the contract types it as a decimal. The files carry a `@pso-generated` stamp with the contract digest, and running the command again replaces only files nobody edited. Edit a copy, not the generated file. A Laravel service cannot be the **source** of a contract in this version: `pso make:contract` is not available for it, and contracts are read from Node and Spring Boot services.

## Retries and the circuit breaker

| Variable | Default | Meaning |
|---|---|---|
| `PSO_UPSTREAM_<NAME>_RETRY_MAX_ATTEMPTS` | `2` | attempts in all, 1 to 5 |
| `_RETRY_BACKOFF_MS` / `_RETRY_MAX_BACKOFF_MS` | `100` / `2000` | exponential backoff with full jitter; a `Retry-After` replaces it |
| `_RETRY_NON_IDEMPOTENT` | `false` | allow POST and PATCH retries when the request has an `Idempotency-Key` |
| `_CIRCUIT_BREAKER` | `false` | opt in to the breaker |
| `_CIRCUIT_FAILURE_THRESHOLD` / `_CIRCUIT_OPEN_MS` / `_CIRCUIT_HALF_OPEN_PROBES` | `5` / `30000` / `1` | when it opens, for how long, how many probes |

GET, HEAD, OPTIONS, PUT and DELETE are retried after a connection failure, a timeout or a `502`/`503`/`504`. One attempt is bounded by 2 s to connect and 5 s in all, and the whole call by the attempts times 7 s. While the breaker is open, calls fail at once with `upstream_unavailable` and a `Retry-After`. The breaker's state lives in the PHP process: under several PHP workers, each worker has its own. The shared rules are on [service-to-service communication](/backends/service-to-service#retries-and-circuit-breaker).

## Service credentials

An upstream can receive this service's own token instead of none:

| Variable | Meaning |
|---|---|
| `PSO_UPSTREAM_<NAME>_AUTH` | `none` (default), `client-credentials` or `token-exchange` |
| `_AUTH_SCOPE`, `_AUTH_AUDIENCE`, `_AUTH_RESOURCE` | what to ask the token endpoint for |
| `PSO_OAUTH_TOKEN_URI`, `PSO_OAUTH_CLIENT_ID`, `PSO_OAUTH_CLIENT_SECRET` or `PSO_OAUTH_CLIENT_SECRET_FILE` | this service's OAuth client |

With `client-credentials` the client sends the service token and refuses a `$bearer` from your code. With `token-exchange` it exchanges the caller's token, which is then required. Tokens are cached and refreshed before they expire. A service token is never sent in clear text to another host. See [service identity](/security/transport/service-identity).

## Errors

A failure throws `Pso\Laravel\UpstreamException` with `$kind`, `$service`, `$upstreamStatus` and, for an open breaker, `$circuitOpen` and `$retryAfterSeconds`. Uncaught, it becomes this problem:

| What happened | `$kind` | Status |
|---|---|---|
| the upstream answered `404` | `upstream_not_found` | 404 |
| the upstream answered `409` | `upstream_conflict` | 409 |
| another `4xx` | `upstream_rejected` | 502 |
| a `5xx` other than 503 and 504 | `bad_gateway` | 502 |
| `503`, connection refused, breaker open, no service token | `upstream_unavailable` | 503 |
| `504` or a timeout | `upstream_timeout` | 504 |
| TLS could not be established or verified | `upstream_tls` | 502 |
| answer over 2 MiB | `upstream_response_too_large` | 502 |
| the name is not declared | `unknown_service` | 502 |
| a URL as path, or a token rule broken | `upstream_policy` | 500 |

Catch it only when you have a real alternative:

```php
use Pso\Laravel\UpstreamException;
use Pso\Problems\ProblemException;

try {
    $product = $this->catalog->productsGet($id);
} catch (UpstreamException $e) {
    if ($e->kind !== 'upstream_not_found') {
        throw $e; // the matching problem reaches the caller
    }
    throw ProblemException::notFound("product {$id} does not exist");
}
```

## Common mistakes

- **Writing a URL.** `Http::get('http://catalog:8083/...')` bypasses the destination policy, TLS settings, retries and correlation. Use the service name.
- **Repeating the prefix.** The declaration adds it; `/catalog/products` becomes `/catalog/catalog/products` and a `404`.
- **Retrying a POST blindly.** Without an `Idempotency-Key` that the other service honours, a retry can create two orders.
- **Forwarding user tokens everywhere.** Prefer service credentials for back-channel calls, with their own audience and scopes.
- **`PSO_UPSTREAM_<NAME>_TLS=false` in production.** The service does not start: service traffic is always TLS there.
