---
title: ASP.NET Core security
description: How the PSO kit secures an ASP.NET Core service - JWT validation, deny-by-default authorization with scopes and roles, CORS, security headers, RFC 9457 problems and TLS with optional mutual TLS.
order: 4
keywords: [jwt, jwks, RequireScopes, scopes, roles, AllowAnonymous, cors, problem details, PsoProblemException, mtls, PSO_JWT_ISSUER, PSO_TLS_CERT_FILE]
related: [backends/dotnet/configuration, microservices/security-integration, security/authentication, security/authorization, security/service-identity, reference/error-standard]
---
`builder.AddPso()` configures ASP.NET Core's own JWT bearer authentication and authorization with the PSO rules. Signature and token handling are done by `Microsoft.IdentityModel`; the kit adds the rules, and no custom cryptography is involved. The service checks every token itself, even when the orchestrator already did. A request that reaches the service by another route is held to the same rules ([security integration](/microservices/security-integration)).

## JWT validation

| Variable | Default | Meaning |
|---|---|---|
| `PSO_JWT_ISSUER` | none | the exact `iss` value (ordinal comparison) |
| `PSO_JWT_AUDIENCE` | none | the required `aud` |
| `PSO_JWT_JWKS_URI` | none | where the public keys are; `https`, or `http` on loopback for development; no credentials in the URL |
| `PSO_JWT_ALGORITHMS` | `ES256,RS256` | accepted algorithms; asymmetric only (`RS*`, `PS*`, `ES*`) |
| `PSO_JWT_CLOCK_SKEW_SECONDS` | `30` | tolerance on `exp` and `nbf`, 0-300 |
| `PSO_JWT_ROLES_CLAIM` | `roles` | where roles are; a dotted path such as `realm_access.roles` works |
| `PSO_JWT_JWKS_CA_FILE` | none | a private authority for the JWKS endpoint's certificate |
| `PSO_JWT_JWKS_PRIVATE_HOSTS` | none | `host:port` entries allowed to resolve to private addresses (https only) |

The three first variables go together: give all three or none. Here is what each combination does:

- **None set:** the service starts, and every token is refused. A new service is therefore closed by default, never open.
- **Some set, or an invalid value** (a symmetric algorithm, plain `http` to a non-loopback host, a missing port in a private host): start-up fails and names the variable.
- **`PSO_ENV=production` without them:** start-up fails.

A token is accepted only when it meets every one of these conditions:

- It is signed with an accepted algorithm by a key that the JWKS publishes under the token's `kid`. The kit doesn't fall back to trying every key.
- Its issuer and audience match exactly.
- It has an `exp`, it is within its lifetime (with the clock skew), and its `sub` is non-empty.
- The `Authorization` header is at most 8 KiB.

The JWKS endpoint gets the same access policy as in the orchestrator and Spring Boot. Redirects are never followed. An address that is, or resolves to, a private, link-local (including the cloud metadata address), shared or reserved range is refused unless its `host:port` is listed in `PSO_JWT_JWKS_PRIVATE_HOSTS`. Keys are refreshed every hour, and at most every 30 seconds when a token names an unknown `kid`.

After validation, the scopes of both `scope` (space-separated) and `scp` (a list) become `pso:scope` claims. The roles found at `PSO_JWT_ROLES_CLAIM` become `pso:role` claims, which is the identity's role claim type, so ASP.NET Core's own `[Authorize(Roles = "...")]` and `User.IsInRole` work on them. `User.Identity.Name` is the `sub`.

The opt-in revocation list (`PSO_JWT_REVOCATION_FILE`) and RFC 7662 token introspection (`PSO_JWT_INTROSPECTION_URI` with its client settings) run after these checks. A token they reject gets the same `401` as an invalid one ([authentication](/security/authentication)).

## Authorization: deny by default

The kit sets ASP.NET Core's fallback policy to "authenticated user". Every endpoint therefore needs a valid token unless it says otherwise, including endpoints you add later and forget to annotate. Only `/health/live`, `/health/ready` and `/metrics` are anonymous.

Declare what an action needs with `[RequireScopes]` from `Pso.Security`. All the listed scopes are required:

```csharp title="src/Billing/Controllers/InvoicesController.cs"
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Pso.Security;

namespace Billing.Controllers;

[ApiController]
[Route("invoices")]
public sealed class InvoicesController : ControllerBase
{
    [HttpGet]
    [RequireScopes("invoices:read")]
    public IActionResult List() => Ok(Array.Empty<object>());

    [HttpPost("{id:guid}/void")]
    [RequireScopes("invoices:write")]
    [Authorize(Roles = "accountant,admin")]   // and one of these roles
    public IActionResult Void(Guid id) => NoContent();

    [HttpGet("terms")]
    [AllowAnonymous]                           // public on purpose: say so explicitly
    public IActionResult Terms() => Ok(new { days = 30 });
}
```

A minimal API endpoint uses the extension method of the same name:

