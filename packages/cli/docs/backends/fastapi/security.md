---
title: FastAPI security
description: Deny-by-default access rules as FastAPI dependencies, JWT validation in the PSO SDK, scopes and roles, problem responses, security headers, CORS, inbound TLS and service identity.
order: 4
keywords: [fastapi, security, jwt, jwks, require, principal, public, scopes, roles, problem details, rfc 9457, cors, tls, mtls, deny by default]
related: [backends/fastapi/configuration, backends/fastapi/http-client, microservices/security-integration, security/authentication, security/authorization, security/service-identity]
---
Security in a FastAPI service is three FastAPI dependencies and one rule: **every route declares who may call it, or the application does not start**. The token itself is validated by the PSO SDK (`pso.security`) with PyJWT and `cryptography`; PSO implements no cryptographic primitive.

## Declaring access

| Dependency | Meaning |
|---|---|
| `require("a:read", "a:write")` | an authenticated caller with **all** the listed scopes |
| `require("a:write", roles=("admin", "editor"))` | all the scopes **and** at least one of the roles |
| `require()` | any authenticated caller |
| `principal` | any authenticated caller, and the route receives the `Principal` |
| `public` | no token needed; say so explicitly |

Attach them to a route, or to a router so every route inherits them. Requirements accumulate: a route on a router that requires `invoices:read` and that itself requires `invoices:write` needs both scopes.

```python title="app/routers/invoices.py (your code)"
from fastapi import APIRouter, Depends

from pso_fastapi import Principal, principal, require

router = APIRouter(prefix="/invoices", dependencies=[Depends(require("invoices:read"))])


@router.get("/mine")
async def mine(p: Principal = Depends(principal)) -> dict[str, object]:
    return {"subject": p.subject, "scopes": sorted(p.scopes)}


@router.post("/{invoice_id}/void",
             dependencies=[Depends(require("invoices:write", roles=("billing-admin",)))])
async def void(invoice_id: str) -> dict[str, str]:
    return {"voided": invoice_id}
```

`Principal` carries `subject`, `issuer`, `audiences`, `scopes`, `roles`, `expires_at` and the validated `claims`, with `has_scope()` and `has_role()` for decisions inside your code. Use them for rules that depend on data, such as "only the owner may read this invoice"; keep the coarse rule in the dependency so it is visible in the route table.

### Why a forgotten rule stops the application

When the lifespan starts it walks every route, router dependencies included. A route with none of the three markers is refused:

```python title="what not to write"
@router.get("/open")
async def open_() -> dict[str, str]:
    return {}
```

```text evidence="expected"
invalid PSO configuration:
 - route GET /open declares no access rule: add Depends(require(...)), Depends(principal) or Depends(public)
```

An endpoint can therefore never be published by forgetting a decorator. The probes `/health/live`, `/health/ready` and `/metrics` are registered as `public` by `pso.install(app)`.

### The decision is made before the body is read

The PSO middleware matches the request to its route and enforces the route's rules **before** FastAPI parses or validates the body. An anonymous caller learns nothing from validation errors, and a large body from an unauthorized caller is never read. A path that matches no route answers `401` to an anonymous caller and the router's `404` or `405` to an authenticated one, so route names cannot be probed without a token.

## JWT validation

| Variable | Default | Rule |
|---|---|---|
| `PSO_JWT_ISSUER` | none | exact match (a trailing slash is a different issuer) |
| `PSO_JWT_AUDIENCE` | none | the token's `aud` (a string or a list) must contain it |
| `PSO_JWT_JWKS_URI` | none | `https`, or `http` on loopback in development; no credentials; redirects never followed |
| `PSO_JWT_ALGORITHMS` | `ES256,RS256` | asymmetric only; `none` and HMAC are refused at start-up |
| `PSO_JWT_ROLES_CLAIM` | `roles` | a dotted path such as `realm_access.roles` |
| `PSO_JWT_CLOCK_SKEW_SECONDS` | `30` | 0 to 300 |
| `PSO_JWT_JWKS_CA_FILE` | none | private certificate authority of the identity provider |
| `PSO_JWT_JWKS_PRIVATE_HOSTS` | none | `host:port` approvals for a JWKS endpoint on a private network |

Every token must be signed by a key from the JWKS with an allowed algorithm, have the issuer and audience, an `exp` that has not passed, a valid `nbf`, and a non-empty `sub`. Tokens larger than 8 KiB are refused without being parsed. Scopes are the union of `scope` and `scp`.

- **None of the three settings:** the service starts, and every token is rejected with `401`. A fresh service is closed, not open.
- **Some but not all, or an invalid value:** the service does not start.
- **`PSO_ENV=production` without them:** the service does not start.

`pso dev` in a workspace without `pso.infra.json` supplies a development identity, and `pso dev:token --scopes products:read` signs a token for it. With an infrastructure contract the identity provider of the environment is used ([Security integration](/microservices/security-integration)).

### Revocation and introspection

