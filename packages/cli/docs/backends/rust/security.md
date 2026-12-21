---
title: Rust security
description: How a Rust service declares who may call each route, how it validates JWTs, what a refused request looks like, and the security the experimental runtime does not have yet.
order: 4
status: partial
keywords: [rust, security, jwt, jwks, scopes, roles, access, deny by default, cors, tls, mutual tls, experimental]
related: [backends/rust/configuration, backends/rust/overview, backends/security-integration, security/authentication, security/authorization]
---
> [!STATUS]
> **Not implemented:** token revocation lists (`PSO_JWT_REVOCATION_FILE`), RFC 7662 token introspection (`PSO_JWT_INTROSPECTION_URI`) and the ES512 algorithm in the experimental Rust runtime. A setting of either stops the start; use short-lived tokens, or a service of another runtime when a route needs them.

A Rust service is deny-by-default and checks every token itself. The orchestrator may check scopes early, but that check is a convenience: the service's own access rules decide ([Security integration](/backends/security-integration)).

## Declaring access

A module's routes are a `pso::routes!` table in its `routes.rs`. Each row is a method, a path, who may call it, and the handler. A row without an access rule is not a row: it does not compile.

```rust title="src/modules/products/routes.rs"
/// The routes of `/products`.
pub fn routes() -> Router<State> {
    pso::routes! {
        scopes = ["products:read", "products:write"];

        POST   "/products"      scopes("products:write") => controller::create,
        GET    "/products"      scopes("products:read")  => controller::list,
        GET    "/products/{id}" scopes("products:read")  => controller::find,
        PUT    "/products/{id}" scopes("products:write") => controller::update,
        DELETE "/products/{id}" scopes("products:write") => controller::delete,
    }
}
```

| Access in a row | Who passes |
|---|---|
| `public` | anyone, without a token |
| `authenticated` | any caller with a valid token |
| `scopes("a", "b")` | a valid token with **every** listed scope |
| `roles("admin", "support")` | a valid token with **one** of the listed roles |
| `scopes("orders:write") roles("admin")` | every scope, and one of the roles |

### What the table checks when it compiles

The mistakes that used to surface at start, or never, are compile errors on the row that has them:

- a method other than `GET`, `POST`, `PUT`, `PATCH` or `DELETE`;
- a path the router would refuse (no leading `/`, a trailing `/`, a parameter that is not a name or appears twice);
- two rows that serve the same requests (`/products/{id}` and `/products/{sku}` with the same method). A literal row and a parameter row do not clash: `/products/latest` is matched before `/products/{id}`;
- a scope or role no token can carry (a space or comma in a scope, a role outside `A-Z a-z 0-9 : . _ / -`), or the same one listed twice;
- with `scopes = [...]` at the top: a scope a row uses but the list does not declare (a typo), and a declared scope no row uses;
- a handler that does not exist, or does not take `(Arc<State>, Request)`. The Rust compiler reports it on the row.

A typo in a scope, for example:

```text evidence="verified"
error: scope "orders:wirte" is not declared in `scopes = [...]` (declared: orders:read, orders:write)
 --> src\bin\typo.rs:9:31
  |
9 |         POST "/orders" scopes("orders:wirte") => list,
  |                               ^^^^^^^^^^^^^^
```

The table expands to the `Router` builder, which you can also write by hand: `Router::new().get("/products", Access::scopes(&["products:read"]), controller::list)`. Either way the type requires an access rule for every route, and the router checks the whole table again when the service starts, including the routes merged from every module.

Scopes are the union of the token's `scope` and `scp` claims. Roles come from the claim path in `PSO_JWT_ROLES_CLAIM` (default `roles`; `realm_access.roles` for Keycloak).

### The decision is made before the body is read

The access rule is checked as soon as the request line and headers have arrived. A caller without the right token gets `401` or `403` before the service reads its body, parses JSON or opens a database session.

### Who is calling

In a handler, `request.principal()` is the authenticated caller (`None` on a public route). It holds `subject` (the `sub` claim), `issuer`, `scopes`, `roles` and every claim. Use it for rules a route table cannot express, such as "only the owner may read this order":

```rust title="a controller handler"
pub(super) async fn find(state: Arc<State>, request: Request) -> HandlerResult {
    let id: Uuid = request.param_as("id")?;
    let caller = request.principal().ok_or_else(Problem::unauthorized)?;
    let order = service::find(&state.db, id).await?;
    if order.owner != caller.subject && !caller.has_role("support") {
        return Err(Problem::forbidden());
    }
    Ok(Response::ok(&order))
}
```

## JWT validation

