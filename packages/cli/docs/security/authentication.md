---
title: Authentication: JWT and JWKS
description: How the framework-owned jwt guard verifies bearer tokens and how its policy is declared in configuration.
order: 1
keywords: [jwt, jwks, authentication, bearer, token, JwtGuard, "@pso/security", security.authentication, PSO_JWT_ISSUER]
related: [security/security-configuration, security/authorization, security/transport/keys-and-pem, orchestrator/requests/guards]
status: implemented
---
> [!STATUS]
> A revocation list (a file, or a Redis set in the orchestrator) and token introspection (RFC 7662) can be added after local validation, in every runtime; a refused token gets the same `401` as an expired one.
>
> **Not validated:** introspection over https with a private CA (`caFile`) is exercised only by the Rust runtime's tests; the other runtimes test it with a loopback http server.
>
> **By design:** PSO validates tokens and is not an identity provider: it issues no production tokens and stores no passwords (`pso idp:dev` and `pso dev:token` are development tools). Token exchange is covered on [Service identity](/security/transport/service-identity).

Authentication is owned by the `@pso/security` package. A generated orchestrator contains **no JWT code**: the `jwt` guard is provided by the framework and you only declare the policy.

```typescript title="src/.app/guards/jwt.guard.ts"
import { JwtGuard } from "@pso/security";

export default JwtGuard.create();
```

If no `jwt.guard.ts` exists, the framework registers the same guard automatically under the name `jwt`. Routes without an explicit policy inherit it (deny by default).

PSO validates tokens issued by an identity provider. It does not implement an identity provider and never stores passwords.

## What the guard verifies

