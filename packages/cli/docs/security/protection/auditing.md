---
title: Security auditing
description: What pso security:check, security:audit and security:policy examine, every finding id, real findings with their fixes, and how to run them in CI.
order: 30
keywords: [audit, security:check, security:audit, findings, SEC001, SEC005, ci]
related: [security/checklist, security/transport/secrets, operations/ci/ci-cd, security/secure-routing]
status: implemented
---
> [!STATUS]
> `pso security:audit` runs `npm audit` for Node services and an OSV-Scanner CVE scan for each Maven project. When OSV-Scanner is not installed the row says the scan did not run; `--strict` turns that into a failure.
>
> **Not validated:** the Maven scan against a real OSV-Scanner on this release's build machine; the tests run the scan with a stand-in scanner.

Audits examine **real files and configuration**, never assumptions, and print findings with severity, resource and remediation. They never print secrets.

## `pso security:check`

Exit code `1` on high or critical findings (`--strict` also fails on medium).

| Id | Severity | Finding |
|---|---|---|
| SEC001 | critical | private key material in a file that is not git-ignored |
| SEC003 | medium | private key file readable by group or others (POSIX) |
| SEC004 | high / info | public state-changing route / list of public routes |
| SEC005 | high (info in development without `pso.infra.json`, where `pso dev` provides the development identity) | `jwt` guard used but issuer, audience or key source not configured |
| SEC006 | high / critical / medium | Spring chain without `anyRequest().authenticated()`, `anyRequest().permitAll()`, or `permitAll()` beyond health |
| SEC007 | high | JWKS fetched over plain http |
| SEC008 | high | secret stored as plain text in configuration |
| SEC009 | medium | `server.host` binds all interfaces |
| SEC010 | high | hard-coded credential in service configuration |
| SEC011 | high | route registry invalid (`PSO_ROUTE_*` / `PSO_MODULE_*`) |
| SEC014 | high | a secret value (a variable named `*_PASSWORD`, `*_SECRET`, `*_TOKEN`, `*_API_KEY` and the like, or `user:password@` in a URL) in an environment file Git keeps, such as a service's `.env.development`. A `${NAME}` or `secret://` reference is not a secret |
| SEC015 | low | an environment file Git keeps points a database or an identity provider (`PSO_DB_HOST`, `DB_URL`, `*_JWKS_URI`, `*_TOKEN_URI`) off the machine: whoever runs `pso dev` sends their credentials there. Loopback and single-label container names are not reported |

### Real findings, and what to do

A fresh orchestrator with a guarded route and no JWT settings, checked with `--env production` (expected; in development without `pso.infra.json` the same finding is `INFO`, because `pso dev` provides the development identity):

```text evidence="expected"
HIGH     SEC005 gateway
         jwt guard is used but security.authentication.issuer, security.authentication.audience, a key source (security.authentication.jwks.uri or security.authentication.publicKey.file) is not configured for "production"; the orchestrator will refuse to start
         fix: Declare security.authentication.* in pso.config.json (or set the PSO_JWT_* environment variables); the legacy security.jwt.* keys are still read
FAILED
```

Fix: set `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and a key source ([running the environment](/getting-started/running)). Re-run: with them in place a clean workspace prints `OK` (expected).

A private key that is not ignored (expected):

```text evidence="expected"
CRITICAL SEC001 keys/k-20261108-21b1a884.private.pem
         private key material is stored in a file that is not git-ignored
         fix: Remove it from the repository history, rotate the key (pso security:rotate) and ignore the keys directory
FAILED
```

Fix: add `keys/*.private.pem` to `.gitignore`; if it was ever committed, treat the key as compromised and rotate ([keys](/security/transport/keys-and-pem)).

## `pso security:audit`

| Service | Scan | Needs |
|---|---|---|
| Node | `npm audit --omit=dev` | a `package-lock.json` and the npm registry |
| Maven (Spring) | SNAPSHOT and version-range dependencies in `pom.xml` | nothing |
| Maven (Spring) | known vulnerabilities (CVE, GHSA) of the dependencies, with [OSV-Scanner](https://google.github.io/osv-scanner/) | `osv-scanner` on the PATH (or named by `PSO_OSV_SCANNER`) and access to osv.dev |

The Maven CVE scan runs `osv-scanner scan --format json --recursive <service>`. This is the same adapter the deployment agent runs before a release ([Cloud overview](/operations/servers/overview)). OSV-Scanner resolves the dependencies of `pom.xml` (and reads any jar under the service) and asks the OSV database. PSO keeps no vulnerability database of its own. Each advisory is listed with its severity, from the CVSS score or the advisory's own rating, most severe first. Like `npm audit`, any advisory is a finding (exit `1`).

Every row has one of four states:

| State | Meaning |
|---|---|
| `ok` | the scan ran and found nothing |
| `findings` | the scan ran and found something (exit `1`) |
| `skipped` | there was nothing it could run on (no lockfile, no `pom.xml`) |
| `unavailable` | it could not run: OSV-Scanner not installed, osv.dev unreachable, timed out, unreadable output; the reason is printed |

A scan that did not run is never shown as `ok`. By default `skipped` and `unavailable` do not fail the command, but it prints how many scans did not run. `--strict` fails (exit `1`) when any scan could not run, which is what a CI job that relies on the audit wants. Output on a machine without OSV-Scanner:

```text evidence="verified"
OK          catalog          pom scan: no SNAPSHOT or ranged versions
UNAVAILABLE catalog          maven cve scan (osv-scanner): osv-scanner is not installed or not executable on this machine. Install OSV-Scanner (https://google.github.io/osv-scanner/) on this machine or in the CI environment; Java dependencies were NOT scanned
SKIPPED     gateway          npm audit: no package-lock.json (run npm install first)
2 scan(s) did not run: their dependencies were NOT checked (use --strict to fail the audit when a scan cannot run)
```

With OSV-Scanner installed, a finding is printed as a `FINDINGS` row followed by one line per advisory (`HIGH     GHSA-...  group:artifact@version  summary`); `--json` lists all of them with their counts per severity.

## `pso security:policy`

Prints the effective authorization policy: every route's access, guards and scopes, and whether each Spring service is deny-by-default (verified output on [Secure routing](/security/secure-routing)).

## Running them in CI

```yaml
- run: pso validate
- run: pso security:check --strict
- run: pso security:audit --strict
- run: pso config:validate
```

`security:check` and `validate` need no dependencies installed and no running services, so they are cheap to run on every pull request ([CI/CD](/operations/ci/ci-cd)). `security:audit` needs the network, and OSV-Scanner on the runner for Maven services; with `--strict` a runner without it fails instead of passing unscanned.

## What an audit cannot tell you

A clean result means the checked rules hold. It does not prove the identity provider is configured well, that scopes are the right ones, or that business authorization is correct. Pair it with review ([checklist](/security/checklist)).

## Common mistakes

- Treating `OK` as a security review.
- Running `security:check` only locally.
- Ignoring `info` findings: the list of public routes is the thing a reviewer should read.

## Next steps

- [Production checklist](/security/checklist)
- [Secure routing](/security/secure-routing)
