---
title: CI/CD
description: The generated GitHub Actions workflow, the checks worth running in any CI in the order that fails fastest, and a release pipeline that produces checksummed, signed artifacts.
order: 10
status: implemented
keywords: [ci, github actions, pipeline, continuous integration, release, checksums, sbom]
related: [operations/containers/docker, security/protection/auditing, operations/releases/distribution-and-installation, operations/containers/build-and-deploy]
---
> [!STATUS]
> **Not validated:** the generated workflow has not been executed on GitHub Actions.
>
> **Distribution:** the CI runner needs the PSO CLI and artifacts from a release or a checkout, because they are not published.

`pso docker:init` writes `.github/workflows/ci.yml` with three jobs:

| Job | Steps |
|---|---|
| `orchestrator` | Node 24, `npm install`, TypeScript check, `npm audit --omit=dev --audit-level=high` |
| `spring` (matrix over services) | Temurin 21 with Maven cache, `./mvnw -B -ntp verify` |
| `compose` | `cp .env.example .env`, `docker compose config --quiet` |

The workflow is generated and statically checked; it has **not been executed on GitHub** here. It also assumes the PSO artifacts are installable in the runner (see the Docker page's warning).

## Checks to add, in order of cost

If the `pso` CLI is available in your pipeline, run the cheap, dependency-free checks first so a broken change fails in seconds:

| Step | Needs | Catches |
|---|---|---|
| `pso validate` | nothing installed | structure, routes, contracts, module wiring |
| `pso config:validate --env production` | nothing installed | unknown keys (errors in production and with `--strict`), wrong types, plaintext secrets |
| `pso security:check --strict` | nothing installed | missing JWT config, unignored keys, hard-coded credentials, risky public routes |
| `pso lint` | npm dependencies | the three above plus TypeScript type-check |
| `pso test` | the project's native runner (natively or in the toolchain image) | every project's unit tests; `--report junit` for the CI system, exit code as the gate ([Running tests](/testing/running)) |
| `pso security:audit` | network | npm advisories; SNAPSHOT/range scan of POMs |
| `pso build` | npm and Maven | artifacts with SHA-256 manifest |

then `pso deploy:plan` for review and `pso deploy --yes` from a protected, manually approved job. Deployment never happens implicitly.

```yaml
# an extra job in your own workflow
pso-checks:
  runs-on: ubuntu-latest
  steps:
    - uses: actions/checkout@v4
    - uses: actions/setup-node@v4
      with: { node-version: "24" }
    - run: node path/to/pso/packages/cli/bin/pso.js validate
    - run: node path/to/pso/packages/cli/bin/pso.js security:check --strict
```

(Illustrative: how you obtain the CLI in CI depends on how you install it; the packages are not published, see [installation](/getting-started/installation).)

## A release pipeline

To produce publishable evidence for each release, run the release scripts from the framework repository in a protected job:

```bash
node support/scripts/release.mjs npm  --out ./release/npm   --sign-key "$SIGNING_KEY_FILE"
node support/scripts/release-maven.mjs --out ./release/maven --sign-key "$SIGNING_KEY_FILE"
node support/scripts/verify-release.mjs ./release/npm --trust release-public.pem
```

They pack the artifacts, write SHA-256 sums, a CycloneDX SBOM, a licence inventory and a secret scan, and (with a key supplied from the CI secret store, never from the repository) sign the checksums and a provenance statement. Nothing is published by the scripts. See [Distribution](/operations/releases/distribution-and-installation) for what each stage proves and what it does not (the provenance is self-asserted, not an attested SLSA build; there is no GPG or Authenticode signing).

## Pipeline hygiene

- Keep secrets in the CI secret store; the scripts refuse a signing key located inside the repository.
- Run the cheap checks on every pull request; the expensive ones on merge.
- Archive `manifest.json`, `SHA256SUMS` and the SBOM with the release.
- Never let a pull request from a fork access deployment credentials.

## Common mistakes

- Deploying from the same job that runs untrusted code.
- Caching `node_modules` across Node major versions.
- Treating `npm audit` as complete: Maven dependencies are not scanned by PSO.

## Next steps

- [Docker](/operations/containers/docker)
- [Build and deploy](/operations/containers/build-and-deploy)