```csharp title="src/Billing/Program.cs (excerpt)"
app.MapPsoGroup().MapGet("/summary", () => Results.Ok(new { open = 3 }))
    .RequireScopes("invoices:read");
```

The outcomes are fixed. No token or an invalid token gets `401`, with `WWW-Authenticate: Bearer`, or `Bearer error="invalid_token"` when a token was presented. A valid token without the scope or role gets `403`. Both answers are problems, never an empty body.

### Trying it in development

`pso dev` in a workspace without `pso.infra.json` gives services the workspace's development identity (the `PSO_JWT_*` variables), and `pso dev:token` signs a token for it. In that mode `pso dev` does not pass the prefix, so set `PSO_SERVICE_PREFIX=/billing` in `services/billing/.env.development` ([Configuration](/backends/dotnet/configuration#where-the-values-come-from)):

```bash
TOKEN=$(pso dev:token --scopes products:read)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8081/billing/products
```

## Problems

Every error leaves the service as `application/problem+json` in the PSO format ([error standard](/reference/error-standard)). This covers authentication failures, invalid models, unknown routes, oversized bodies, rate limiting, failed upstream calls and unhandled exceptions. An anonymous `GET /billing/products` gets:

```json evidence="expected"
{
  "type": "urn:pso:problem:auth-unauthorized",
  "title": "Authentication required",
  "status": 401,
  "detail": "Valid credentials are required to access this resource.",
  "instance": "/billing/products",
  "code": "PSO_AUTH_UNAUTHORIZED",
  "correlationId": "9b6f2c1e-5d4a-4f0e-9a51-0c3e7d2b8a10",
  "error": "unauthorized"
}
```

The `correlationId` varies. It is the request's `X-Correlation-ID` when the caller sent a safe one, and a new GUID otherwise. It is echoed in the response header.

An `[ApiController]` model that fails its validation attributes answers `400 PSO_VALIDATION_FAILED`. Each error lists the camelCase field and the message, never the rejected value. A body that isn't JSON answers `400 PSO_HTTP_INVALID_JSON`.

In your own code, throw `PsoProblemException` for an expected failure. Its `detail` is shown to the caller, so write it for them:

```csharp title="src/Billing/Services/InvoiceService.cs (excerpt)"
using Pso.Problems;

if (invoice.Paid)
    throw PsoProblemException.Conflict($"invoice {invoice.Number} is already paid");
if (amount <= 0)
    throw new PsoProblemException("validation_failed", "the amount is not valid",
        [new FieldProblem("must be greater than 0", "amount")]);
```

The first argument is a kind from the shared catalog (`not_found`, `conflict`, `bad_request`, `validation_failed`, ...). Any other exception becomes `500 PSO_INTERNAL_ERROR`. Its type and stack are logged, redacted, and the caller learns nothing about it.

## CORS

CORS is off until you list the origins. Browsers normally reach services through the orchestrator, so most services never need it.

| Variable | Meaning |
|---|---|
| `PSO_CORS_ALLOWED_ORIGINS` | comma-separated exact origins, such as `https://shop.example.com`; `*` is refused at start-up |

With origins configured, the default policy allows `GET`, `POST`, `PUT`, `PATCH` and `DELETE`, and the request headers `Authorization`, `Content-Type` and `X-Correlation-ID`. It doesn't allow credentials (cookies). The CORS middleware runs before authentication, so a preflight is answered without a token.

## Security headers

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `Cache-Control: no-store`, unless your endpoint set one of them. The `Server` header is removed. Set your own `Cache-Control` on a response that may be cached.

## TLS and mutual TLS

| Variable | Meaning |
|---|---|
| `PSO_TLS_CERT_FILE`, `PSO_TLS_KEY_FILE` | PEM certificate and key; together they switch Kestrel to HTTPS (TLS 1.2 and 1.3) |
| `PSO_TLS_CLIENT_CA_FILE` | the authority whose client certificates are accepted (chain built against it only, `clientAuth` usage required) |
| `PSO_TLS_CLIENT_AUTH` | `require`: a connection without a valid client certificate is refused; otherwise a certificate is requested but optional |

In containers, the infrastructure engine mounts the service's certificate and sets these variables ([TLS and mTLS](/security/tls-and-mtls)). Mutual TLS proves *which workload* is connecting. It doesn't authorize a request: the kit has no certificate-to-identity mapping, so every endpoint still needs its token. For calls this service makes, and for the service credentials it can present, see the [HTTP client](/backends/dotnet/http-client) and [service identity](/security/service-identity).

## Common mistakes

- Setting only `PSO_JWT_JWKS_URI` and expecting the service to start. All three settings are required together.
- Adding `[AllowAnonymous]` to a controller to make one action public. It opens every action of that controller. Put it on the action.
- Returning `BadRequest("...")` with a plain string. Throw `PsoProblemException`, so clients get one error format.
- Treating a verified client certificate as authorization.

## Next steps

- [HTTP client](/backends/dotnet/http-client): calling another service with or without the caller's token
- [Authorization](/security/authorization): scopes and roles across the workspace
