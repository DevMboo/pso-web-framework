---
title: NestJS security
description: How a NestJS service declares who may call each route, how it validates JWTs itself, what a refused request looks like, body validation, TLS and mutual TLS, and the revocation list and token introspection.
order: 4
keywords: [nestjs, security, jwt, jwks, scopes, roles, RequireScopes, RequireRoles, Public, Authenticated, deny by default, revocation, introspection, cors, tls, mutual tls, experimental]
related: [backends/nestjs/configuration, backends/nestjs/overview, backends/security-integration, security/authentication, security/authorization]
---
> [!STATUS]
> **Implemented and verified (experimental).** The token cases every PSO runtime shares, scopes, roles, TLS and mutual TLS are tested against the running service, and the refusals were repeated on a generated service in `pso dev`.

A NestJS service is deny-by-default and validates every token itself. The orchestrator may check scopes early, but that check is a convenience: a request that reaches the service another way meets the same rules ([Security integration](/backends/security-integration)). The verification is `@pso/security`, the package the orchestrator uses.

## Declaring access

Each route says who may call it, with a decorator on the method or on the whole controller:

```typescript icon="nestjs" title="src/modules/products/controllers/products.controller.ts"
@Controller("products")
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get(":id")
  @RequireScopes("products:read")
  find(@Param("id", uuid()) id: string) {
    return this.products.find(id);
  }

  @Post()
  @RequireScopes("products:write")
  async create(@Body() body: ProductRequest) {
    const product = await this.products.create(body);
    return created(product, `products/${product.id}`);
  }
}
```

| Decorator | From | Who passes |
|---|---|---|
| `@RequireScopes("a", "b")` | `@pso/security` | a valid token with **every** listed scope |
| `@RequireRoles("admin", "support")` | `@pso/security` | a valid token with **one** of the listed roles |
| `@Authenticated()` | `@pso/nestjs` | any caller with a valid token |
| `@Public()` | `@pso/nestjs` | anyone, without a token |

What the class and the method declare adds up. A route that declares nothing does not answer `403` one day in production: the service does not start.

```text evidence="verified"
{"ts":"2026-12-29T01:13:42.789Z","level":"fatal","msg":"routes without a safe declaration:\n - ProductsController.list (GET) does not say who may call it: add @RequireScopes(\"...\"), @RequireRoles(\"...\"), @Authenticated() or @Public()\nnothing was started","component":"startup"}
```

The same check refuses `@Public()` together with a rule that needs a caller, and a `@Body()` whose type is not a DTO.

## The caller

`@CurrentPrincipal()` from `@pso/nestjs` gives a method the verified caller. It has the subject, the scopes and the roles, never the token:

```typescript icon="nestjs" title="a controller method (your code)"
@Get("mine")
@RequireScopes("orders:read")
mine(@CurrentPrincipal() caller: Principal) {
  return this.orders.of(caller.subject);
}
```

A scope says what a caller may do, not which rows are theirs. Check ownership in the service, with the caller's subject.

## How a token is validated

The signature with a key of the JWKS (`kid` and algorithm must match), the exact issuer, the audience, `exp`, `nbf` and `sub`. Only asymmetric algorithms are accepted. The JWKS endpoint must be HTTPS, and a private address needs an approval in `PSO_JWT_JWKS_PRIVATE_HOSTS`.

Access is decided before the body is read, so a caller without the right to a route cannot make the service parse anything. A path that does not exist also asks for a token first: `401` without one, `404` with one.

## What a refused request looks like

Every refusal is an RFC 9457 problem, the same as in every PSO runtime. A token without the scope, sent directly to the service:

```http evidence="expected"
HTTP/1.1 403 Forbidden
content-type: application/problem+json; charset=utf-8

{"type":"urn:pso:problem:auth-forbidden","title":"Access denied","status":403,"detail":"The authenticated caller is not allowed to perform this operation.","code":"PSO_AUTH_FORBIDDEN","error":"forbidden","instance":"/catalog/products","correlationId":"53e08468-0cfa-4ffc-84d2-01315ce9549c"}
```

| Status | When |
|---|---|
| `400` | malformed JSON, a broken DTO rule, an unknown member, a bad path or query value; `errors` lists every field |
| `401` | no token, or one that is not valid. The reason is in the log, not in the answer |
| `403` | a valid token without the scope or role |
| `404`, `405` | no such path, or not with this method |
| `413`, `415` | a body over the limit, or not JSON |
| `429` | over the rate limit, with `Retry-After` |
| `500` | an unexpected error. The answer says nothing about the cause; the log has it, with the correlation id |

## Validating input

A request body is a class with `@Dto()` and the rules of `@pso/http`, as in the orchestrator. A member that is not declared is refused, so a client cannot set a field you did not offer:

```typescript icon="nestjs" title="src/modules/products/dto/request/product.dto.ts"
@Dto()
export class ProductRequest {
  @Required() @StringField() @Trimmed() @MinLength(3) @MaxLength(64) @Pattern(/^[A-Z0-9][A-Z0-9-]*[A-Z0-9]$/)
  sku!: string;

  /** default true for a new product; an update without it keeps the current value */
  @Optional() @BooleanField()
  active?: boolean;
}
```

`check({ ... })` and `uuid()` from `@pso/nestjs` do the same for a path or query value: `@Query("size", check({ type: "integer", min: 1, max: 100, default: 20 }))`.

## TLS and mutual TLS

`PSO_TLS_CERT_FILE` and `PSO_TLS_KEY_FILE` make the service serve HTTPS. With `PSO_TLS_CLIENT_AUTH=require` and `PSO_TLS_CLIENT_CA_FILE`, a connection without a certificate of that authority is refused during the handshake, before any HTTP. The infrastructure engine sets them from the workspace's authority; `"mtls": true` on the service in `pso.infra.json` adds the client certificate ([Transport](/security/transport/tls-and-mtls)).

## Revocation list and token introspection

Both are off by default and run after the local validation. A refused token gets the same `401`.

| Setting | What it does |
|---|---|
| `PSO_JWT_REVOCATION_FILE` | a JSON list of revoked token ids and subjects, read again when it changes |
| `PSO_JWT_INTROSPECTION_URI`, `PSO_JWT_INTROSPECTION_CLIENT_ID`, `PSO_JWT_INTROSPECTION_CLIENT_SECRET` | asks the identity provider whether the token is still active (RFC 7662) |
| `PSO_JWT_INTROSPECTION_ON_FAILURE` | `closed` (default): no answer is a `401`; `open` accepts the locally validated token |

The commented lines in `services/<name>/.env.development` list the other settings and their defaults.

## What NestJS features change

A guard of your own (`@UseGuards`) runs after PSO's, so it can refuse more and never less. Do not register a global `ValidationPipe` or exception filter: PSO's already do that work, and an answer from another filter is not a PSO problem.

## Common mistakes

- **Making a route public to test it.** Sign a token: `pso dev:token --service catalog`, or `TestIssuer` in a test.
- **Trusting the orchestrator's check.** Declare the scope in the service too; `pso security:check` looks for a service that is not deny-by-default.
- **Every request answers `401` in development.** The service was started without `pso dev`, so it has no identity provider. The log says so at start.
- **`import type` for a DTO.** The class is needed at run time to check the body; with `import type` the service does not start.