| Check | Rule |
|---|---|
| Format | `Authorization: Bearer <header.payload.signature>`, at most `maxTokenBytes` (default 8 KB) |
| Signature | **asymmetric only**: `RS256/384/512`, `PS256/384/512`, `ES256/384/512`, `EdDSA`. `HS*` and `none` are refused, which also blocks algorithm-confusion attacks |
| Issuer / audience | must match `security.authentication.issuer` / `audience` |
| Time | `exp` required, `nbf` honoured, `clockToleranceSeconds` (default 5) |
| Subject | `sub` required and non-empty |
| Token type | enforced when `tokenType` is configured (for example `at+jwt`) |
| Revocation, introspection | optional, after every check above ([below](#revocation-list-and-token-introspection)) |
| Failure | always `401` with no reason disclosed to the client; the internal reason is logged without the token |

The result of a successful verification is an immutable [`Principal`](/security/authorization) (subject, issuer, audiences, scopes, roles, permissions, expiry). It never carries the raw token.

## Declaring the policy

Everything is declared in `pso.config.json`; see [Security configuration](/security/security-configuration) for all keys.

```json title="pso.config.json"
{
  "security": {
    "authentication": {
      "provider": "jwt",
      "issuer": "https://idp.example.com",
      "audience": "my-platform-api",
      "algorithms": ["ES256"],
      "jwks": { "uri": "https://idp.example.com/.well-known/jwks.json" }
    }
  }
}
```

Exactly one key source is allowed: `jwks.uri` (remote, cached and rotated) or `publicKey.file` (a PEM public key or X.509 certificate).

The classic `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI`, `PSO_JWT_PUBLIC_KEY_FILE` and `PSO_JWT_ALGORITHMS` environment variables still work and override the file.

## Remote JWKS safety

- The URI must use **https**. `http` to loopback is a development-only exception and is rejected when the environment is `production`.
- Outside development the JWKS host must equal the issuer's host or be listed in `jwks.trustedHosts`.
- The host is resolved once, **every** address is checked against private, loopback, link-local and cloud-metadata ranges, and the connection is pinned to the validated address (no second DNS lookup).
- Redirects are not followed; responses are size- and time-limited and must be JSON containing **public** keys only.
- Keys are cached (`cacheTtlSeconds`, default 10 minutes). An unknown `kid` triggers at most one refresh per cool-down; concurrent requests share one fetch. If the provider is briefly unavailable, previously fetched keys keep serving for a bounded time.
- A host with several addresses is tried address by address, IPv4 first; each address is validated before any connection.

### Loading the keys at start-up

The orchestrator loads the keys before it listens, and does not start without them. A network that needs a moment must not decide that, so the load is retried, within bounds:

| Setting (`security.authentication.jwks.*`) | Variable | Default | Meaning |
|---|---|---|---|
| `connectTimeoutMs` | `PSO_JWT_JWKS_CONNECT_TIMEOUT_MS` | `2000` | time to establish one connection (TCP and TLS) |
| `timeoutMs` | `PSO_JWT_JWKS_TIMEOUT_MS` | `3000` | time for one whole request |
| `initDeadlineMs` | `PSO_JWT_JWKS_INIT_DEADLINE_MS` | `20000` | overall time the start-up load may take, retries included (`0`: one attempt) |

| Failure | Retried at start-up |
|---|---|
| DNS failure, refused or timed-out connection, timed-out request, HTTP 5xx or 429 | yes: exponential backoff from 250 ms to 5 s with jitter, until the deadline or 12 attempts |
| TLS verification failure, blocked address, redirect, wrong content type, invalid or oversized key set, private key material | no: the first failure ends start-up |

While the load is running nothing is listening: `/health/ready` cannot answer 200 and no request is accepted, so no token is ever checked without keys. When the load fails, the log line says how many attempts were made and how long they took (`could not load the signing keys from idp:8443: jwks_status: ... (7 attempts in 20004 ms)`) and the process exits 1.

### An identity provider on a private network

A JWKS address that resolves to a private address is refused unless that exact endpoint was approved:

```bash
PSO_JWT_ISSUER=https://idp:8443
PSO_JWT_JWKS_URI=https://idp:8443/.well-known/jwks.json
PSO_JWT_JWKS_PRIVATE_HOSTS=idp:8443          # security.authentication.jwks.privateHosts
PSO_JWT_JWKS_CA_FILE=/run/pso/tls/ca.crt     # security.authentication.jwks.caFile, for a private certificate authority
```

| Rule | Detail |
|---|---|
| what is approved | the JWKS URI itself, when its `host:port` equals an entry. The port is required; wildcards, schemes and paths are refused (`PSO_SEC_JWKS_PRIVATE_HOST`) |
| which addresses | 10/8, 172.16/12, 192.168/16 and fc00::/7. Loopback, link-local, the metadata address, CGNAT and multicast stay refused even for an approved endpoint |
| what does not change | HTTPS only; the JWKS host must still be the issuer's host (or in `trustedHosts`); every DNS answer is validated on every fetch and the connection is pinned to it; redirects are refused; the issuer in the token is still compared exactly |
| what it never does | it does not open other private destinations, and no URL is ever taken from a token |
| the certificate | verified against `caFile` when set, otherwise against the system authorities. There is no option to skip verification; the file must contain certificates only |

Spring services read the same authority from `pso.security.jwt.ca-file` (`PSO_SECURITY_JWT_CA_FILE`).

## Fail closed at start-up

Security configuration is validated and key providers are initialised **before the server listens**. A missing issuer or audience, a missing or conflicting key source, an unsupported algorithm, a private key in the PEM file, an insecure or blocked JWKS endpoint or an unreachable JWKS after the controlled retries stops start-up with issue codes (`PSO_SEC_MISSING`, `PSO_SEC_ALGORITHM`, `PSO_SEC_KEY_CONFLICT`, `PSO_SEC_PEM_PATH`, `PSO_SEC_JWKS_URI`, `PSO_SEC_JWKS_INSECURE`, `PSO_SEC_JWKS_HOST`, `PSO_SEC_INIT`, `PSO_SEC_REVOCATION_FILE`, `PSO_SEC_INTROSPECTION_URI`, `PSO_SEC_INTROSPECTION_CLIENT`, ...). The process exits non-zero and nothing is served. Messages never contain tokens, keys or claims.

## Custom guards

The framework `jwt` guard is the default and cannot be replaced by accident: **a `jwt.guard.ts` that exists but is not `JwtGuard.create()` stops start-up** (`PSO_SEC_CUSTOM_GUARD_UNDECLARED`). To use your own authentication, declare it:

```json title="pso.config.json"
{ "security": { "authentication": { "provider": "custom", "customProvider": "corporate-sso" } } }
```

```typescript title="src/.app/guards/jwt.guard.ts"
import { CustomGuard } from "@pso/security";

export default CustomGuard.create({
  provider: "corporate-sso",
  verify: async (req) => /* verify the credential; return true/false or { allow: true, principal } */ false,
});
```

Rules enforced at start-up (nothing listens and no route is active when one fails):

| Code | Condition |
|---|---|
| `PSO_SEC_CUSTOM_GUARD_UNDECLARED` | a custom `jwt` guard exists but `provider` is not `custom` |
| `PSO_SEC_CUSTOM_GUARD_MISSING` | `provider` is `custom` but the guard is missing or is the framework guard (no silent fallback) |
| `PSO_SEC_CUSTOM_GUARD_UNIDENTIFIED` | production (`PSO_ENV` or `NODE_ENV` = `production`) and the guard was not created with `CustomGuard.create` |
| `PSO_SEC_CUSTOM_GUARD_MISMATCH` | the identity passed to `CustomGuard.create` differs from `customProvider` |
| `PSO_SEC_PROVIDER` | `provider` is neither `jwt` nor `custom` |

An active custom guard is logged at start-up (`custom authentication is active`, with the provider and environment) and reported by `pso security:check` as `SEC012`. You own token verification: the framework JWT configuration is not required for it. A custom guard can still hand over an identity with `{ allow: true, principal }` so scopes and roles are enforced centrally ([Guards](/orchestrator/requests/guards)); authentication (who) and authorization (what) stay separate. **Migration:** applications that already replaced `jwt.guard.ts` must add the declaration above (and should switch to `CustomGuard.create`); this is a deliberate security correction.

## Services validate again

Spring services read the same `PSO_JWT_*` variables and verify the forwarded token themselves ([Security integration](/backends/security-integration)). The orchestrator forwards the bearer token to upstream services on guarded routes when `security.propagation.forward` is `bearer` (default) and never on public routes; set it to `none` to forward nothing.

## Revocation list and token introspection

A signed JWT stays valid until it expires. Two opt-in checks let you refuse a token earlier. Both run only **after** the token passed every local check above, in this order:

1. **Revocation list**: tokens refused by `jti`, or by subject and issue time.
2. **Token introspection** (RFC 7662): the identity provider is asked whether the token is still active.

A token either check refuses gets the ordinary `401 PSO_AUTH_UNAUTHORIZED`, the same answer as an expired or badly signed token, so a client cannot learn why. The reason (`revoked`, `inactive`, `introspection_unavailable`, `revocation_unavailable`) goes to the log and the failure metrics only.

### Revocation list

The list is a JSON file that you control. It is checked again for changes every `reloadSeconds` (default 5), so revoking a token needs no restart:

```json title="revoked.json"
{
  "jti": ["7f3c9a", "b81e02"],
  "subjects": [{ "sub": "user-42", "issuedBefore": "2026-12-20T10:00:00Z" }]
}
```

| Rule | Behaviour |
|---|---|
| `jti` | a token whose `jti` is listed is refused (exact, case-sensitive match) |
| `subjects` | every token of that `sub` issued strictly before `issuedBefore` (epoch seconds or an RFC 3339 time with a zone) is refused. A token without `iat` is refused too. Use this to log a user out everywhere |
| format | only these two keys are allowed. At most 100,000 `jti` values and 10,000 subjects, each at most 512 characters, and a file of at most 4 MiB |
| start-up | a configured file must exist and be valid, or the process does not start (`PSO_SEC_REVOCATION_FILE`) |
| a bad edit | an unreadable or invalid replacement is ignored: the last good list stays in force and a warning is logged. A bad edit never clears the list |

Several orchestrator instances can share one list held in Redis: `revocation.redisUrl` (`PSO_JWT_REVOCATION_REDIS_URL`) and `revocation.redisKey` (default `pso:revoked:jti`). Every request runs `SISMEMBER <key> <jti>`, so an id you add with `SADD` takes effect at once. This uses the `ioredis` package that the shared rate limit uses. A non-local Redis must use `rediss://` in production. If Redis cannot be read, the token is refused unless `revocation.onFailure` is `open`. The file and the Redis set can be used together.

The file format is a cross-runtime contract, checked by one shared set of cases: the orchestrator, the Spring starter and the .NET, PHP, Python and Rust SDKs reach the same verdict for every case.

### Token introspection (RFC 7662)

```json title="pso.config.json"
{
  "security": {
    "authentication": {
      "introspection": {
        "uri": "https://idp.example.com/oauth2/introspect",
        "clientId": "orchestrator",
        "clientSecret": "${env:IDP_INTROSPECTION_SECRET}"
      }
    }
  }
}
```

| Setting (`security.authentication.introspection.*`) | Variable | Default | Rule |
|---|---|---|---|
| `uri` | `PSO_JWT_INTROSPECTION_URI` | (off) | https only. Plain http is allowed only for loopback, and never in production. Credentials in the URL are refused. A private, link-local or metadata address is refused unless it is approved by `privateHosts` (`host:port`), as for the JWKS endpoint |
| `clientId` | `PSO_JWT_INTROSPECTION_CLIENT_ID` | (required) | sent with HTTP Basic authentication (RFC 6749 §2.3.1) |
| `clientSecret` | `PSO_JWT_INTROSPECTION_CLIENT_SECRET` | (required) | from the environment or a `${env:NAME}` reference. A literal value in a configuration file stops start-up (`PSO_CONFIG_PLAINTEXT_SECRET`) |
| `clientSecretFile` | `PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE` | | a file that holds the secret (a mounted secret). Set exactly one of `clientSecret` and `clientSecretFile` |
| `timeoutMs` | `PSO_JWT_INTROSPECTION_TIMEOUT_MS` | 2000 | 100 to 10,000. This bounds the whole exchange |
| `cacheTtlSeconds` | `PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS` | 60 | 0 to 3600. How long an `active` answer is reused |
| `negativeCacheTtlSeconds` | `PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS` | 300 | 0 to 3600. How long an `inactive` answer is reused |
| `cacheMaxEntries` | `PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES` | 10000 | 1 to 100,000. Expired entries are dropped first, then the oldest |
| `onFailure` | `PSO_JWT_INTROSPECTION_ON_FAILURE` | `closed` | `closed` or `open` |
| `caFile`, `privateHosts` | `PSO_JWT_INTROSPECTION_CA_FILE`, `PSO_JWT_INTROSPECTION_PRIVATE_HOSTS` | | a private certificate authority, and approved private endpoints |

How it behaves:

- **The request.** A `POST` with `token=<jwt>&token_type_hint=access_token`. Redirects are never followed, the response may be at most 64 KiB, and the connection is pinned to the validated address.
- **`active: false`.** The token is refused, whatever the failure policy. A response whose `sub` differs from the token's `sub` is treated as inactive.
- **Failure.** A timeout, a connection or TLS error, a non-`200` status (including `401` for wrong client credentials) or a malformed answer counts as a failure. With `onFailure: closed` (the default) the token is refused. With `open` the locally validated token is accepted and a warning is logged. Failures are never cached.
- **The cache.** Entries are keyed by the SHA-256 of the token; the token itself is never stored. An entry lives for the configured TTL, but **never past the token's own `exp`** (nor the `exp` in the introspection answer).
- **Configuration.** A setting given without `uri` stops start-up (`PSO_SEC_INTROSPECTION`), and so does an invalid one. Messages name the setting and never contain the secret. `describe()` shows the client secret as `(set)`.

Captured from the real `@pso/security` runtime: a PEM key, the revocation file above and a local introspection endpoint, then the endpoint stopped. The client got a bare `401` each time:

```text evidence="verified"
valid token          -> authenticated
jti listed           -> 401 (reason=revoked)
subject cut-off      -> 401 (reason=revoked)
inactive at the IdP  -> 401 (reason=inactive)
IdP unreachable      -> 401 (reason=introspection_unavailable)
info [security] security initialized (pem, ES256)
warn [security] authentication failed reason=revoked route="GET /customers"
warn [security] authentication failed reason=revoked route="GET /customers"
warn [security] authentication failed reason=inactive route="GET /customers"
warn [security] token introspection failed (network; on failure: closed)
warn [security] authentication failed reason=introspection_unavailable route="GET /customers"
```

and the same settings for production, with the secret missing and an unknown failure policy, stop start-up:

```text evidence="verified"
invalid security configuration:
 - PSO_CONFIG_INVALID_VALUE: "security.authentication.introspection.onFailure" must be one of closed, open
 - PSO_SEC_INTROSPECTION_INSECURE (security.authentication.introspection.uri): http to loopback is a development-only exception and is disabled in production
 - PSO_SEC_INTROSPECTION_CLIENT (security.authentication.introspection.clientSecret): the client secret is required: PSO_JWT_INTROSPECTION_CLIENT_SECRET (environment) or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE
```

`pso security:validate` reports the same issues before anything runs. Introspection adds a network call to the first request of each token, so keep `cacheTtlSeconds` short (a revoked token stays accepted for at most that long) and use the revocation list for immediate effect. Spring services have the same checks under `pso.security.jwt.introspection.*` and `pso.security.jwt.revocation.*` ([Spring security](/backends/spring/security-and-cors#revocation-and-introspection)).

## Not in scope

Token issuing is the identity provider's job (by design). Token exchange is covered on [Service identity](/security/transport/service-identity).

## What you see (expected)

With the verifier configured, a request without a token and one with a token lacking the scope (the reasons are in the log, not in the body):

```text evidence="expected"
GET /customers (no token)           -> 401 PSO_AUTH_UNAUTHORIZED   WARN [security] authentication failed  reason=missing_header route="GET /customers"
GET /customers (wrong scope)        -> 403 PSO_AUTH_FORBIDDEN      WARN [security] authorization denied  missing=scope:customers:read route="GET /customers"
```

and at start-up the verifier reports itself: `INFO [security] security initialized (pem, ES256)` (a PEM public key with ES256). Without configuration `pso security:check` reports `SEC005` before anything runs.

## Troubleshooting

| Symptom | Likely cause | Check |
|---|---|---|
| every token is `401` | issuer, audience or algorithm differ; key source missing or wrong | the `reason=` in the log; the token's `iss`, `aud`, `alg` |
| `401` only after a while | tokens expire; clock skew | `exp`; `clockToleranceSeconds` (default 5) |
| `401` after rotating keys | the verifier cached the old JWKS | wait for `jwks.cacheTtlSeconds` (default 600) or reduce it |
| start-up refuses with `PSO_SEC_*` | configuration invalid or an undeclared custom guard | the message names the setting |
| JWKS fetch fails | plain http, blocked host, timeout | https only (loopback excepted); `jwks.trustedHosts`; `jwks.timeoutMs` |
| a valid token gets `401` with `reason=revoked` | its `jti` or its subject is in the revocation list | the revocation file (or Redis set); a subject entry also refuses tokens without `iat` |
| `401` with `reason=inactive` or `introspection_unavailable` | the identity provider says the token is inactive, or cannot be reached (`onFailure: closed`) | the `token introspection failed (<code>)` warning; the client id and secret; `introspection.timeoutMs` |

## A development identity provider: `pso idp:dev`

To exercise authentication on your own machine without an account at a real provider, the CLI creates a development issuer for the workspace. Its signing key is generated on your machine, is git-ignored and is used nowhere else.

```bash
pso idp:dev init
pso idp:dev token --scopes orders:read,orders:write
pso idp:dev token --sub alice --roles admin --ttl 300 --json
```

`init` writes `idp/` (the public key set `jwks.json`, a small JWKS server `dev-idp.cjs`, the private key under `idp/keys/`) and `docker-compose.idp.yml`, and prints the `PSO_JWT_*` values. `token` prints a signed JWT and nothing else, so it can be used directly:

```bash
curl -H "Authorization: Bearer $(pso idp:dev token --scopes orders:read)" http://127.0.0.1:3000/orders
```

| You run | Keys reach the applications through | Settings |
|---|---|---|
| `pso dev` | `pso idp:dev serve` (loopback, plain HTTP, public keys only) | in the orchestrator's and each service's `.env`: `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI=http://127.0.0.1:9443/.well-known/jwks.json`, `PSO_JWT_ALGORITHMS=ES256` |
| the generated Compose deployment | the `idp` container of `docker-compose.idp.yml` (HTTPS with the certificate from `pso tls:init --dev --hosts idp`) | in `.env`: the six lines `init` prints, including `PSO_JWT_JWKS_PRIVATE_HOSTS=idp:8443` and `PSO_JWT_JWKS_CA_FILE=/run/pso/tls/ca.crt` |

The JWKS server holds public keys only: the private key never enters a container or an image. It is a development tool and is kept out of production in three ways: the commands refuse to run with `PSO_ENV=production`; `pso security:check --env production` reports a configuration that names this issuer (`SEC013`, critical); and the overlay is a separate file that a production deployment does not include. It has no users, no login and no revocation.

## Spring services apply the same private-network rule

A Spring service fetches the signing keys itself, under the rule the orchestrator applies: a JWKS endpoint that is, or resolves to, a private, link-local (including the cloud metadata address), shared or reserved address is refused unless it is approved by naming it exactly.

```yaml title="application.yml (generated)"
pso:
  security:
    jwt:
      jwks-uri: ${PSO_JWT_JWKS_URI:}
      private-hosts: ${PSO_JWT_JWKS_PRIVATE_HOSTS:}   # host:port of the JWKS URI, e.g. idp:8443
      ca-file: ${PSO_JWT_JWKS_CA_FILE:}               # PEM authority of the identity provider, when it is not a public one
```

The approval covers that one endpoint, over https, on exactly that host and port; there are no wildcards. Loopback stays allowed for development, redirects are never followed and the request has a connect and a read timeout. A service generated by an earlier version reads the same value from `PSO_SECURITY_JWT_PRIVATE_HOSTS` (Spring's own binding of the property), which the generated `docker-compose.yml` also sets. Limit: the address is checked at start-up and before every key request, but the connection is not pinned to the checked address as it is in the orchestrator.

## Common mistakes

- Using HS256 shared secrets (symmetric algorithms are not accepted).
- Disabling verification in development and forgetting it.
- Verifying in the gateway only: the service verifies too.

## Next steps

- [Keys, PEM and rotation](/security/transport/keys-and-pem)
- [Protect an API with JWT scopes](/tutorials/authentication)
