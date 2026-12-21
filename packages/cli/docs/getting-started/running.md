---
title: Running the environment
description: Start, monitor and stop the whole workspace with pso dev, including the development identity and tokens (pso dev:token), what each log line means, how to check health, and how to recover from the failures you will meet first.
order: 11
keywords: [pso dev, pso dev:token, jwt, development identity, level 0, run, services:health, logs, smoke]
prerequisites: [A workspace with at least an orchestrator]
related: [operations/local/development-environment, security/authentication, operations/observability/logging, tutorials/local-debugging]
---
## 1. Nothing to configure first (level 0)

The orchestrator's routes are protected by the `jwt` guard, and they stay protected in development. You do not create keys or write a `.env` for that: in a workspace without `pso.infra.json`, `pso dev` gives every service a **development identity**.

- The first `pso dev` creates an ES256 signing key in `.infra/identity/dev/`. The `.infra/` ignore rules keep it out of Git; it is never used outside development.
- The session serves the matching public keys on `127.0.0.1` and starts each service with `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` and `PSO_JWT_ALGORITHMS`.
- `pso dev:token` signs tokens with that key (step 4). The services verify them exactly as in production: signature, issuer, audience, expiry and scopes.

A service that configures its own key source (`PSO_JWT_JWKS_URI` or `PSO_JWT_PUBLIC_KEY_FILE` in its `.env`) keeps it, and a service started with `PSO_ENV=production` never receives the development identity. When the workspace declares its infrastructure (`pso infra:init`, for HTTPS, Keycloak or containers), the identity provider declared in `pso.infra.json` replaces this one; see [Infrastructure](/operations/engine/overview).

The same holds for the database of a Spring service created with PostgreSQL (the default CRUD, or `--db postgres`): when it receives no `DB_URL`, `pso dev` starts it on a real **embedded PostgreSQL**, without Docker or an installed server.

