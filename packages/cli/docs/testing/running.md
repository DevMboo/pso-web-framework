---
title: Running tests
description: pso test runs every project with its native runner and reports one result - selection, categories, filters, failed-only, coverage and thresholds, exit codes, JSON, JUnit and HTML reports, history, resource limits and CI/CD.
order: 3
status: implemented
keywords: [pso test, exit codes, json, junit, html, coverage, threshold, failed, filter, watch, ci, history, timeout, cancellation]
related: [testing/overview, testing/diagnostics, studio/testing-center, testing/installation]
---
`pso test` is one command for every project of the workspace. It runs each project with its own runner (Maven Surefire, `dotnet test`, PHPUnit, pytest, `node:test`), reads the structured report the runner writes, and prints one result.

```bash
pso test                                # unit tests of every project
pso test --service catalog              # one project (also --orchestrator, --fei, --mei)
pso test --all --type integration       # another category; --type unit,contract or --type all
pso test --filter reserve               # tests whose name contains "reserve" (case-insensitive where the runner allows)
pso test --failed                       # only the tests that failed in the last recorded run
pso test --coverage --threshold-lines 80
pso test --orchestrator gateway --watch # Node projects and Rust services
pso test --json > report.json           # the canonical report on stdout
pso test --report junit --out build/junit.xml
```

## What you see

```text evidence="verified"
Project:  billing
Runtime:  ASP.NET Core (xUnit v3)
Category: Unit
Runner:   xunit.v3 (Microsoft.Testing.Platform) in mcr.microsoft.com/dotnet/sdk:10.0.404-noble

FAIL  Billing.Tests.ProductsApiTests    1/2

PSO_TEST_ASSERTION_FAILED  Expected and actual results differ

Test:
  Billing.Tests.ProductsApiTests.CrudLifecycle

Location:
  tests/Billing.Tests/ProductsApiTests.cs:87

Expected: Created
Actual:   InternalServerError

Reproduce: pso test --service billing --type unit
```

Test failures (an assertion, an exception thrown by a test) are shown separately from runner and project failures (a compilation error, a missing dependency, a crash, a timeout): the status line counts the latter as *project run(s) with runner or project failures*. Colors are used when the terminal supports them and never carry meaning alone: every line has a word (`PASS`, `FAIL`, `TODO`, `SKIP`). `NO_COLOR=1` turns them off. `--verbose` adds the original stack trace and streams the runner's output.

A run in which nothing failed but every selected test is pending ends with `NOTHING FAILED, NOTHING PASSED (n incomplete)` and exit code 0: it is never shown as a plain `PASSED`.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | every selected test passed (pending tests are reported as incomplete) |
| 1 | at least one test failed, or a coverage threshold was not met |
| 2 | invalid usage (an unknown option, a project that does not exist) |
| 3 | a runner or project failure: compilation, missing dependency, crash, timeout |
| 4 | no test matched the selection |
| 130 | the run was cancelled (Ctrl+C, or Cancel in Studio) |

## Reports and history

Every run is recorded in `.infra/work/testing/runs/<run id>.json` (schema `pso.test-report/1`; the last 50 runs are kept, `PSO_TEST_HISTORY` changes the number). Each test has a stable id (the hash of project, suite and name), which is what `--failed`, the history and Studio use. The runner's own files are kept per run in `<project>/.pso/test-results/<run id>/<category>/`.

- `pso test:history` lists the recorded runs; `pso test:history --clear --yes` deletes them.
- `pso test:report [run id]` prints a recorded run; `--report json|junit|html [--out file]` exports it. The HTML page is self-contained, escapes every value and runs no script.

## Coverage

`--coverage` asks each runner's own coverage tool: JaCoCo for Spring Boot (through Maven goals, no pom change), `Microsoft.Testing.Extensions.CodeCoverage` for .NET, pcov with PHPUnit's Clover report for Laravel, pytest-cov for FastAPI and Django, rustc's `-C instrument-coverage` with the toolchain's llvm-tools (LCOV) for Rust, and Node's built-in coverage (LCOV) for the orchestrator, the frontends and NestJS services. Totals are sums of covered and total lines across projects, never an average of percentages. `--threshold-lines` and `--threshold-branches` fail the run (exit code 1) when a project is below; a metric the tool does not measure is *unavailable* and is not compared.

## Resource limits

- Projects run in parallel up to `--jobs` (default: a quarter of the CPU cores, between 1 and 4). The categories of one project (`--type unit,integration`) run one after the other, because they share the project's build and report folders.
- `--timeout <seconds>` (default 1800) stops a runner that does not finish: the whole process tree is stopped and a toolchain container (`pso-test-<run id>-<project>`) is removed.
- Ctrl+C stops every runner the same way and records the run as cancelled.
- The output kept in the report is bounded and redacted ([Diagnostics](/testing/diagnostics)).

## In CI/CD

```yaml
- name: Tests
  run: pso test --all --coverage --threshold-lines 70 --report junit --out build/test-results/pso.xml
- name: Publish the test report
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: pso-tests
    path: build/test-results/
```

The JUnit export is understood by every CI system; the exit code is the gate. A CI machine needs Docker or the native runtimes; nothing is installed silently.

## What can go wrong

- `PSO_TEST_DEPENDENCY_MISSING`: the project's dependencies are not installed or could not be restored. Run the project's install (`npm install`, `pso frontend:install`) or check the package sources.
- `PSO_TEST_COMPILATION_FAILED`: the tests or the code do not compile; the runner's output is in the diagnostic.
- `--watch` with a Java, .NET, PHP or Python project is refused with the runner's own alternative (for example `dotnet watch test`).
- `--failed` with no failing run recorded runs nothing and says so.
