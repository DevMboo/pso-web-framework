---
title: PSO Testing
description: One testing experience for every PSO project type (Spring Boot, ASP.NET Core, Laravel, FastAPI, Django, the Node/TypeScript orchestrator and React, Angular and Vue frontends): native runners, a PSO testing library per language, one report, the CLI and the Studio Testing Center.
order: 1
status: implemented
keywords: [testing, pso test, junit, xunit, pytest, phpunit, node:test, coverage, diagnostics, studio, categories, aaa]
related: [testing/installation, testing/running, testing/libraries, testing/frontend, testing/generators, testing/diagnostics, studio/testing-center]
---
> [!STATUS]
> **Implemented in 0.3.0 and verified** on all eleven project types (Spring Boot, ASP.NET Core, Laravel, FastAPI, Django, the orchestrator, and a FEI and a MEI in React, Angular and Vue): templates, `pso testing:install` on an existing 0.3.0 workspace, `pso test`, `pso make:test`, coverage, reports and the Studio Testing Center. The limits are listed at the end of this page.

PSO Testing gives every project of a workspace the same testing experience without replacing the tools each ecosystem already trusts. A Spring Boot service is still tested with JUnit 5, Mockito and Spring Test; an ASP.NET Core service with xUnit; a Laravel service with PHPUnit; FastAPI and Django with pytest; the orchestrator and the frontends with `node:test`, Testing Library, Angular TestBed and Vue Test Utils. PSO adds three things on top:

1. **A testing library per language**, distributed the native way (Maven, NuGet, Composer, a Python wheel, an npm package). It contains only what the native tools do not: structured differences, assertions for HTTP responses and RFC 9457 problems, a test identity provider, an in-memory Dispatch, PSO harnesses for FEIs and MEIs, and a way to mark a scenario as pending. Native assertions are not wrapped or duplicated.
2. **One engine**, used by both `pso test` and Studio, that runs each project with its own runner, reads the runner's structured report (JUnit XML, TRX, JaCoCo, Cobertura, LCOV, Clover) and turns it into one versioned report with stable test ids, `PSO_TEST_*` diagnostics and real coverage.
3. **Conventions and generators**: every new project starts with real tests, `pso testing:install` brings an existing project to the same state without touching its tests, and `pso make:test` writes a native test skeleton for an existing component.

## Architecture

```architecture title="One pso test run"
developer (client)
  pso test or the Studio Testing Center (library) # starts a run | selection, categories, filters, coverage
    PSO testing engine (orchestrator) # one job per project | plans the native command, runs it natively or in the toolchain image, normalizes
      Maven Surefire, JUnit 5 (service) # Spring Boot | JUnit XML, JaCoCo
      dotnet test, xunit.v3 on MTP (service) # ASP.NET Core | JUnit XML, Cobertura
      PHPUnit (service) # Laravel | JUnit XML, events log, Clover
      uv + pytest (service) # FastAPI, Django | JUnit XML, Cobertura
      node:test + @pso/testing/register (service) # orchestrator, FEIs, MEIs | JUnit XML, LCOV
    pso.test-report/1 (database) # writes | .infra/work/testing/runs history, JSON, JUnit and HTML exports, PSO_TEST_* diagnostics
```

The runner is always the project's own. When the runtime is not installed on the machine, `pso test` uses the same pinned toolchain image as the rest of PSO 0.3.0 (`--toolchain auto|native|docker`); PSO never installs a language runtime.

## Test categories

| Category | Default | What it may use | How it is selected |
|---|---|---|---|
| `unit` | yes | the code under test and test doubles; an in-process, in-memory store (SQLite in memory, H2) is allowed | everything not tagged as another category |
| `contract` | no | declarations and schemas (Dispatch events, API payloads) | JUnit tag, xUnit trait, PHPUnit group or pytest marker `contract`; `*.contract.test.ts` |
| `integration` | no | real infrastructure (a database, a broker) started for the test | tag/trait/group/marker `integration`; `*.integration.test.ts` |
| `e2e` | no | a running stack, end to end | tag/trait/group/marker `e2e`; `*.e2e.test.ts` |

A test that replaces the database or the broker with a mock is a unit test, whatever its name: mocked infrastructure is never evidence of integration. `pso test` runs unit tests unless `--type` says otherwise (`--type integration`, `--type unit,contract`, `--type all`).

## Conventions

- **Arrange, Act, Assert.** Every generated test is written in three visible steps, and the generators keep that shape.
- **No meaningless tests.** A template's tests check behaviour (a rule, a status code, a problem, what a person sees), never that a class exists.
- **Pending is not passed.** A scenario that is not written yet is marked pending with the library of its language (`pending(...)`), and every report counts it as *incomplete*, separately from passed and skipped.
- **Test-only code stays in tests.** The test identity provider refuses to run in a production environment, and nothing in PSO Testing adds an endpoint or an authentication mode to the application.

## Limits and what is not provided

- Browser end-to-end tests (Playwright against a deployed stack) are not run by `pso test`; the `e2e` category runs whatever the project tags as e2e with its own runner.
- `--watch` is supported for Node projects (the orchestrator and the frontends, with Node's own watch mode) and for Rust services (PSO watches the sources and runs `cargo test` again). The JVM, .NET, PHP and Python runners have no watch mode that `pso test` drives; it says so instead of ignoring the option.
- Coverage numbers are the project's own tool's numbers. A metric a tool does not measure (branches with pytest-cov's default, PHPUnit's Clover branches) is reported as *unavailable*, never as 0%.
- PSO Testing does not replace a CI system. It produces JUnit XML and a JSON report a CI system reads ([Running tests](/testing/running)).
