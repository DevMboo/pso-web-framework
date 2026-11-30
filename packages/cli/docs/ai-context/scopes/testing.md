---
title: "Task: write or run tests"
description: Exact rules for testing any PSO project with PSO Testing - native runners, the PSO library of each language, categories, pending scenarios, pso test, pso make:test and pso testing:install.
order: 45
scope: testing
base: false
requires: [cli]
keywords: [ai, task, testing, pso test, make:test, testing:install, junit, xunit, phpunit, pytest, node:test, pending]
---
- Run tests with `pso test` (unit only by default), `pso test --service|--orchestrator|--fei|--mei <name>`, `--type unit|contract|integration|e2e|all`, `--filter <text>`, `--failed`, `--coverage`. Exit codes: 0 passed, 1 failed, 2 usage, 3 runner/project failure, 4 no tests, 130 cancelled. Read `--json` (schema `pso.test-report/1`) instead of parsing the text output.
- Write tests with the project's native framework: JUnit 5 + AssertJ + Spring Test (Spring Boot), xUnit v3 (ASP.NET Core), PHPUnit 12+ (Laravel), pytest (FastAPI, Django), `node:test` (orchestrator and frontends) with Testing Library (React), TestBed (Angular) or Vue Test Utils. Never add jest, vitest, mocha, Vite or Axios.
- Use the PSO library of the language only for what the native tools lack: `com.pso.test.PsoAssert` (Java), `Pso.Testing.PsoAssert` (C#), `Pso\Testing\PsoAssertions` (PHP trait), `pso_testing` (Python), `@pso/testing` (TypeScript). Structure comparison with paths, RFC 9457 problem assertions, the test identity provider (`PsoTestJwt`, `TestIssuer` + `trust(...)`), the in-memory Dispatch (`TestDispatch`), log capture, and pending scenarios. Do not wrap native assertions.
- Structure every test as Arrange, Act, Assert with those comments. Test behaviour (a rule, a status, a problem code, what a person sees), never that a class exists.
- A scenario you cannot write yet is pending: `PsoAssert.pending("...")`, `[Fact(Skip = "incomplete: ...")]`, `$this->pending('...')`, `pending("...")` (Python), `pending(t, "...")` (TypeScript). Never leave an empty test that passes.
- Categories: unit is the default and may use an in-process in-memory store (SQLite in memory). Mark the others natively: `@IntegrationTest`/`@ContractTest`/`@EndToEndTest`, `[Trait("Category", "integration")]`, `#[Group('integration')]`, `@pytest.mark.integration`, file suffix `.integration.test.ts`. A test with a mocked database or broker is a unit test, not an integration test.
- Generate a skeleton for an existing component with `pso make:test <Name> --service <svc> [--type integration]` (one pending scenario per public method) and a real declaration check for an event with `pso make:test <event.name> --service <svc> --type contract`. Then replace each pending line with the scenario.
- Bring an existing project to PSO Testing with `pso testing:install --<kind> <name>` (or `--all`; `--dry-run` first). It never edits test files and is idempotent; do not hand-edit lock files instead.
- Frontends: `import "@pso/testing/dom"` first; arrange the orchestrator's answers with `FakeBackend`; test a MEI through `mountMeiForTest(module, ...)`, a shell through `createTestFeiRuntime(...)`, a component with `renderWithPso` / `mountWithPso` (`route` for Vue components that read the route) / `createWithPso`.
- Never put a real secret, token or production URL in a test; the test identity provider refuses `PSO_ENV=production`. Never add a test-only endpoint or authentication mode to application code.
- When a test fails, read the `PSO_TEST_*` diagnostic (location, expected, actual, differences) from `pso test` or `pso test:report --json`; fields listed as not reported were not given by the runner and must not be assumed.