Two opt-in checks run after the signature is validated, with the same rules as the orchestrator and Spring Boot ([Authentication](/security/authentication#revocation-list-and-token-introspection)):

- `PSO_JWT_REVOCATION_FILE`: a JSON list of revoked `jti` values and subjects, reloaded every `PSO_JWT_REVOCATION_RELOAD_SECONDS` (default 5). It must be valid at start-up; an invalid replacement keeps the last good list.
- `PSO_JWT_INTROSPECTION_URI` with `_CLIENT_ID` and `_CLIENT_SECRET` (or `_CLIENT_SECRET_FILE`): RFC 7662, with `_TIMEOUT_MS`, cache TTLs and `_ON_FAILURE` (`closed` by default).

A refused token gets the ordinary `401`. Because introspection waits on the network, the integration runs that verification in the thread pool so the event loop keeps serving other requests.

## Problem responses

Every error leaves the service as an RFC 9457 problem with `application/problem+json`, the same members and codes as every other runtime ([Error standard](/reference/error-standard)):

| Situation | Status and code |
|---|---|
| no token, or an invalid one | `401` `PSO_AUTH_UNAUTHORIZED`, with `WWW-Authenticate: Bearer` (missing) or `Bearer error="invalid_token"` |
| a scope or role missing | `403` `PSO_AUTH_FORBIDDEN` |
| Pydantic validation | `400` `PSO_VALIDATION_FAILED` with `errors[].field` and `.message`; rejected values are never echoed |
| a body that is not JSON | `400` `PSO_HTTP_INVALID_JSON` |
| an unexpected exception | `500` `PSO_INTERNAL_ERROR`; the cause is logged with the correlation id, never returned |

What a client receives for a request without a token (observed with `pso dev`; the correlation id varies):

```http evidence="expected"
HTTP/1.1 401 Unauthorized
content-type: application/problem+json
x-correlation-id: 139cb915-8590-4532-a39e-d96fc0fa962b
www-authenticate: Bearer

{"type":"urn:pso:problem:auth-unauthorized","title":"Authentication required","status":401,"detail":"Valid credentials are required to access this resource.","instance":"/billing/products","code":"PSO_AUTH_UNAUTHORIZED","correlationId":"139cb915-8590-4532-a39e-d96fc0fa962b","error":"unauthorized"}
```

Raise your own problems with `ProblemException` and a kind from the catalog. The `detail` is shown to the caller, so it must not contain internal information:

```python title="app/services/invoice_service.py (your code)"
from pso_fastapi import FieldProblem, ProblemException


def ensure_payable(total: float, paid: bool) -> None:
    if paid:
        raise ProblemException("conflict", "the invoice is already paid")
    if total <= 0:
        raise ProblemException("validation_failed",
                               errors=[FieldProblem("must be greater than 0", "total")])
```

## Security headers

Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `Cache-Control: no-store`, plus the correlation id. The production server (`python -m pso_fastapi.serve`) sends no `Server` header; the development reloader still adds `server: uvicorn`.

## CORS

The FastAPI integration applies **no CORS policy**. `PSO_CORS_ALLOWED_ORIGINS` is read and a wildcard is refused at start-up, but no middleware uses the value. In a PSO workspace browsers reach services through the orchestrator on one origin, so a service normally needs none. If a browser must call the service directly, add Starlette's middleware after `pso.install(app)`, with exact origins:

```python title="app/main.py (your addition, after pso.install(app))"
from fastapi.middleware.cors import CORSMiddleware

app.add_middleware(CORSMiddleware, allow_origins=["https://shop.example.com"],
                   allow_methods=["GET", "POST"],
                   allow_headers=["Authorization", "Content-Type"])
```

Added last, it is the outermost middleware, so a preflight `OPTIONS` is answered before the access decision and needs no token. CORS is a browser rule, not authentication.

## Inbound TLS and mutual TLS

`python -m pso_fastapi.serve` (the image's server) serves TLS when `PSO_TLS_CERT_FILE` and `PSO_TLS_KEY_FILE` are set, and requires client certificates signed by `PSO_TLS_CLIENT_CA_FILE` when `PSO_TLS_CLIENT_AUTH=require`. The infrastructure engine sets them for containers, mutual TLS when the service is declared with it ([TLS and mTLS](/security/tls-and-mtls)). The development reloader serves plain HTTP.

## Service identity

Calls this service makes to others carry the caller's token only when you pass it, or a token of the service's own (client credentials or token exchange) when the upstream is configured for it. That belongs to [HTTP client](/backends/fastapi/http-client#service-credentials).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `401` with a token that looks valid | issuer, audience or algorithm differ from the `PSO_JWT_*` values; or none of them is set |
| `403` | the token lacks a scope, or none of the roles (check `PSO_JWT_ROLES_CLAIM`) |
| `401` instead of `404` for a wrong path | no token: unmatched paths are denied to anonymous callers |
| a browser call fails with a CORS error | the integration has no CORS policy (see above) |

## Common mistakes

- Adding `public` to make a test pass. Use `TestIssuer` tokens instead ([Testing](/backends/fastapi/testing)).
- Trusting the orchestrator's check and dropping the rule in the service.
- Making decisions from `claims` you did not validate yourself, such as a custom claim another service added.