- The service carries it in the Maven profile `pso-dev-db` and in `src/dev/java/.../DevDatabaseConfig.java`. Only `pso dev` activates them; `mvn package` and the container image contain neither.
- The data lives in `.infra/work/db/<service>/` (never committed) and survives restarts: Flyway applies only new migrations. Delete that folder to start from an empty database.
- The first start downloads the PostgreSQL binaries through Maven, once per machine (the service's own tests use the same ones).
- A `DB_URL` in the service's `.env` or in the shell, `PSO_ENV=production` or `staging`, or a `prod`/`staging` Spring profile turns it off. A service created before 0.3.2 gets it with `pso database:enable postgresql --service <name>`.

## 2. Start

```powershell
pso dev
```

Expected output (the layout comes from the command; the addresses are those of your workspace):

```text evidence="expected"
Starting 2 service(s)...
[pso] development identity: signing key created in .infra/identity/dev/ (never committed), public keys at http://127.0.0.1:<port>/.well-known/jwks.json

Ready:
  catalog            http://127.0.0.1:8081      READY/UP
  gateway            http://127.0.0.1:3000      READY/UP

Protected routes accept a development token: pso dev:token  (every scope of the routes; --scopes a,b for fewer)

Press Ctrl+C to stop.
```

What `pso dev` does, in order:

1. validates the workspace (`pso validate`) and stops if it fails;
2. without `pso.infra.json`, prepares the development identity (step 1);
3. checks that every port is free;
4. starts services in dependency order (a service listed in another's `dependsOn` starts first);
5. waits until each service's health path answers;
6. monitors them every 5 seconds;
7. writes each service's output to `.infra/work/logs/<service>.log`;
8. on Ctrl+C stops everything in reverse order.

Options (verified from `pso dev --help`): `--only a,b` starts just those services, `--install` runs `npm install` where needed, `--timeout 120` sets the seconds to wait for readiness, `--smoke` starts everything, checks it and stops (useful in CI).

## 3. Look around

```powershell
pso services:health
pso routes:list
pso studio
```

`services:health` probes every declared service and exits with code 1 if any is down. `pso studio` opens the local dashboard (loopback only, with a one-time token in the URL).

Read a service's log:

```powershell
Get-Content .infra\work\logs\gateway.log -Tail 20 -Wait
```

The orchestrator's lines look like this (Expected output; `PSO_LOG_FORMAT=json` gives one JSON object per line instead; see [Logging](/operations/observability/logging)):

```text evidence="expected"
2026-11-08 14:54:30.537 INFO  [http] orchestrator listening  host=127.0.0.1 port=3000 routes=4 modules=2
2026-11-08 14:54:30.643 WARN  [security] authentication failed  reason=missing_header route="GET /products"
```

## 4. Make a first authenticated request

In a second terminal, while `pso dev` runs:

```bash
TOKEN=$(pso dev:token)
curl -i http://127.0.0.1:3000/products -H "authorization: Bearer $TOKEN"
```

In PowerShell: `$TOKEN = pso dev:token`, then `curl.exe -i http://127.0.0.1:3000/products -H "authorization: Bearer $TOKEN"`.

`pso dev:token` prints only the token, so it can be captured. By default it carries every scope the orchestrator's routes require, for the subject `dev`, and is valid for one hour. `--scopes products:read` gives fewer scopes, `--sub` another subject, `--ttl <seconds>` another lifetime (60 to 86400), and `--json` adds the issuer, audience, scopes and expiry. The Studio API Client signs as the same `dev` user.

Real answers of the reference CRUD (verified: `products` has no service behind it yet):

```text evidence="verified"
no token                      -> 401
a token with a forged signature -> 401
--scopes nothing:here         -> 403
pso dev:token                 -> 502 (authenticated; the service behind /products is not running)
```

With a service behind the route, the last answer is the service's own. The other answers are described in [First endpoint](/getting-started/first-endpoint).

## 5. Troubleshooting: when it does not start

| What you see | Cause | Fix and verification |
|---|---|---|
| `port N is already in use` | another process owns the port | change the port in `pso.workspace.json` (to find the process on Windows run `netstat -ano` and look for the port), then run `pso dev` again |
| `dependencies are not installed` | `npm install` was not run in the orchestrator | pass `--install` or run `npm install` in `gateway/` |
| a service is `DOWN` after the timeout | it started but its health path does not answer | read `.infra/work/logs/<service>.log`; for Spring check the active profile and the `PSO_JWT_*` settings |
| every guarded request is `401` | the token is missing or expired, or the service uses its own key source, issuer or audience | take a new `pso dev:token`; read the orchestrator's `security initialized` line and the `authentication failed reason=...` warnings, and the `[pso] <service>: development identity` line of `pso dev` |
| `PSO_SEC_MISSING` and the orchestrator exits | the workspace has `pso.infra.json` without an identity provider, or the service is started outside `pso dev` | inside a declared infrastructure, choose one: `pso infra:init --identity pso-dev` (or `keycloak`); outside `pso dev`, set the `PSO_JWT_*` variables yourself ([Authentication](/security/authentication)) |
| `Connection to localhost:5432 refused` (Spring) | the service receives no `DB_URL` and has no development database (created before 0.3.2); `pso dev` prints `no DB_URL and no development database` | `pso database:enable postgresql --service <name>`, then `pso dev` again: the line `development database: embedded PostgreSQL` appears; or point `DB_URL` at your own PostgreSQL |
| Flyway reports a checksum or version mismatch at start | a migration that was already applied to the development database changed | revert the edit and add a new migration (`pso make:migration`); for throwaway development data, stop `pso dev` and delete `.infra/work/db/<service>/` |
| `startup failed ... diagnostics=["PSO_..."]` | the route registry or security configuration is invalid | run `pso validate`; fix the first diagnostic |
| the Spring service stops with a missing configuration message in prod | production requires JWT settings | set `PSO_JWT_JWKS_URI`, `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` |

After any fix the check is the same: `pso services:health` exits 0 and `GET /health/ready` answers `200`.

## 6. Good practice

- Keep one terminal for `pso dev` and use `pso services:health` from another.
- Use `PSO_LOG_LEVEL=debug` on one service while you investigate, not everywhere.
- Do not commit `.env`, `.pso/`, the generated part of `.infra/` (the `.gitignore` already keeps it out, including the development key and database) or private keys.
- Use `--only` to work on one service without starting the rest.

## Next steps

- [Development environment](/operations/local/development-environment)
- [Diagnose a local workspace](/tutorials/local-debugging)
- [Authentication](/security/authentication)
