---
title: Protect an API with JWT scopes
description: How the generated Product API is protected - Keycloak declared by pso infra:init, the jwt guard in .app, public and guarded routes in ROUTES.pso.ts, the same token and scopes checked again by your backend (Spring Boot, ASP.NET Core, Laravel, FastAPI or Django) - and how to tell 401 from 403 with real answers.
order: 3
keywords: [tutorial, jwt, keycloak, scopes, public routes, authorization, 401, 403, infra:token, deny by default, spring boot, asp.net core, laravel, fastapi, django]
related: [security/authentication, security/authorization, security/secure-routing, tutorials/first-application, concepts/structure/reference-crud, operations/engine/identity-reconciliation]
---

Every route of a PSO orchestrator is denied unless `ROUTES.pso.ts` declares who may call it, and every microservice checks the
token again: the service does not trust the orchestrator's network position as proof of identity. This tutorial uses the generated
Product API, so nothing is written by hand: you read the declarations, start the workspace with its identity provider, and send
requests as two development users with different scopes. Choose your backend with the selector at the top of the page.

```flow title="Where a request can be refused"
[edge] TLS -> [gateway] the route exists? -> a valid token? (401) -> the route's scope? (403) -> [catalog] a valid token again? (401) -> the endpoint's scope again? (403) -> the business rules
```

## 1. The workspace

```bash tech="spring"
pso create workspace shop
cd shop
pso create service catalog
pso create orchestrator gateway --runtime pso
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
```

```bash tech="dotnet"
pso create workspace shop
cd shop
pso create service catalog --runtime dotnet
pso create orchestrator gateway --runtime pso
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
```

```bash tech="laravel"
pso create workspace shop
cd shop
pso create service catalog --runtime laravel
pso create orchestrator gateway --runtime pso
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
```

```bash tech="fastapi"
pso create workspace shop
cd shop
pso create service catalog --runtime fastapi
pso create orchestrator gateway --runtime pso
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
```

```bash tech="django"
pso create workspace shop
cd shop
pso create service catalog --runtime django
pso create orchestrator gateway --runtime pso
pso infra:init --identity keycloak --runtime docker --users "ana,bob:products:read"
```

`infra:init` writes `pso.infra.json`: a local environment on Docker with a Keycloak realm that PSO generates and reconciles. The
development users are declared there, not in code: `ana` receives every scope the routes declare (`products:read`, `products:write`),
`bob` only `products:read`. The issuer, the audience and the key source of each project are generated into `.infra/` when the
environment is applied (`pso infra:plan` lists them as `env:gateway` and `env:catalog`); you never write them into source. Every
project reads them from the same variables, `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` and `PSO_JWT_ALGORITHMS`,
whatever its language.

## 2. Read the declarations

The orchestrator's application-wide guard is generated in `src/.app/guards/`:

```ts title="orchestrators/gateway/src/.app/guards/jwt.guard.ts"
import { JwtGuard } from "@pso/security";

// Authentication policy for every route that uses the "jwt" guard.
// Keys, issuer, audience and algorithms are declared in pso.config.json (security.authentication.*)
// and validated before the application starts. Run `pso security:validate` to check that configuration and `pso security:policy` to see the effective policy of every route.
export default JwtGuard.create();
```

The module's routes decide which URL exists and who may call it. One route is intentionally public; the others name the guard and
the scope:

```ts title="orchestrators/gateway/src/modules/products/routes/ROUTES.pso.ts"
    { method: "GET", path: "/products/options", controller: ProductController, action: "options", security: { public: true } },
    { method: "GET", path: "/products", controller: ProductController, action: "list", security: { guard: "jwt", scopes: ["products:read"] }, metadata: { services: ["catalog"] }, responses: { 200: "ProductPageResponse", 400: "problem", 401: "problem", 403: "problem" } },
    { method: "POST", path: "/products", controller: ProductController, action: "create", security: { guard: "jwt", scopes: ["products:write"] }, metadata: { services: ["catalog"] }, responses: { 201: "ProductResponse", 400: "problem", 409: "problem" } },
```