With `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and `PSO_JWT_JWKS_URI` set, a bearer token passes when all of these hold, in this order:

1. The token is at most 8 KiB. Its algorithm is asymmetric and in `PSO_JWT_ALGORITHMS` (default `ES256,RS256`); `none` and HMAC never pass. It names a key id and has no `crit` header.
2. The signature verifies with that key, before any claim is trusted.
3. `exp`, `iss`, `aud` and `sub` are present. `exp` and `nbf` hold within `PSO_JWT_CLOCK_SKEW_SECONDS` (default 30). The issuer is exactly the configured one (a trailing slash makes a different issuer). The audience contains the configured one. The subject is not empty.

The signing keys come from the JWKS endpoint:

- **When fetched.** On first use, again on an unknown key id (at most every 30 seconds), and every hour. A failed fetch keeps the keys already known, so a provider that is down for a moment does not log every user out.
- **Where from.** HTTPS only; plain HTTP is accepted only for a loopback provider in development. A private, link-local or cloud-metadata address is refused unless its `host:port` is listed in `PSO_JWT_JWKS_PRIVATE_HOSTS`. The connection goes to the address that was checked, so a second DNS answer cannot redirect it.
- **How.** No redirects, 5 seconds at most, 512 KiB at most. The certificate is checked against `PSO_JWT_JWKS_CA_FILE` when it is set, otherwise against the system's certificates (the production image installs them).

Without the JWT settings, every protected route answers `401`: the service fails closed. `pso dev` gives it a development identity, and `pso dev:token` issues tokens that identity signs. `pso dev:token --service <name>` gives a token with exactly the scopes that service's route tables use, to call it directly on its port.

## Problem responses

A refused request is an RFC 9457 problem with a PSO code and the correlation id, the same as in every runtime. The caller learns only that the token was refused; the reason (expired, wrong audience, unknown key) goes to the service log:

```http evidence="verified"
HTTP/1.1 401 Unauthorized
content-type: application/problem+json
www-authenticate: Bearer
x-correlation-id: 6844c137-5fb0-465f-87fd-7165fc62d90f

{"type":"urn:pso:problem:auth-unauthorized","title":"Authentication required","status":401,"detail":"Valid credentials are required to access this resource.","instance":"/catalog/products","code":"PSO_AUTH_UNAUTHORIZED","correlationId":"6844c137-5fb0-465f-87fd-7165fc62d90f","error":"unauthorized"}
```

A valid token without the scope gets `403` with `PSO_AUTH_FORBIDDEN`. An unknown path without a token also gets `401`, not `404`, so an anonymous caller cannot map the routes.

## Security headers

Every response carries `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `x-frame-options: DENY` and `cache-control: no-store`, and no `Server` header.

## CORS

Leave `PSO_CORS_ALLOWED_ORIGINS` empty. Browsers talk to the orchestrator, which serves the shells on its own origin, and the orchestrator calls the service server to server, where CORS does not apply. CORS is a rule for browsers: it never decides who can connect to the service. Mutual TLS and the network do (next section). Listing the orchestrator's origin would not protect anything; it would let a page on that origin call the service directly, around the orchestrator.

No browser origin is allowed unless it is listed in `PSO_CORS_ALLOWED_ORIGINS`. A listed origin is echoed back (never `*`), with the methods GET, POST, PUT, PATCH and DELETE and the headers `Authorization`, `Content-Type` and the correlation header. Credentials are never allowed. A wildcard in the setting stops the start.

## Inbound TLS and mutual TLS

Mutual TLS is what makes the orchestrator the only client that reaches the service: a connection without a certificate from the environment's authority is refused before any HTTP is read. In containers, `"mtls": true` on the service in `pso.infra.json` turns it on and gives the orchestrator its client identity. In `pso dev` the service listens on `127.0.0.1` only.

`PSO_TLS_CERT_FILE` and `PSO_TLS_KEY_FILE` (PEM) make the service listen with TLS 1.2 or 1.3 through rustls. `PSO_TLS_CLIENT_AUTH=require` with `PSO_TLS_CLIENT_CA_FILE` requires a client certificate issued by that authority (mutual TLS). The infrastructure engine writes these settings and the certificates for a service in a container stack.

## Troubleshooting

- **Every request is `401` with a token you trust.** Read the service log: the line of the refused request gives the reason. The usual causes are the issuer (`https://idp/realms/x` is not `https://idp/realms/x/`), the audience, or a JWKS endpoint the service cannot reach.
- **The start stops at `PSO_JWT_JWKS_URI: must use https`.** Use HTTPS, or a loopback address in development.
- **`403` with the right scope in the token.** The orchestrator and the service may read different claims: the scope must be in `scope` or `scp`, separated by spaces or commas.

## Common mistakes

- **Making a route public to test it.** Use `pso dev:token --scopes ...` instead. A public route is public in production too.
- **Checking a role inside a handler when the route table can say it.** Put the rule in `routes.rs`, where a reviewer reads all the routes together, and keep handler checks for rules that depend on the data.
- **Trusting a header such as `X-User-Id`.** The caller is `request.principal()`, from a verified token, and nothing else.
