---
title: Service identity and mutual TLS
description: Verified TLS and optional mutual TLS from the orchestrator to its upstream services, with explicit, audience-aware credential forwarding.
order: 20
status: implemented
keywords: [mtls, mutual tls, tls, client certificate, service identity, trust store, certificate rotation, credential forwarding, audience]
related: [orchestrator/connections/upstream-clients, security/authentication, reference/error-standard, backends/spring/http-client]
---
> [!STATUS]
> Implemented and verified for the **TypeScript orchestrator** with a local certificate authority and real TLS servers, and for **Spring** (`PsoHttpClient`) with real TLS: mutual TLS, mandatory validation, certificate **rotation without restart**, **audience-bound** forwarding and an extra service-identity pin (`tls.server-name`, stricter than the host name check rather than a replacement for it; see [Spring HTTP client](/backends/spring/http-client)).
>
> **Service credentials** are implemented in the orchestrator, Spring and the .NET, PHP and Python SDKs, opt-in per upstream: **OAuth 2.0 client credentials** (RFC 6749 §4.4) and **token exchange** (RFC 8693), verified against a real local token endpoint (request shape, cache and renewal before expiry, a `503` without calling the upstream when no token is issued, refused unsafe configuration).
>
> **Not validated:** the Spring Boot integration-test module was not run with service credentials configured; the Spring token client checks the resolved address before connecting but does not pin it, as the orchestrator does.

Two identities are kept apart:

| Identity | What it is | How it travels |
|---|---|---|
| **User** | the caller's own bearer token | forwarded only when the policy below allows it |
| **Service** | the orchestrator (or a service) itself | a client certificate (mutual TLS) and, when configured, an OAuth access token it obtains for itself; no shared password and no PSO-specific protocol |
| **User, delegated** | the user's token exchanged for one meant for a given upstream | `Authorization`, when the upstream is configured for token exchange |

## Verification is never optional

Certificate chain and host-name verification cannot be disabled: there is **no** "insecure" setting. A private CA is trusted explicitly with a CA file; a server whose certificate is expired, signed by another CA or names another service is refused with `502` [`PSO_UPSTREAM_TLS`](/reference/error-standard) and **no application data is sent to it**. `TLSv1.2` is the minimum.

## Per-upstream settings

Set them in `pso.config.json` (`http.upstreams.<name>`) or with variables named after the upstream (`users-service` becomes `USERS_SERVICE`):

| Variable | `pso.config.json` | Meaning |
|---|---|---|
| `PSO_UPSTREAM_<N>_TLS=true` | `tls.enabled` | use TLS (implied by any setting below) |
| `..._TLS_CA_FILE` | `tls.caFile` | PEM bundle of the CA(s) that issued the upstream's certificate |
| `..._TLS_SERVER_NAME` | `tls.serverName` | the identity the server certificate must carry (default: the host) |
| `..._TLS_CERT_FILE` + `..._TLS_KEY_FILE` | `tls.certFile`, `tls.keyFile` | the client certificate: enables **mutual TLS**; both are required together |
| `..._TLS_KEY_PASSPHRASE` | not allowed | a secret: environment only (the loader refuses it in a file) |
| `..._FORWARD` | `forward` | `none`, `bearer` or `inherit` (default: `security.propagation.forward`) |
| `..._AUDIENCE` | `audience` | forward the user's token only if it names this audience |
| `..._ALLOW_PLAINTEXT=true` | `allowPlaintext` | accept a non-TLS remote upstream in production (explicit risk) |

Values may be `"${env:NAME}"` references. The files are validated at start-up (they must exist, parse, and the key must match the certificate); a failure stops the application with a message that never contains key material or passphrases.

```json title="pso.config.json"
{ "http": { "upstreams": { "users": {
    "tls": { "caFile": "/etc/pso/ca.pem", "certFile": "/etc/pso/gateway.crt", "keyFile": "/etc/pso/gateway.key", "serverName": "users.internal" },
    "forward": "bearer", "audience": "users-api"
} } } }
```

## Rotation

The certificate, key and CA files are checked (at most once per second) and the next connection uses the new material, so the platform can rotate certificates without restarting the orchestrator. A half-written or invalid replacement is ignored: the last good material keeps serving until a valid one appears.

## When the user's token is forwarded