A decorator on the controller cannot weaken this policy, a route that is both public and guarded is an error, and a route that is
not listed does not exist.

The service repeats both checks, because a service never trusts that a request came through the orchestrator. Two pieces do it: the
PSO kit validates the token on **every** endpoint (deny by default: an endpoint has to open itself explicitly), and each endpoint
names the scope it needs.

```yaml tech="spring" title="services/catalog/src/main/resources/application.yml (pso.security)"
  security:
    jwt:                       # tokens are validated here with the issuer's public keys; the service never trusts the caller
      jwks-uri: ${PSO_JWT_JWKS_URI:}
      issuer: ${PSO_JWT_ISSUER:}
      audience: ${PSO_JWT_AUDIENCE:}
      algorithms: ${PSO_JWT_ALGORITHMS:ES256,RS256}
# the PSO security starter adds a filter chain that requires a valid token for every request;
# ProductController then declares the scope per method:  @PreAuthorize("hasAuthority('SCOPE_products:write')")
```

```csharp tech="dotnet" title="services/catalog/src/Catalog/Program.cs"
// PSO: configuration from the PSO environment, Kestrel TLS / mutual TLS, JWT validation and deny-by-default authorization, RFC 9457
// problems, the redacted JSON log, rate limiting, service clients, health checks and (when enabled) PSO Dispatch as a hosted service.
var pso = builder.AddPso();
// ...
var app = builder.Build();
app.UsePso();
app.MapPsoGroup().MapControllers(); // every endpoint under the service prefix (PSO_SERVICE_PREFIX)
// AddPso sets a fallback authorization policy that requires an authenticated user on every endpoint;
// ProductsController then declares the scope per action:  [RequireScopes("products:write")]
```

```php tech="laravel" title="services/catalog/bootstrap/app.php"
// PSO hooks into Laravel's own application configuration: the service prefix (PSO_SERVICE_PREFIX), the PSO middleware (correlation,
// limits, deny-by-default authentication, scopes) and RFC 9457 problems for every error.
return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__ . '/../routes/api.php', commands: __DIR__ . '/../routes/console.php', apiPrefix: Pso::prefix())
    ->withMiddleware(fn (Middleware $m) => Pso::middleware($m))
    ->withExceptions(fn (Exceptions $e) => Pso::exceptions($e))
    ->create();
// Pso::middleware puts pso.auth on every api route; routes/api.php then declares the scope per group:
//   Route::middleware('pso.scopes:products:write')->group(...)
```

```python tech="fastapi" title="services/catalog/app/main.py"
pso = Pso.from_environment(project_dir=Path(__file__).resolve().parents[1], service="catalog")
app = FastAPI(title="catalog", lifespan=pso.lifespan, docs_url=None if pso.settings.production else "/docs", redoc_url=None, openapi_url=None if pso.settings.production else "/openapi.json")
pso.install(app)
# pso.install refuses to start the application when a route declares no access rule:
#   route ... declares no access rule: add Depends(require(...)), Depends(principal) or Depends(public)
# app/routers/products.py declares the scope per route:  dependencies=[Depends(require("products:write"))]
```

```python tech="django" title="services/catalog/config/settings.py"
MIDDLEWARE = [
    "pso_django.middleware.PsoMiddleware",  # first: correlation, limits, problems, access log
    "django.middleware.security.SecurityMiddleware",
    "django.middleware.common.CommonMiddleware",
]

REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": ["pso_django.drf.PsoJwtAuthentication"],
    "DEFAULT_PERMISSION_CLASSES": ["pso_django.drf.Authenticated"],  # deny by default
    "EXCEPTION_HANDLER": "pso_django.drf.exception_handler",
    # ...
}
# products/views.py then declares the scope per action:  return [require(scope)()] in get_permissions
```

Each framework expresses "deny by default" in its own idiom, with the same result: an endpoint that says nothing is closed. Opening
one is an explicit, visible line (`security: { public: true }` in the orchestrator, `[AllowAnonymous]`, `->withoutMiddleware('pso.auth')`,
`Depends(public)` or the `Public` permission in the services), easy to find in a review.

