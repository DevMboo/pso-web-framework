---
title: Test diagnostics
description: The PSO_TEST_* diagnostic codes, what each failure carries (project, runtime, category, suite, test, file, line, expected, actual, differences, exception, stack, duration), where the values come from, what is never invented, and how secrets are redacted.
order: 7
status: implemented
keywords: [PSO_TEST_ASSERTION_FAILED, diagnostics, structured diff, redaction, location, expected, actual, stack trace, junit, trx]
related: [testing/running, testing/libraries, studio/testing-center, reference/diagnostics]
---
Every failure `pso test` reports has a `PSO_TEST_*` code and the same fields, whatever the runner. The values come from what the runner reported in its structured output; a field the runner did not report is listed as *not reported* instead of being guessed.

## Codes

| Code | Meaning | Typical cause |
|---|---|---|
| `PSO_TEST_ASSERTION_FAILED` | expected and actual results differ | an assertion of the test |
| `PSO_TEST_UNEXPECTED_EXCEPTION` | the test threw an exception it did not expect | a `KeyError`, a `NullPointerException`, a 500 from the code under test |
| `PSO_TEST_TIMEOUT` | the execution exceeded its time limit | a test waiting forever; `--timeout` |
| `PSO_TEST_COMPILATION_FAILED` | the project or its tests do not compile | a type error, a missing import |
| `PSO_TEST_DEPENDENCY_MISSING` | a dependency or tool the tests need is missing | dependencies not installed, restore failed, no runtime and no Docker |
| `PSO_TEST_SETUP_FAILED` | the test preparation failed | a fixture, `setUp`, `@BeforeEach`, a constructor |
| `PSO_TEST_INFRA_UNAVAILABLE` | infrastructure the tests need is unavailable | a database or broker for integration tests, the container engine |
| `PSO_TEST_CONTRACT_MISMATCH` | a contract is incompatible | a schema or envelope assertion |
| `PSO_TEST_COVERAGE_BELOW_THRESHOLD` | coverage is below the threshold | `--threshold-lines`, `--threshold-branches` |
| `PSO_TEST_RUNNER_FAILED` | the runner failed without reporting results | a crash of the runner, an unreadable report |
| `PSO_TEST_NO_TESTS_FOUND` | no test was discovered | an empty suite, a filter that matches nothing |
| `PSO_TEST_CANCELLED` | the execution was cancelled | Ctrl+C, Cancel in Studio |

The first six describe one test; the others are failures of a project run and are shown apart from test failures.

## What a failure carries

| Field | Source |
|---|---|
| project, runtime, category, runner | the engine |
| suite, test, duration | the runner's report (JUnit XML or TRX) |
| file and line | the first stack frame inside the project's own files (container paths mapped back; dependencies and files outside the project are never shown) |
| expected, actual, differences | a PSO assertion's structured payload (`pso-assertion`); else the runner's own message format (`runner-text`: JUnit, AssertJ, xUnit, PHPUnit, pytest) |
| exception | the runner's type attribute, or the type at the start of the message (pytest) |
| stack | the original stack trace, bounded and redacted (`--verbose` prints it) |

Studio shows the same fields and, for the location, an excerpt of the source with the line marked.

## Structured differences

A PSO assertion reports every differing path, not just "objects differ":

```text evidence="verified"
PSO_TEST_ASSERTION_FAILED  Expected and actual results differ

Test:
  test/panng.test.ts > the service talks to the orchestrator paths only and encodes identifiers

Location:
  test/panng.test.ts:21:12

Path: $[0]
  Expected: "/panng"
  Actual:   "/products"
Path: $[1]
  Expected: "/panng/a%2Fb%20c"
  Actual:   "/products/a%2Fb%20c"
```

Kinds are `changed`, `missing`, `unexpected` and `type` (for example the string `"10.00"` against the number `10`).

## Redaction

Before anything is shown, stored or exported, PSO removes: private keys (PEM blocks), `Bearer` and `Basic` credentials, JSON Web Tokens, `password=`, `secret=`, `token=`, `api_key=` style pairs, and credentials in URLs (`postgres://user:secret@host`). In a structured difference, the value under a key that looks sensitive (password, secret, token, authorization, api key, private key, cookie) is never shown, only that it differs. The same rules are implemented in the five PSO testing libraries and in the engine.

## Troubleshooting

- *Not reported by the runner: expected, actual*: the runner's message has no recognizable format (a custom message, `assertTrue`). Use a PSO assertion to get structured values.
- *Location unavailable*: the stack has no frame inside the project (a failure in a framework hook). The suite file is shown when the runner reports it.
- A JUnit report that cannot be parsed becomes `PSO_TEST_RUNNER_FAILED` with the last lines of the runner's output; it is never counted as passed.