All of these must hold: the route is guarded (a public route never carries credentials upstream), the upstream's policy allows it, the connection is TLS **or loopback** (a token never travels in clear text between hosts, whatever the policy), and, when an `audience` is set, the token's `aud` includes it. Otherwise the request is sent without the `Authorization` header and a warning (without the token) is logged. Redirects from an upstream are never followed.

## Production

In production (`PSO_ENV` or `NODE_ENV` = `production`) an upstream that is not loopback must use TLS unless `allowPlaintext` is set; otherwise start-up fails. Local development stays simple: loopback upstreams work in plain HTTP, and a self-signed development CA is configured explicitly with `caFile`.

## Service credentials: client credentials and token exchange

An upstream can receive a token **obtained for it** instead of the user's own token. Set `auth` on that upstream and give the orchestrator its OAuth client once:

| Variable | `pso.config.json` | Meaning |
|---|---|---|
| `PSO_UPSTREAM_<N>_AUTH` | `http.upstreams.<name>.auth.mode` | `none` (default), `client-credentials` or `token-exchange` |
| `..._AUTH_SCOPE`, `..._AUTH_AUDIENCE`, `..._AUTH_RESOURCE` | `auth.scope`, `auth.audience`, `auth.resource` | what the token is requested for (space-separated scopes; `resource` is an absolute URI, RFC 8707) |
| `PSO_OAUTH_TOKEN_URI`, `PSO_OAUTH_CLIENT_ID` | `security.oauthClient.uri`, `.clientId` | the identity provider's token endpoint and the orchestrator's client id |
| `PSO_OAUTH_CLIENT_SECRET` or `PSO_OAUTH_CLIENT_SECRET_FILE` | `.clientSecret` as `"${env:NAME}"` only, or `.clientSecretFile` | the client secret: the environment or a file, never a literal in a configuration file |
| `PSO_OAUTH_AUTH_METHOD` | `.authMethod` | `client_secret_basic` (default) or `client_secret_post` |
| `PSO_OAUTH_TIMEOUT_MS`, `PSO_OAUTH_REFRESH_SKEW_SECONDS`, `PSO_OAUTH_CACHE_MAX_ENTRIES` | `.timeoutMs` (3000), `.refreshSkewSeconds` (30), `.cacheMaxEntries` (1000) | bounds of one token request, how long before `expires_in` a token is renewed, and of the cache |
| `PSO_OAUTH_CA_FILE`, `PSO_OAUTH_PRIVATE_HOSTS` | `.caFile`, `.privateHosts` | a private certificate authority, and the exact `host:port` approval of a token endpoint on a private network |

```json title="pso.config.json"
{
  "security": { "oauthClient": { "uri": "https://idp.example.com/oauth2/token", "clientId": "gateway", "clientSecret": "${env:GATEWAY_CLIENT_SECRET}" } },
  "http": { "upstreams": {
    "users":  { "tls": { "caFile": "/etc/pso/ca.pem" }, "auth": { "mode": "client-credentials", "scope": "users:read" } },
    "orders": { "tls": { "caFile": "/etc/pso/ca.pem" }, "auth": { "mode": "token-exchange", "audience": "orders-api" } }
  } }
}
```

| Mode | Request to the token endpoint | What the upstream receives |
|---|---|---|
| `client-credentials` (RFC 6749 §4.4) | `grant_type=client_credentials` with `scope`, `audience`, `resource` | `Authorization: Bearer <the orchestrator's token>` on guarded routes and outside requests (lifecycle hooks, background work) |
| `token-exchange` (RFC 8693) | `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, `subject_token=<the user's verified token>`, `subject_token_type=urn:ietf:params:oauth:token-type:access_token`, `audience`, `resource`, `scope` | `Authorization: Bearer <the exchanged token>` |

The orchestrator authenticates itself to the token endpoint with HTTP Basic (each part form-encoded, RFC 6749 §2.3.1) or, with `client_secret_post`, in the body. Then:

- **The user's own token never goes to such an upstream.** `Upstream.forward` replaces it; `UpstreamClient` sends the configured token unless the call says `credentials: "none"`, and refuses `credentials: "caller"` for a `client-credentials` upstream. A public route carries no credentials of any kind. Token exchange needs the token the `jwt` guard verified: outside a request, `UpstreamClient` refuses it (`PSO_UPSTREAM_POLICY`).
- **Cache and refresh.** Tokens are cached by a SHA-256 of their request (an exchanged token per user token, never by the raw token) and renewed `refreshSkewSeconds` before `expires_in` (60 s is assumed when the provider sends none). An exchanged token is never kept past the user token's own `exp`. Concurrent requests share one token request; a failure is not cached; an expired token is never used.
- **The token endpoint** is reached like the JWKS and introspection endpoints: https (plain http only to loopback outside production), no credentials in the URL, private and metadata addresses refused unless approved, the resolved address pinned, no redirects, `timeoutMs` for the whole request, at most 64 KiB read. A response without `token_type: Bearer` and an `access_token` is refused.
- **Failure.** When no token can be obtained, the upstream is **not called**: `forward` answers `503` [`PSO_UPSTREAM_UNAVAILABLE`](/reference/error-standard) and `UpstreamClient` throws an `UpstreamCallError` of kind `credentials` (the same problem when unhandled). One warning names the upstream and the reason, never a token or the secret:

```text evidence="expected"
{"level":"warn","msg":"service token could not be obtained: the upstream was not called","component":"upstream","service":"users","auth":"client-credentials","reason":"status_401","oauthError":"invalid_client","correlationId":"..."}
```

- **Start-up refuses** (nothing is started, the message never contains the secret): an upstream with `auth` while `PSO_OAUTH_TOKEN_URI` is not set; a token endpoint with credentials in the URL, plain http to another host, or http to loopback in production; a private or metadata address that is not approved; a missing client secret, both a secret and a secret file, or a literal secret in `pso.config.json` (`PSO_CONFIG_PLAINTEXT_SECRET`); an invalid `auth.mode`, scope or resource; and `auth` on a plain-HTTP upstream to another host (`allowPlaintext` does not change that: a token never travels in clear text between hosts).

The same variables and behaviour apply to the outbound clients of the native SDKs (`IPsoServiceClient` in .NET, `ServiceClient` in Laravel, `ServiceClient` / `SyncServiceClient` in Python), where the application passes the caller's token explicitly: it is the subject token of a `token-exchange` upstream, and passing one to a `client-credentials` upstream is refused. Spring services configure it under `pso.http.client.oauth` and `pso.http.client.services.<name>.auth` ([Spring HTTP client](/backends/spring/http-client#service-credentials-client-credentials-and-token-exchange)).

Not provided: an `actor_token` (the orchestrator is identified by its client authentication), `private_key_jwt` or mutual-TLS client authentication at the token endpoint, and requesting a token type other than an access token.

## Not provided

Verification of a specific certificate fingerprint or SPIFFE identity (use `serverName` and your CA). Certificates for the environments PSO creates, including the client identity of a service with `"mtls": true`, are issued by the [infrastructure engine](/operations/engine/security-and-certificates); outside it, issuing them is the job of your certificate authority.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `502 PSO_UPSTREAM_TLS` | the upstream certificate is expired, signed by another CA or names another service: configure `tls.caFile` and `tls.serverName`; certificate verification cannot be disabled |
| start-up refuses with a TLS configuration message | a file is missing, does not parse, or the key does not match the certificate; the message never contains key material |
| production start-up refuses a plaintext upstream | a non-loopback upstream needs TLS unless `allowPlaintext` is set explicitly |
| `503 PSO_UPSTREAM_UNAVAILABLE` and `service token could not be obtained` in the log | the identity provider refused or did not answer the token request: the log names the reason (`status_401` with `oauthError: invalid_client` is a wrong client id or secret; `timeout`, `network`, `token_type`, `blocked_address`) |
| the user's token is not forwarded | the upstream's policy, the transport (TLS or loopback) and the token audience must all allow it; the log says `bearer token not forwarded to upstream  reason=...` |
| a rotated certificate is not picked up | the orchestrator reloads certificate files when their signature changes; check the file really changed and is readable |

## Common mistakes

- Treating mutual TLS as user authentication: it identifies the **service**.
- Forwarding the user's token to every upstream; bind it with `audience`.
- Putting the key passphrase or the OAuth client secret in a file: only the environment (or, for the client secret, a secret file) is accepted.
- Expecting an upstream with `auth` to see the user's own token: it receives the token obtained for it.

## Next steps

- [TLS and mTLS](/security/transport/tls-and-mtls)
- [Spring HTTP client](/backends/spring/http-client)
