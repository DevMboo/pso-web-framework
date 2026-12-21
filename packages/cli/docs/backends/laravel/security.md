---
title: Laravel security
description: How pso/laravel validates bearer tokens, enforces scopes and roles before a Form Request runs, answers with RFC 9457 problems, sets security headers, and what it does for CORS, TLS and service identity.
order: 4
keywords: [laravel, jwt, jwks, pso.auth, pso.scopes, pso.roles, deny by default, problem details, rfc 9457, cors, mtls, frankenphp]
related: [backends/laravel/configuration, backends/laravel/http-client, backends/security-integration, security/authentication, security/authorization, security/transport/service-identity, reference/error-standard]
---
A Laravel service is the final authority on who may use its API. The orchestrator checks the token first, and the service **checks it again**, because a request can reach it by another path (another service, a misrouted proxy, a test client). `pso/laravel` implements the checks every PSO runtime shares, so the rules below are the same as in Spring Boot, ASP.NET Core and Python services ([security integration](/backends/security-integration)).

## Deny by default

`Pso::middleware()` adds the `pso.auth` middleware to Laravel's `api` group. Every route in `routes/api.php` therefore needs a valid bearer token unless it opts out explicitly. The probes `/health/live`, `/health/ready` and `/metrics` are registered outside the `api` group and stay public.

| Middleware | Meaning |
|---|---|
| `pso.auth` | a valid bearer token is required (on every `api` route already) |
| `pso.scopes:a,b` | the token must carry **every** listed scope |
| `pso.roles:r1,r2` | the token must carry **at least one** listed role |
| `->withoutMiddleware('pso.auth')` | this route is public |

The kit moves these middleware ahead of route-model binding and of its own malformed-JSON check. An anonymous or under-privileged caller is refused before a model is loaded, before the body is parsed and before any Form Request validates it, so the error never reveals the body contract to someone who may not use it. A path no route matches answers `401` to an anonymous caller and `404` only to an authenticated one, which keeps the route list private.

Routes of a typical resource, written by hand:

```php title="routes/api.php"
<?php

use App\Http\Controllers\InvoiceController;
use App\Http\Controllers\StatusController;
use Illuminate\Support\Facades\Route;

// public: no token (keep public routes rare and free of personal data)
Route::get('status', [StatusController::class, 'show'])->withoutMiddleware('pso.auth');

Route::middleware('pso.scopes:invoices:read')->group(function (): void {
    Route::get('invoices', [InvoiceController::class, 'index']);
    Route::get('invoices/{invoice}', [InvoiceController::class, 'show'])
        ->whereUuid('invoice');
});

// both: the invoices:write scope AND one of the roles accountant or admin
Route::middleware(['pso.scopes:invoices:write', 'pso.roles:accountant,admin'])
    ->post('invoices', [InvoiceController::class, 'store']);
```

The controller reads the caller from the request. `Principal` holds only what the validated token says: `subject`, `issuer`, `audiences`, `scopes`, `roles`, `expiresAt` and the raw `claims`.

```php title="app/Http/Controllers/InvoiceController.php"
<?php

namespace App\Http\Controllers;

use App\Http\Requests\InvoiceRequest;
use App\Services\InvoiceService;
use Illuminate\Http\JsonResponse;
use Pso\Laravel\Http\Authenticate;

class InvoiceController
{
    public function __construct(private readonly InvoiceService $invoices)
    {
    }

    public function store(InvoiceRequest $request): JsonResponse
    {
        $caller = Authenticate::principal($request); // never null behind pso.auth
        $invoice = $this->invoices->issue($request->validated(), $caller->subject);
        return new JsonResponse($invoice, 201);
    }
}
```

## JWT validation

| Variable | Default | Meaning |
|---|---|---|
| `PSO_JWT_ISSUER` | none | exact `iss` |
| `PSO_JWT_AUDIENCE` | none | must be in `aud` (a string or a list) |
| `PSO_JWT_JWKS_URI` | none | where the public keys are; `https`, or `http` on loopback only |
| `PSO_JWT_ALGORITHMS` | `ES256,RS256` | asymmetric algorithms only (RS, PS and ES families) |
| `PSO_JWT_ROLES_CLAIM` | `roles` | claim holding the roles; a dotted path such as `realm_access.roles` works |
| `PSO_JWT_CLOCK_SKEW_SECONDS` | `30` | 0 to 300 |
| `PSO_JWT_JWKS_CA_FILE`, `PSO_JWT_JWKS_PRIVATE_HOSTS` | none | a private CA for the JWKS host; `host:port` approvals for a JWKS on a private address |

The verifier (built on `firebase/php-jwt`, no hand-written cryptography) checks the signature with the key the JWKS publishes under the token's `kid`, then the exact issuer, the audience, a required `exp`, `nbf` and a non-empty `sub`, with the configured skew. Tokens over 8 KiB are refused unparsed. Scopes are the union of the `scope` and `scp` claims.

The three main settings go together. With none of them set, **every token is refused**: a fresh service is locked, not open. With some set, or with a symmetric algorithm, a plain-http remote JWKS or credentials in its URL, the service does not start. In production all three are required. `pso dev` sets them to the workspace's development identity, and `pso dev:token --scopes invoices:read` mints a token for it. Revocation lists (`PSO_JWT_REVOCATION_FILE`) and RFC 7662 introspection (`PSO_JWT_INTROSPECTION_*`) are opt-in, as in every runtime ([authentication](/security/authentication)).

## Problems

Every error leaves the service as an RFC 9457 problem with the PSO members and the shared catalog ([error standard](/reference/error-standard)). The causes of a `500` are logged, redacted, never returned. A request without a token (the correlation id varies per request):

