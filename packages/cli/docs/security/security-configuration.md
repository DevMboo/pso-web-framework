---
title: Security configuration
description: Every security.* key, its default, the environment overrides and the start-up validation.
order: 2
keywords: [security configuration, pso.config.json, security.authentication, PSO_JWT, PSO_CFG, trustedHosts, rolesClaim]
related: [security/authentication, security/authorization, concepts/configuration]
status: implemented
---
> [!STATUS]
> `security:init` writes the identity settings, `security:inspect` shows the effective configuration with the source of each value, and `security:doctor` runs live checks (key source, clock, certificates, a development token). Every setting is validated again at start-up.
>
> **Not validated:** `security:doctor` checks the certificate dates of the orchestrator and the key source only; for Spring services it checks configuration, not the `server.ssl` certificate.

Security is configured declaratively under `security.*` in `pso.config.json` and validated **before the application starts**. All problems are reported together; no value (token, key, secret) is ever included in a message.

## Keys

| Key | Default | Meaning |
|---|---|---|
| `security.authentication.provider` | `jwt` | `jwt` (the framework guard) or `custom` (your own guard, declared with `customProvider`: see [custom guards](/security/authentication#custom-guards)) |
| `security.authentication.issuer` | required | expected `iss` |
| `security.authentication.audience` | required | expected `aud` (string or list) |
| `security.authentication.algorithms` | `["ES256","RS256"]` | asymmetric algorithms only |
| `security.authentication.clockToleranceSeconds` | `5` | 0 to 60 |
| `security.authentication.maxTokenBytes` | `8192` | 256 to 16384 |
| `security.authentication.tokenType` | none | required `typ` header (for example `at+jwt`) |
| `security.authentication.rolesClaim` | `roles` | claim path for roles |
| `security.authentication.permissionsClaim` | `permissions` | claim path for permissions |
| `security.authentication.jwks.uri` | one key source required | remote JWKS |
| `security.authentication.jwks.timeoutMs` | `3000` | 200 to 15000 |
| `security.authentication.jwks.cacheTtlSeconds` | `600` | 30 to 86400 |
| `security.authentication.jwks.trustedHosts` | `[]` | extra hosts allowed besides the issuer's |
| `security.authentication.jwks.connectTimeoutMs` | `2000` | 100 to 15000; one connection attempt |
| `security.authentication.jwks.initDeadlineMs` | `20000` | 0 to 300000; the start-up key load with its retries ([authentication](/security/authentication#loading-the-keys-at-start-up)) |
| `security.authentication.jwks.privateHosts` | `[]` | exact `host:port` of a JWKS endpoint on a private network ([authentication](/security/authentication#an-identity-provider-on-a-private-network)) |
| `security.authentication.jwks.caFile` | none | PEM certificate authority for the JWKS endpoint |
| `security.authentication.publicKey.file` | one key source required | PEM public key or X.509 certificate |
| `security.authorization.defaultPolicy` | `authenticated` | applied to routes without their own policy |
| `security.propagation.forward` | `bearer` | `bearer` or `none` for upstream calls |

## Precedence (lowest to highest)

built-in defaults, `pso.config.json`, `pso.config.<environment>.json`, `PSO_CFG_*` variables, `PSO_JWT_*` variables. Values may reference the environment with `${env:NAME}`; other reference kinds are refused for security settings.

| Variable | Overrides |
|---|---|
| `PSO_JWT_ISSUER` | `security.authentication.issuer` |
| `PSO_JWT_AUDIENCE` | `security.authentication.audience` |
| `PSO_JWT_JWKS_URI` | `security.authentication.jwks.uri` |
| `PSO_JWT_PUBLIC_KEY_FILE` | `security.authentication.publicKey.file` |
| `PSO_JWT_ALGORITHMS` | `security.authentication.algorithms` |
| `PSO_JWT_JWKS_PRIVATE_HOSTS` | `security.authentication.jwks.privateHosts` |
| `PSO_JWT_JWKS_CA_FILE` | `security.authentication.jwks.caFile` |
| `PSO_JWT_JWKS_TRUSTED_HOSTS` | `security.authentication.jwks.trustedHosts` |
| `PSO_JWT_JWKS_TIMEOUT_MS`, `PSO_JWT_JWKS_CONNECT_TIMEOUT_MS`, `PSO_JWT_JWKS_INIT_DEADLINE_MS` | `security.authentication.jwks.timeoutMs`, `.connectTimeoutMs`, `.initDeadlineMs` |

The legacy `security.jwt.*` keys are still read and are superseded by `security.authentication.*`.

## Start-up validation

Missing issuer or audience, no key source or two key sources, a symmetric or unknown algorithm, a missing or unreadable PEM file, a private key in the PEM file, an expired certificate, a non-https or blocked JWKS endpoint, an unlisted JWKS host and an unreachable JWKS stop the application before it listens. See [Authentication](/security/authentication).

## Commands

| Command | What it does | Network | Writes |
|---|---|---|---|
| `pso security:init` | writes the identity provider (issuer, audience, key source) of the orchestrator | no | `pso.config.json` or `pso.config.<env>.json` |
| `pso security:inspect` | prints the effective settings of every service and where each value comes from | no | nothing |
| `pso security:doctor` | contacts the key source, compares clocks, verifies a development token, checks certificate dates | yes (`--offline` to skip) | nothing |
| `pso security:validate` | validates `security.authentication.*` and every Spring service's `pso.security.*` | no | nothing |
| `pso security:check` | the static audit ([auditing](/security/protection/auditing)) | no | nothing |

Every setting is validated again when the application starts.

## Declare the identity provider: `security:init`

In development you usually write nothing: `pso dev` gives the orchestrator its development identity (level 0, tokens from `pso dev:token`), and a workspace with `pso.infra.json` gets the provider declared there. Declare the real provider for the environments that need it:

```bash
pso security:init --env production --issuer https://idp.example.com/realms/main --audience shop --jwks-uri https://idp.example.com/realms/main/protocol/openid-connect/certs --dry-run
```

```text evidence="verified"
[dry-run] would write gateway/pso.config.production.json
  security.authentication.issuer             https://idp.example.com/realms/main
  security.authentication.audience           shop
  security.authentication.jwks.uri           https://idp.example.com/realms/main/protocol/openid-connect/certs
validated with the security runtime's loader: production valid
Spring and other services read PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI from their environment: set them where they run.
next: pso security:inspect --env production; pso security:doctor --env production (contacts the key source)
```

- `--env <name>` writes `pso.config.<name>.json`; without it the command writes `pso.config.json`, which applies to every environment. It then validates development (blocking) and production (reported as a note), and warns that a key source written there replaces the development identity under `pso dev`.
- The result is checked with the security runtime's own loader before anything is written. A result the orchestrator would refuse at start-up writes nothing and exits `1`, for example a JWKS host that is not the issuer's (`PSO_SEC_JWKS_HOST`: add `--trusted-hosts keys.example.net`), or plain http outside loopback.
- Existing identity settings are replaced only with `--force` (exit `1` without it). The rest of the file is kept; the legacy `security.jwt.*` block is removed.
- `--public-key-file` takes the provider's PUBLIC key or certificate. A file holding a private key, PEM text in a flag, credentials in the JWKS URL and the development issuer (`urn:pso:dev:`) are refused. Values may be `${env:NAME}` references.
- Without any identity flag the command writes nothing, explains where the identity comes from and exits `2`.
- Spring and native services read `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and `PSO_JWT_JWKS_URI` from their environment, so there is nothing to write for them.

## See the effective security settings: `security:inspect`

```bash
pso security:inspect --service gateway
```

```text evidence="verified"
environment: development (level 0: no pso.infra.json)

gateway (orchestrator) provider jwt: configuration invalid when started outside `pso dev` (see "pso dev" below)
    PSO_SEC_MISSING: issuer is required (PSO_JWT_ISSUER)
    PSO_SEC_MISSING: audience is required (PSO_JWT_AUDIENCE)
    PSO_SEC_MISSING: a key source is required: security.authentication.jwks.uri (PSO_JWT_JWKS_URI) or security.authentication.publicKey.file (PSO_JWT_PUBLIC_KEY_FILE)
  identity:
    issuer                 -                                            not set
    audience               -                                            not set
    algorithms             ["ES256","RS256"]                            framework default
    jwks.uri               -                                            not set
    publicKey.file         -                                            not set
  key source: none
  routes: 1 (0 public, 0 denied by default)
    guard jwt: 1 route(s), scopes products:read
  inbound TLS: off (plain http on the listener (TLS is terminated in front of it, or not used))
  CORS: not handled by the orchestrator (by design: every shell reaches it on the same origin); Spring services have their own pso.security.cors
  level 0: under `pso dev` the development identity fills every PSO_JWT_* variable that is not set: issuer urn:pso:dev:shop, audience shop, ES256, key set served on a loopback port chosen at start (tokens: pso dev:token)

Static: nothing was contacted. `pso security:doctor` checks the key source, the clock, a development token and certificate dates.
```

For every value it prints the source: the `PSO_JWT_*` variable and the `.env` file that set it, `pso.config.<env>.json`, a `${env:NAME}` reference and whether NAME is set, or the framework default. A Spring service shows its `pso.security.jwt.*`, CORS, rules and `server.ssl.*` with each `${VAR:default}` placeholder resolved against the service's own environment. Other runtimes show their `PSO_JWT_*` variables. Nothing is contacted. A public key file appears as its size and SHA-256 fingerprint. A password or a private key appears as its source and `set` only, never its value. `--env` selects the environment and `--json` gives the same data as JSON. `pso config:show --service gateway` lists every `security.authentication.*` key with its layer.

## Diagnose a setup: `security:doctor`

```bash
pso dev:token
pso security:doctor
```

```text evidence="verified"
environment: development
OK   catalog        static audit: no high or medium findings (0 informational)
OK   catalog        configuration: pso.security.* is valid (static)
OK   catalog        development identity: under pso dev the issuer and audience resolve to the development identity (urn:pso:dev:shop); configuration only: the service verifies tokens itself at run time
OK   gateway        static audit: no high or medium findings (1 informational)
OK   gateway        development identity: applied by pso dev (PSO_JWT_ALGORITHMS, PSO_JWT_AUDIENCE, PSO_JWT_ISSUER, PSO_JWT_JWKS_URI); issuer urn:pso:dev:shop, audience shop
OK   gateway        configuration: valid for "development" (as pso dev starts it): issuer urn:pso:dev:shop, audience shop, algorithms ES256, key http://127.0.0.1:56259/.well-known/jwks.json
OK   gateway        key source: http://127.0.0.1:56259/.well-known/jwks.json (served by this command exactly as pso dev serves it) answered with 1 key(s) (kid TXgItn5xOjSdUS2L); 1 usable with ES256
SKIP gateway        clock: the key set is served by this machine (development identity): there is no other clock
SKIP gateway        inbound TLS: not configured on the listener (PSO_HTTP_TLS_CERT_FILE)
OK   gateway        dev token: a token from pso dev:token is accepted: signature, issuer, audience and expiry verified by the security runtime (scopes products:read)
OK
```

| Check | ok | warn / fail / skip |
|---|---|---|
| static audit | no high or medium finding of `security:check` for the service | `fail` on high or critical, `warn` on medium |
| configuration | the security runtime's loader accepts the settings (in level 0: as `pso dev` starts the orchestrator) | `fail` with every `PSO_SEC_*` issue |
| key source | the JWKS answered, fetched with the same address checks, TLS rules and limits as at run time, with at least one key usable with the configured algorithms; or the public key file loads | `fail` with the `jwks_*` code and a fix. `skip` with `--offline` |
| clock | this machine is within the clock tolerance of the identity provider (its `Date` plus `Age` headers) | `warn` beyond the tolerance. `skip` when there is no remote clock |
| certificate | the JWKS endpoint, a pinned verification certificate, the JWKS certificate authority and the listener's certificate (`PSO_HTTP_TLS_CERT_FILE`) are within their dates | `warn` under 30 days, `fail` when expired or missing |
| dev token | a token of the development identity, made in memory and never printed, is accepted by the security runtime's verifier (signature, issuer, audience, expiry) | `fail` when it would be rejected, with the reason. `warn` before the identity exists. `skip` with `pso.infra.json` or outside development |

In development without `pso.infra.json` the command serves the development key set on loopback the way `pso dev` does, so the checks see what the orchestrator would see. It never creates a key. Exit `1` when any check fails. A check that could not be performed is `skip` or `warn`, never `ok`.

`config:show` lists every `security.authentication.*` key with its origin. Verified defaults for a new service: `security.authentication.algorithms ["ES256","RS256"]`, `clockToleranceSeconds 5`, `jwks.cacheTtlSeconds 600`, `jwks.timeoutMs 3000`, `provider "jwt"`, `rolesClaim "roles"`, `security.authorization.defaultPolicy "authenticated"`, `security.propagation.forward "bearer"`. (The value of `maxTokenBytes` prints as `***REDACTED***` because its key contains the word *token*; see [configuration](/concepts/configuration).)

![PSO Studio Security page: six routes, five protected with scopes, one public, none without a policy; the authentication configuration is valid for development, with the Keycloak issuer, the audience pso-api, RS256 and the JWKS key source](@/assets/screenshots/tutorial-security.png)

*PSO Studio, Security page: the effective configuration `pso security:inspect` reports, and the policy of every route. No secret value is shown.*

## Common mistakes

- Setting only some of issuer, audience and key source (the application refuses to start).
- Putting a secret literal in `pso.config.json` (`PSO_CONFIG_PLAINTEXT_SECRET`).
- Writing the development identity into `pso.config.json`: `pso dev` applies it on its own, and `security:init` refuses it.
- Reading `OK` from `security:validate` as "tokens will be accepted": only `security:doctor` contacts the key source.

## Troubleshooting

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| `PSO_SEC_MISSING: issuer is required` | no `PSO_JWT_ISSUER` | `pso security:validate` | set it |
| `PSO_SEC_MISSING: a key source is required` | neither `PSO_JWT_JWKS_URI` nor `PSO_JWT_PUBLIC_KEY_FILE` | `pso security:validate` | set one. The Spring starter accepts only the JWKS URL |
| validation is `OK` but tokens are rejected at run time | validation is static: an unreachable or wrong JWKS URL is found at start-up | `pso security:doctor` (key source, clock, dev token) | fix the URL; check the key id in the token header against the key set |
| `SEC005` from `security:check` | a guard is used with incomplete settings for production | `pso security:check` | configure `security.authentication.*` |

Captured output for the first, second and fourth rows is in [Validation errors, one by one](/reference/diagnostics-catalog).

## Next steps

- [Authentication](/security/authentication)
- [Production checklist](/security/checklist)