`pso security:policy` prints the effective policy of the orchestrator's routes and of each service without starting anything. The
last line comes from reading the service's code: it reports `NOT deny-by-default` when a service is not wired to its kit's security.

```text evidence="verified"
default: deny
GET     /products                guarded:jwt scopes=[products:read]  -> catalog
POST    /products                guarded:jwt scopes=[products:write]  -> catalog
DELETE  /products/:id            guarded:jwt scopes=[products:write]  -> catalog
GET     /products/:id            guarded:jwt scopes=[products:read]  -> catalog
PUT     /products/:id            guarded:jwt scopes=[products:write]  -> catalog
GET     /products/options        public  -> (orchestrator)
service catalog: deny by default
```

The output is the same for the five backends.

Studio's **Security** page shows the same policy, and the configuration the orchestrator will start with:

![PSO Studio Security page: six routes, five protected with scopes, one public, none without a policy; the authentication configuration is valid for development, with the Keycloak issuer, the audience pso-api, RS256 and the JWKS key source](@/assets/screenshots/tutorial-security.png)

*PSO Studio, Security page, after `pso docker:up`. The issuer, audience and key set are the ones the infrastructure engine generated for the orchestrator; no secret value is shown.*

## 3. Start it and send requests

```bash
pso docker:up --vendor
```

`docker:up` applies the environment (certificate authority, certificates, the realm with the two users, the database password, the
environment of each project), builds the images and starts PostgreSQL, Keycloak, `catalog`, `gateway` and the edge. Then, in
PowerShell:

```powershell
$ANA = pso infra:token --user ana
$BOB = pso infra:token --user bob
$API = "https://api.pso.localhost:8443"
$CA = ".infra/ca/local/ca.crt"
curl.exe --ssl-no-revoke --cacert $CA "$API/products/options"
curl.exe --ssl-no-revoke --cacert $CA "$API/products"
curl.exe --ssl-no-revoke --cacert $CA -H "authorization: Bearer $BOB" -H "content-type: application/json" `
  -d '{"sku":"KB-100","name":"Keyboard KB-100","price":"49.90","active":true}' "$API/products"
curl.exe --ssl-no-revoke --cacert $CA -H "authorization: Bearer $ANA" -H "content-type: application/json" `
  -d '{"sku":"KB-100","name":"Keyboard KB-100","price":"49.90","active":true}' "$API/products"
```

