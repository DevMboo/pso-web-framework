---
title: Django security
description: How a Django service validates bearer tokens, decides access with scopes and roles, answers with RFC 9457 problems and refuses an unsafe configuration, as pso-django implements it.
order: 4
keywords: [django, drf, jwt, jwks, scopes, roles, permissions, Public, require, PsoJwtAuthentication, problem details, system checks, cors, mtls]
related: [backends/django/configuration, backends/security-integration, security/authentication, security/authorization, security/transport/service-identity, reference/error-standard]
---
A Django service validates every token itself, even behind the orchestrator. The orchestrator's check is an early filter on the public entry point. The service is the owner of its data, so it decides with the same rules wherever the request comes from ([security integration](/backends/security-integration)).

The integration has three parts, all configured by the generated settings:

| Part | Where | Does |
|---|---|---|
| `pso_django.middleware.PsoMiddleware` | first in `MIDDLEWARE` | correlation id, limits, security headers, a `401` for unknown URLs without a valid token, problems for errors outside DRF |
| `pso_django.drf.PsoJwtAuthentication` | `DEFAULT_AUTHENTICATION_CLASSES` | validates the bearer token with the SDK's `JwtVerifier` |
| `pso_django.drf.Authenticated`, `Public`, `require(...)` | `DEFAULT_PERMISSION_CLASSES` and each view | deny by default; open or narrow one view at a time |

The token handling is PyJWT and `cryptography`. Nothing in PSO implements a cryptographic primitive.

## What a valid token is

```ini title="the identity provider, in the service's environment"
PSO_JWT_ISSUER=https://idp.example.com/realms/shop
PSO_JWT_AUDIENCE=pso-api
PSO_JWT_JWKS_URI=https://idp.example.com/realms/shop/protocol/openid-connect/certs
PSO_JWT_ALGORITHMS=ES256,RS256
```

`JwtVerifier` accepts a token only when all of this holds:

- the algorithm is asymmetric and listed in `PSO_JWT_ALGORITHMS` (default `ES256,RS256`); `none` and HMAC tokens never pass;
- the signing key is found by `kid` in the JWKS document, which is fetched over https (plain http only for a loopback host), without redirects, with a bounded time and size;
- the issuer matches exactly (a trailing slash is a different issuer), the audience contains `PSO_JWT_AUDIENCE`, `exp` and `nbf` hold within `PSO_JWT_CLOCK_SKEW_SECONDS` (default 30), and `sub` is not empty;
- the token is at most 8 KiB.

A JWKS endpoint on a private network address is refused unless its exact `host:port` is approved in `PSO_JWT_JWKS_PRIVATE_HOSTS`; `PSO_JWT_JWKS_CA_FILE` trusts a private certificate authority.

The three settings go together. Some of them set is a start-up error. None set means every token is refused (`401`), which keeps a fresh development service closed. With `PSO_ENV=production`, none set is a start-up error too.

Scopes are the union of the `scope` and `scp` claims. Roles come from the claim `PSO_JWT_ROLES_CLAIM` names (default `roles`; a dotted path such as `realm_access.roles` works for Keycloak).

### Revocation and introspection

