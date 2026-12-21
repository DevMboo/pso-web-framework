---
title: Security rules
description: Authentication, authorization, keys, secrets, rate limiting and auditing as implemented.
order: 6
scope: security
base: true
keywords: [ai, security, jwt]
---
## Authentication

- The orchestrator's `jwt` guard accepts only `Authorization: Bearer <jwt>` signed with an **asymmetric** algorithm (RS/PS/ES families, EdDSA). `HS*` and `none` are refused. It requires issuer, audience, `exp`, `sub`; honours `nbf`.
- Configuration (environment): `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, and exactly one of `PSO_JWT_JWKS_URI` (https, or loopback) or `PSO_JWT_PUBLIC_KEY_FILE` (PEM public key or X.509 certificate; one algorithm), plus `PSO_JWT_ALGORITHMS` (default `ES256,RS256`).
- Authentication lives in `@pso/security`; the generated `src/.app/guards/jwt.guard.ts` is only `export default JwtGuard.create();` and contains no JWT logic. Policy is declared in `pso.config.json` under `security.authentication.*` (`issuer`, `audience`, `algorithms`, `jwks.uri` or `publicKey.file`, `jwks.trustedHosts`, `rolesClaim`) and the `PSO_JWT_*` variables override it.
- Invalid or missing security configuration, an unreachable JWKS or a blocked/insecure JWKS endpoint **stops the application at start-up** (issue codes `PSO_SEC_*`); it never starts with a weakened guard. Never "fix" a 401 by disabling the guard. JWKS fetches are SSRF-protected (https, no redirects, private/metadata ranges blocked, host bound to the issuer or `trustedHosts`).
- Spring services validate the same variables independently. Token revocation lists and introspection (RFC 7662) are opt-in in every runtime (`PSO_JWT_REVOCATION_FILE`, `PSO_JWT_INTROSPECTION_*`).
- A project `jwt.guard.ts` that is not `JwtGuard.create()` replaces the framework authentication ONLY when declared: `security.authentication.provider: custom` (+ `customProvider`). Undeclared, it stops start-up (`PSO_SEC_CUSTOM_GUARD_UNDECLARED`); in production it must use `CustomGuard.create({ provider, verify })`. Never create a custom guard to get around a 401.
- Outbound calls from the orchestrator: TLS verification can never be disabled. Use per-upstream settings (`http.upstreams.<name>.tls.caFile/certFile/keyFile/serverName`, `forward`, `audience`) for private CAs, mutual TLS and credential forwarding; a bearer token is forwarded only on guarded routes, over TLS or loopback, and only if the upstream's audience matches. Key passphrases and tokens come from the environment, never from a file. See /security/transport/service-identity.
- Service credentials (opt-in per upstream, every runtime): `PSO_UPSTREAM_<NAME>_AUTH=client-credentials` (the service's own token, RFC 6749 §4.4) or `token-exchange` (the caller's verified token exchanged for one meant for that upstream, RFC 8693), with `_AUTH_SCOPE`, `_AUTH_AUDIENCE`, `_AUTH_RESOURCE`; the OAuth client is `PSO_OAUTH_TOKEN_URI`, `PSO_OAUTH_CLIENT_ID` and `PSO_OAUTH_CLIENT_SECRET` or `_FILE` (orchestrator `security.oauthClient.*` + `http.upstreams.<name>.auth.*`; Spring `pso.http.client.oauth.*` + `pso.http.client.services.<name>.auth.*`). Such an upstream never receives the caller's own token; no token from the identity provider = 503 `PSO_UPSTREAM_UNAVAILABLE`, nothing sent. Never put the client secret in a config file, never log tokens. See /security/transport/service-identity.

## Authorization

- Scopes: `security: { guard: "jwt", scopes: ["orders:read"] }` (403 when missing) and `@PreAuthorize("hasAuthority('SCOPE_orders:read')")` in services. Roles: `@RequireRoles("admin")` / `security.roles` (at least one role per level, levels combine with AND); scopes: all required. Use `@RequireScopes`, `@RequireRoles`, `@CurrentPrincipal()` from `@pso/security`. Authentication (who) is separate from authorization (what): `401` vs `403`. Check resource ownership in the owning service. Commands: `pso security:init` (writes issuer, audience and key source into the orchestrator's pso.config(.<env>).json; refuses to overwrite without --force), `pso security:inspect` (effective settings with sources, read-only), `pso security:doctor` (key source, clock, dev token, certificate dates; exit 1 on fail), `pso security:validate` (static).

## Routing policy

- Every route needs `public: true` or a guard (`PSO_ROUTE_007`). Generators refuse public non-GET routes. Never combine public and guarded.

## Keys and secrets

- `pso security:keys --generate [--alg ES256|RS256]`, `pso security:rotate`, `pso security:rotate --retire <kid>`: development keys only; private keys are git-ignored and never printed. Production keys belong to the identity provider.
- Configuration secrets must be references (`${env:NAME}`). `.env` and `keys/` stay out of git and images.

## Limits you must respect

- Rate limiting is token-bucket per client address, per authenticated principal and per route (`http.rateLimit.*` / `RATE_LIMIT_*`; Spring: `pso.limits.requests.*`). It is local by default; Redis (`provider: redis`, optional, never started unless selected) shares one budget between instances. `X-Forwarded-For` counts only from `trusted-proxies`. It is not DDoS protection. See /security/protection/rate-limiting.
- Framework errors are RFC 9457 problems (`application/problem+json`, stable `PSO_*` codes) in the orchestrator and in Spring; do not hand-write error bodies or exception handlers for them. See /reference/error-standard.
- The orchestrator terminates TLS itself when `PSO_HTTP_TLS_CERT_FILE` and `PSO_HTTP_TLS_KEY_FILE` are set (`PSO_HTTP_TLS_CLIENT_CA_FILE` adds inbound mutual TLS); outbound TLS/mTLS to upstreams is implemented too. The orchestrator has no CORS handling by design: shells reach it on the same origin.
- An identity provider on a private network must be approved by naming its JWKS endpoint exactly, in BOTH runtimes: `PSO_JWT_JWKS_PRIVATE_HOSTS=host:port` (`security.authentication.jwks.privateHosts`, Spring `pso.security.jwt.private-hosts`), with `PSO_JWT_JWKS_CA_FILE` for a private authority. Never widen it with a wildcard and never disable verification.
- `pso security:check`, `pso security:validate` and `pso lint` evaluate ONE environment (`--env`, else `PSO_ENV`, else development) with the sources the application reads in it; production reads no `.env` file. A clean development result says nothing about production: validate production with `--env production`.
- Diagnostics: `GET /_pso/telemetry` exists only with `PSO_DIAGNOSTICS_TOKEN` (32+ chars, from the environment). OpenTelemetry export is opt-in through `OTEL_EXPORTER_OTLP_ENDPOINT`. Never log or print these values. See /operations/observability/observability.

## Auditing

`pso security:check` (exit 1 on high/critical; `--strict` includes medium), `pso security:audit` (`npm audit`, POM SNAPSHOT/range scan, Maven CVE scan with OSV-Scanner when installed, otherwise `unavailable` with the reason; `--strict` fails when a scan could not run), `pso security:policy`.

{{facts:commands:security}}