```http evidence="expected"
GET /billing/invoices HTTP/1.1

HTTP/1.1 401 Unauthorized
Content-Type: application/problem+json
WWW-Authenticate: Bearer
X-Correlation-ID: 3f6c2a1e-8d4b-4c5e-9a7f-1b2c3d4e5f60

{"type":"urn:pso:problem:auth-unauthorized","title":"Authentication required","status":401,"detail":"Valid credentials are required to access this resource.","instance":"/billing/invoices","code":"PSO_AUTH_UNAUTHORIZED","correlationId":"3f6c2a1e-8d4b-4c5e-9a7f-1b2c3d4e5f60","error":"unauthorized"}
```

| Laravel situation | Problem |
|---|---|
| no token or an invalid one | `401 unauthorized` (`WWW-Authenticate: Bearer error="invalid_token"` for a bad token) |
| a scope or role is missing | `403 forbidden` |
| a Form Request fails | `400 validation_failed` with `errors: [{field, message}]`, never the rejected values |
| a JSON body that is not JSON | `400 invalid_json` |
| `ModelNotFoundException`, an unknown path with a valid token | `404 not_found` (without a token, `401` comes first) |
| `PostTooLargeException`, a `Content-Length` over the limit | `413 payload_too_large` |
| a failed call to another service | the `upstream_*` problem of the [HTTP client](/backends/laravel/http-client#errors) |
| anything else | `500 internal_error`, no internal details |

Throw a problem from your own code with `Pso\Problems\ProblemException`. Its detail is shown to the caller, so it must not contain internal information:

```php
use Pso\Problems\ProblemException;

throw new ProblemException('conflict', 'invoice 2026-0042 is already paid');
throw ProblemException::notFound('no open invoice for this order');
```

## Security headers

Every response gets `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and, unless your code sets a caching directive, `Cache-Control: no-store`. The `Server` and `X-Powered-By` headers are removed, and `pso:serve` also strips `Server` at the FrankenPHP level.

## CORS

Browsers normally reach a service through the orchestrator, on the shell's own origin, so a service needs no CORS. When a browser on another origin must call the service directly, list the origins in `PSO_CORS_ALLOWED_ORIGINS`: comma-separated, exact, with the scheme (a `*` is refused at start-up). Without the variable, no origin is allowed.

```text title="the service's environment" evidence="illustrative"
PSO_CORS_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
```

The kit then applies the same policy as every PSO runtime:

- A listed origin is echoed in `Access-Control-Allow-Origin` (never `*`), with `Vary: Origin`, on every answer, problems included, so the page can read a `401` or a `403`.
- The methods are `GET`, `POST`, `PUT`, `PATCH` and `DELETE`; the headers are `Authorization`, `Content-Type` and the correlation header. Credentials (cookies) are never allowed: the token travels in `Authorization`.
- A preflight `OPTIONS` is answered with `204` before authentication, because a browser sends it without a token. An unlisted origin, method or header gets no CORS headers, and the browser blocks the real call.
- Laravel's own `HandleCors` middleware is removed from the stack: its default configuration allows every origin on `api/*`, so a PSO service never runs it, and a `config/cors.php` has no effect. `PSO_CORS_ALLOWED_ORIGINS` is the only policy.

```http title="a preflight from a listed origin" evidence="expected"
OPTIONS /billing/invoices HTTP/1.1
Origin: https://app.example.com
Access-Control-Request-Method: POST
Access-Control-Request-Headers: authorization, content-type

HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://app.example.com
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE
Access-Control-Allow-Headers: Authorization, Content-Type, X-Correlation-ID
Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers
```

CORS is a browser rule, not authentication: a listed origin still needs a valid token for every protected route.

## TLS, mutual TLS and service identity

`php artisan pso:serve` configures FrankenPHP from the PSO certificate files: `PSO_TLS_CERT_FILE` and `PSO_TLS_KEY_FILE` turn on TLS 1.2 and 1.3; `PSO_TLS_CLIENT_CA_FILE` asks for client certificates, verified when given, and `PSO_TLS_CLIENT_AUTH=require` makes them mandatory. The infrastructure engine sets these for containers when the service is declared with mutual TLS ([TLS and mTLS](/security/transport/tls-and-mtls)). `php artisan serve` under `pso dev` is plain HTTP.

A service that calls another one authenticates as itself with OAuth client credentials or token exchange, configured per upstream ([HTTP client](/backends/laravel/http-client#service-credentials)). On the receiving side such a token is validated like any other, and its scopes decide access. Nothing is trusted because of the caller's network address ([service identity](/security/transport/service-identity)).

## Common mistakes

| Symptom | Cause and fix |
|---|---|
| every request is `401`, even with a token | the `PSO_JWT_*` settings are missing (every token is refused), or the token's issuer or audience differs |
| `403` although the user "is admin" | the role is in a different claim: set `PSO_JWT_ROLES_CLAIM` |
| validation errors for an anonymous caller | impossible by design: authentication runs first. Check that the route is not opened with `withoutMiddleware('pso.auth')` |
| a public route by accident | search `routes/api.php` for `withoutMiddleware('pso.auth')`; every hit should be deliberate |
| authorization in a Form Request's `authorize()` | keep access rules on the route (`pso.scopes`, `pso.roles`), where they are visible and run first |
| CORS errors in the browser | the page's origin is not in `PSO_CORS_ALLOWED_ORIGINS` (exact match, with the scheme), or it sends a header outside the list; or go through the orchestrator |