`--ssl-no-revoke` is for Windows `curl.exe` only: it skips a revocation check that a local certificate authority cannot answer
([why](/tutorials/first-application#6-call-the-api)); TLS is still verified against the authority. On macOS or Linux use `curl` without it.

`infra:token` obtains a real token for a declared development user from the environment's Keycloak; it is refused for a production
environment. The answers of a real run of the generated workspace ([all recorded answers](/concepts/structure/reference-crud#requests-and-answers)):

```text evidence="verified"
GET /products/options                         (no token)
200 {"sort":["sku","name","price","createdAt","updatedAt"],"directions":["asc","desc"],"filters":["sku","name","active"],"maxPageSize":100,"defaultPageSize":20}

GET /products                                 (no token)
401 {"type":"urn:pso:problem:auth-unauthorized","title":"Authentication required","status":401,"detail":"Valid credentials are required to access this resource.","code":"PSO_AUTH_UNAUTHORIZED","error":"unauthorized","instance":"/products","correlationId":"07ecab4f-cb24-4c42-bfe6-603eb9e49478"}

POST /products  (token with products:read only)
403 {"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/products","correlationId":"6e486629-9a7e-413a-a87b-75393fc7e087"}
```

These answers are the same with each of the five backends: the recorded runs of [Build your first application](/tutorials/first-application) sent
the same requests to a Spring Boot, ASP.NET Core, Laravel, FastAPI and Django `catalog`. With `ana`'s token the same `POST` answers `201` with a `Location` header. The `401` and the `403` are decided by the orchestrator
before any module code runs and before `catalog` is called. The body never says which check failed; the orchestrator's log does,
with the same `correlationId` (`pso docker:logs gateway`):

```text evidence="expected"
WARN  [security] authentication failed  reason=missing_header route="GET /products"
WARN  [security] authorization denied  missing=scope:products:write route="POST /products"
```

In Studio (`pso studio`, API Client, **Reference requests**) the same requests are sent with a development user; the token is
obtained by Studio's server and never shown.

![PSO Studio API Client: POST /products as bob answered 403 Forbidden with the PSO_AUTH_FORBIDDEN problem, and the history showing the previous POST as ana with 201](@/assets/screenshots/tutorial-api-client-403.png)

*PSO Studio, API Client: the same `POST /products` as `bob` is refused with `403` `PSO_AUTH_FORBIDDEN`; the history below shows `ana`'s `201` a moment before.*

## 401 or 403: a quick guide

| Check | 401 | 403 |
|---|---|---|
| is a token present and well-formed? | no | yes |
| is it signed by a key you trust, with the right issuer and audience, unexpired? | no | yes |
| does it carry the scope or role the route needs? | not evaluated | **no** |

## Variations

| You want | Do |
|---|---|
| another scope for a route | change `scopes` in `ROUTES.pso.ts` and the scope check of the service action (`@PreAuthorize`, `[RequireScopes]`, `pso.scopes:`, `require(...)`); the next reconciliation (`pso docker:up`) gives `ana`, the user declared without explicit scopes, the new scope in Keycloak; a user declared with scopes keeps exactly those |
| another development user | `pso infra:init --users "ana,bob:products:read,carol:products:write" --force`, then `pso docker:up` |
| a role instead of a scope | `security: { guard: "jwt", roles: ["admin"] }` |
| a route without a token | `security: { public: true }`; `pso security:check` reports every public route (`SEC004`) so it stays a decision |
| your own identity provider | `identity.provider: "external"` in `pso.infra.json` ([the infrastructure contract](/operations/engine/contract)) |
| a custom verifier | a custom guard with an explicit `custom` provider declaration ([authentication](/security/authentication)) |
| an orchestrator run as a process, without the infrastructure engine | the `PSO_JWT_*` variables in its `.env` and `pso idp:dev` for tokens ([authentication](/security/authentication), [keys and PEM](/security/transport/keys-and-pem)) |

## Common mistakes

- Making a route public to get past a `401`.
- Using one broad scope for every route.
- Changing a scope in `ROUTES.pso.ts` and not in the service controller: the orchestrator lets the call through, the service answers
  `403`. Both check, on purpose.
- Pasting a real token into a ticket or into documentation.

## Troubleshooting

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| `pso security:check` reports `SEC005` for `gateway` | it reads `pso.config.json` and the shell's environment; with the infrastructure engine the verifier settings are generated into the environment of each project when it is applied | `pso infra:plan` (`env:gateway`) | `pso docker:up`; or set `PSO_JWT_*` for a process run |
| `security:policy` prints `service catalog: NOT deny-by-default` | the service is no longer wired to its kit's security (`SEC006` names what is missing) | `pso security:check` | restore the wiring shown in step 2 for your backend |
| every request is `401`, even with a token | the token comes from another issuer or audience | decode the token's `iss` / `aud`; `pso infra:token --user <name>` | use a token of this environment's identity provider |
| `403` with `ana` after adding a scope | the realm was not reconciled yet | `pso infra:plan` (identity) | `pso docker:up` again |
| `infra:token` refuses the user | the user is not declared in `pso.infra.json` | the `users` of the identity | `pso infra:init --users ... --force` |
| the orchestrator will not start: `PSO_SEC_MISSING`, `PSO_SEC_ALGORITHM` or `PSO_SEC_JWKS_INSECURE` | incomplete or unsafe JWT settings | the log's `code` | [Why the orchestrator refuses to start](/reference/startup-failures) has each one reproduced |
