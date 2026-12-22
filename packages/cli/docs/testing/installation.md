---
title: Installing PSO Testing
description: What every new PSO project contains for testing, and how pso testing:install brings an existing project to the same state idempotently, without touching its tests, with a dry run and an incompatibility check before anything is written.
order: 2
status: implemented
keywords: [testing:install, templates, dependencies, migration, idempotent, dry-run, locks, vendored]
related: [testing/overview, testing/running, testing/libraries]
---
Every project created by PSO 0.3.0 already contains PSO Testing. A project created before (or by hand) gets it with `pso testing:install`.

## What a new project contains

| Project | Test dependencies | Tests it starts with | Coverage |
|---|---|---|---|
| Spring Boot | `com.pso:pso-test` (JUnit 5, AssertJ, Spring Test come from `spring-boot-starter-test`) | controller tests, database migration test, mapper test of the reference CRUD | JaCoCo, run by `pso test --coverage` without a pom change |
| ASP.NET Core | `Pso.Testing`, `Microsoft.Testing.Extensions.CodeCoverage` in `Directory.Packages.props` | API tests on SQLite in memory, a contract test of the problem format | Cobertura |
| Laravel | `pso/testing` in `require-dev`; a `Unit` suite and a `<source>` in `phpunit.xml` | feature tests of the API, unit tests of the rules | Clover (pcov in the PHP toolchain image) |
| FastAPI, Django | `pso-testing` and `pytest-cov` in the `dev` dependency group | API tests with a test identity provider, schema or rule tests | Cobertura |
| Rust (experimental) | the `pso-testing` crate in `[dev-dependencies]`, vendored with the PSO kit | a health test, request rule tests, integration tests of the products API on a throwaway database | LCOV, from the toolchain's llvm-tools (installed on the first `pso test --coverage`) |
| Orchestrator | `@pso/testing` in `devDependencies` | security test on the real security runtime, CRUD provider test | LCOV |
| FEI, MEI (React, Angular, Vue) | `@pso/testing`, `jsdom`, Testing Library or Vue Test Utils | the shell redirects a visitor and lets a signed-in user in; the MEI page lists, shows a 403 problem and unmounts | LCOV |

Test dependencies are always development dependencies: the production images install with `--omit=dev`, `--no-dev` or `uv sync --no-dev`, Maven keeps them in `test` scope and the .NET test project is never published.

## pso testing:install

```bash
pso testing:install --all --dry-run     # what would change, project by project
pso testing:install --all               # apply
pso testing:install --service billing   # one project (also --orchestrator, --fei, --mei)
```

For each selected project the command:

1. **Detects** the runtime and what is already there (an existing `pso-test`, `Pso.Testing`, `pso/testing`, `pso-testing` or `@pso/testing`; jest, vitest or mocha; an existing `scripts.test`).
2. **Refuses an incompatible project before writing anything**: a React frontend older than React 18, a frontend without TypeScript, a Spring service without its Maven Wrapper or on JUnit 4 only, a .NET service without central package management, without a test project, on xunit 2 / VSTest instead of xunit.v3 on Microsoft.Testing.Platform, a Laravel service without PHPUnit or on PHPUnit older than 12 (Pest is not wrapped), a Python service without a `pyproject.toml` dev group with pytest.
3. **Adds only what is missing**: the PSO library of the ecosystem, the coverage tool, the `phpunit.xml` coverage scope. Packages already present are kept with their version. A Vue frontend also gets the npm `overrides` its new projects have: `@vue/test-utils` brings `js-beautify`, whose newest release still asks for `glob` 13 and `editorconfig` 3, both with security advisories, so the override moves them to `glob` ^14.0.6 and `editorconfig` ^4.0.3. An override you already have for `js-beautify` is kept.
4. **Keeps your tests and configuration**: test files are never written or rewritten; a different `scripts.test` stays yours (`pso test` runs the PSO runner itself); jest or vitest keep running your existing tests.
5. **Updates the locks** with the same tool the project uses (Maven needs none; `dotnet restore --use-lock-file`, `composer update --lock`, `uv lock`, `npm install`), in the pinned toolchain image when the tool is not installed.
6. **Vendors** PSO packages the way the project already receives them (`vendor/pso/*.tgz`, `.pso/vendor/nuget`, `.pso/vendor/composer`, `.pso/vendor/python`), never as a path on one machine.

Running it again changes nothing:

```text evidence="verified"
billing (service, dotnet)
  already installed: nothing to change
catalog (service, spring-boot)
  already installed: nothing to change
  kept: com.pso:pso-test (already present)
```

## Migrating an existing workspace

1. Commit your work, then run `pso testing:install --all --dry-run` and read the plan.
2. Run `pso testing:install --all`. Review the diff: only manifests, locks and vendored packages change.
3. Run `pso test --all`. Tests that failed before still fail: the install does not repair them, and the report shows exactly where they fail.
4. Optionally replace hand-written test identity providers and JSON comparisons with the PSO library of each language ([Testing libraries](/testing/libraries)).

## Troubleshooting

- `PSO_TEST_DEPENDENCY_MISSING` after an install: the lock could not be refreshed (offline, a private registry). Run the project's own restore once, then `pso test` again.
- `has no "typescript" dependency`: the frontend harness compiles tests with the project's own TypeScript; add it to `devDependencies`.
- A frontend created before 0.3.0 has tests that expect the domain's original paths. If the project's API paths were changed by hand, those tests fail before and after the install, and `pso test` shows the structured difference.