Two opt-in checks run after the token is validated locally, with the same file format and rules as the orchestrator ([authentication](/security/authentication#revocation-list-and-token-introspection)):

- `PSO_JWT_REVOCATION_FILE`: a JSON list of revoked `jti` values and subjects, checked again every `PSO_JWT_REVOCATION_RELOAD_SECONDS`. It must be valid at start-up.
- `PSO_JWT_INTROSPECTION_URI` with `PSO_JWT_INTROSPECTION_CLIENT_ID` and a secret (`_CLIENT_SECRET` or `_CLIENT_SECRET_FILE`): an RFC 7662 request, cached, `closed` on failure unless `PSO_JWT_INTROSPECTION_ON_FAILURE=open`.

A token refused by either check gets the same `401` as an expired one; the reason is only logged.

## Decide access per view

Every DRF view needs a valid token unless it says otherwise. A view narrows access with `require(...)` or opens it with `Public`:

```python title="products/views_catalog.py"
"""Endpoints that show the PSO access levels: public, any valid token, scopes and a role."""

from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from products.models import Product
from pso_django.drf import Public, principal_of, require


class PriceList(APIView):
    """GET /billing/prices: public on purpose, reachable without a token."""

    permission_classes = [Public]

    def get(self, request: Request) -> Response:
        rows = Product.objects.filter(active=True).order_by("sku")
        return Response([{"sku": p.sku, "price": f"{p.price:.2f}"} for p in rows])


class Me(APIView):
    """GET /billing/me: the default permission (any valid token)."""

    def get(self, request: Request) -> Response:
        p = principal_of(request)
        assert p is not None  # the default permission already refused anonymous callers
        return Response({"subject": p.subject, "scopes": sorted(p.scopes)})


class Deactivate(APIView):
    """POST /billing/products/<id>/deactivate: products:write AND the admin role."""

    permission_classes = [require("products:write", roles=("admin",))]

    def post(self, request: Request, pk: str) -> Response:
        changed = Product.objects.filter(id=pk).update(active=False)
        return Response(status=204 if changed else 404)
```

```python title="products/urls.py"
from django.urls import path
from rest_framework.routers import SimpleRouter

from products.views import ProductViewSet
from products.views_catalog import Deactivate, Me, PriceList

router = SimpleRouter(trailing_slash=False)
router.register("products", ProductViewSet, basename="product")
urlpatterns = [
    path("prices", PriceList.as_view()),
    path("me", Me.as_view()),
    path("products/<uuid:pk>/deactivate", Deactivate.as_view()),
    *router.urls,
]
```

- `require("a", "b")` needs **every** listed scope. With `roles=(...)` it also needs **one** of the roles.
- `principal_of(request)` returns the validated `pso.security.Principal` (`subject`, `issuer`, `audiences`, `scopes`, `roles`, `expires_at`, `claims`), or `None`. `request.user` is a `PsoUser` built from it; there is no Django user table.
- DRF authenticates and checks permissions in `initial()`, before the body is parsed, so a caller without access never learns the shape of the body.
- A view set chooses per action in `get_permissions()`, as the generated `ProductViewSet` does: `products:read` for `list` and `retrieve`, `products:write` otherwise.

A missing or invalid token is `401`; a valid token without the scope or the role is `403`. The PSO testing library checks both with the real verifier ([testing](/backends/django/testing#call-the-api-with-a-token)).

### Outside DRF

A plain Django view (not DRF) gets no authentication from DRF. Validate the header yourself with `service().verifier.verify_header(request.META.get("HTTP_AUTHORIZATION"))`, which raises `pso.security.AuthenticationFailed`, and use `pso_django.middleware.json_body(request)` to read a JSON body or get a `400` problem. Prefer DRF views: the defaults then apply without code.

URLs that match no route are refused by `PsoMiddleware` with a `401` unless the request carries a valid token, so an anonymous caller cannot map the API by probing paths.

## Problems for every error

The DRF exception handler (`pso_django.drf.exception_handler`) and the middleware turn every error into an RFC 9457 problem with the PSO members (`type`, `title`, `status`, `detail`, `instance`, `code`, `correlationId`, `errors`), content type `application/problem+json`:

| Raised | Answer |
|---|---|
| no or invalid token | `401` `PSO_AUTH_UNAUTHORIZED`, `WWW-Authenticate: Bearer` (`Bearer error="invalid_token"` for a bad token) |
| a permission refused | `403` `PSO_AUTH_FORBIDDEN` |
| `serializer.is_valid(raise_exception=True)` failed | `400` `PSO_VALIDATION_FAILED`, one `errors[]` entry per field |
| a malformed JSON body | `400` `PSO_HTTP_INVALID_JSON` |
| `ProblemException("conflict", "...")` in your code | the kind's status and code (`409` `PSO_HTTP_CONFLICT`), with your detail |
| `pso.http.UpstreamError` from a call to another service | its kind ([HTTP client](/backends/django/http-client#errors)) |
| `Http404`, an unknown URL | `404` `PSO_HTTP_NOT_FOUND` |
| anything else | `500` `PSO_INTERNAL_ERROR`; the exception is logged, never returned |

Django's own error pages are replaced too (`handler404`, `handler500`, `handler400` and `handler403` in `config/urls.py`). Every response also carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `Cache-Control: no-store`, and no `Server` header. The catalog of kinds is shared by every runtime ([error standard](/reference/error-standard)).

## The system checks

`pso_django` registers Django system checks. They run before `runserver`, `migrate`, `pso build` (`manage.py check --deploy`) and the image's start, and they stop a service whose configuration would weaken security:

| Check | Refused |
|---|---|
| `pso.E001` | `DEFAULT_AUTHENTICATION_CLASSES` without `pso_django.drf.PsoJwtAuthentication` |
| `pso.E002` | a default permission that allows everything (`AllowAny`, `Public`) or none at all |
| `pso.E003` | an `EXCEPTION_HANDLER` other than `pso_django.drf.exception_handler` |
| `pso.E004` | `PsoMiddleware` is not the first `MIDDLEWARE` entry |
| `pso.E005` | `DEBUG` while `PSO_ENV=production` |
| `pso.W001` (warning) | `ALLOWED_HOSTS = ["*"]` in production |

To open a view, use `Public` on that view; never change the default.

## Transport and service identity

- **TLS and mutual TLS to the service** come from `PSO_TLS_CERT_FILE`, `PSO_TLS_KEY_FILE`, `PSO_TLS_CLIENT_CA_FILE` and `PSO_TLS_CLIENT_AUTH=require`; gunicorn (`pso_django.serve`) applies them. The infrastructure engine mounts the certificates ([TLS and mTLS](/security/transport/tls-and-mtls)).
- **Calls from the service** can carry the service's own token (client credentials or token exchange) per upstream, through `pso.http.SyncServiceClient` ([HTTP client](/backends/django/http-client#service-credentials), [service identity](/security/transport/service-identity)).

## CORS

Browsers normally reach a service through the orchestrator, on the shell's own origin, so a service needs no CORS. When a browser on another origin must call the service directly, list the origins in `PSO_CORS_ALLOWED_ORIGINS`: comma-separated, exact, with the scheme (a `*` is refused at start-up). Without the variable, no origin is allowed.

```text title="the service's environment" evidence="illustrative"
PSO_CORS_ALLOWED_ORIGINS=https://app.example.com,https://admin.example.com
```

The kit then applies the same policy as every PSO runtime:

- A listed origin is echoed in `Access-Control-Allow-Origin` (never `*`), with `Vary: Origin`, on every answer, problems included, so the page can read a `401` or a `403`.
- The methods are `GET`, `POST`, `PUT`, `PATCH` and `DELETE`; the headers are `Authorization`, `Content-Type` and the correlation header. Credentials (cookies) are never allowed: the token travels in `Authorization`.
- A preflight `OPTIONS` is answered with `204` before authentication, because a browser sends it without a token. An unlisted origin, method or header gets no CORS headers, and the browser blocks the real call.
- `PsoMiddleware` applies it: keep it first in `MIDDLEWARE`, and add no other CORS middleware.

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

## Limits

- `/metrics` and the probes are not protected by a token; keep them on the internal network.
- A Redis revocation set is supported by the orchestrator only; use the revocation file here.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| every request is `401`, even with a token | no `PSO_JWT_*` settings (every token is refused), or the issuer or audience differs from the token's; compare `iss` and `aud` exactly |
| `401` with `Bearer error="invalid_token"` for a token that looks right | expired, wrong `kid`, an algorithm not in `PSO_JWT_ALGORITHMS`, or refused by revocation or introspection (the log says which) |
| `403` | the token is valid but lacks a scope or the role the view requires |
| `SystemCheckError: ... (pso.E002)` | the default permission was opened; put `Public` on the one view instead |
| a public view still answers `401` | the request carries an invalid `Authorization` header: DRF authenticates before the permission runs, and a bad token is refused even on a public view |
