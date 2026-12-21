---
title: The Testing Center in PSO Studio
description: The Testing section of PSO Studio - projects and their PSO Testing state, the recorded runs, failures with their source excerpt, coverage and history, read-only by default, and runs started and cancelled from the page with pso studio --testing.
order: 40
status: implemented
keywords: [studio, testing center, run, cancel, live progress, history, coverage, source excerpt, read-only]
related: [testing/running, testing/diagnostics, testing/overview]
---
> [!STATUS]
> **Implemented and verified in a real browser** against a workspace with every project type (desktop and mobile, dark and light themes, an axe scan with no violations), including a run started and finished from the page.

Open Studio from the workspace (`pso studio`) and choose **Testing**. The Testing Center has no test logic of its own: what it shows is the history `pso test` records in the workspace, and a run started from the page is the `pso test` command itself, with the same engine, runners and report. The terminal and Studio cannot disagree.

## What it shows

- **Overview**: the number of testable projects and how many have PSO Testing, the status of the last run, passed / total, incomplete (pending) scenarios, and line coverage when the run measured it (covered / total across projects).
- **Projects**: every project with its runtime, whether PSO Testing is installed, declared but not installed yet (`npm install` pending), or absent, and its last result and coverage.
- **Results of a run**: one row per project and category with the runner used, then the runner and project failures (compilation, dependencies, crashes, timeouts) apart from failed tests.
- **Failed tests**: each with its `PSO_TEST_*` code, message, location, expected and actual values, structured differences, exception, stack trace and test output. **Show source** opens an excerpt of the file around the reported line, with the line marked.
- **Incomplete**: pending scenarios with their reason, never counted as passed.
- **Coverage**: per project and per file, as measured by the project's own tool; an unmeasured metric says *unavailable*.
- **Explorer**: every suite and test of the run.
- **History**: the last 50 runs; selecting one opens its results (the link `#/testing/<run id>` can be shared on the same machine).

## Running tests from the page

Start Studio with `pso studio --testing` (or `--ops`). The **Run** panel then offers the project (one or all), the test types, coverage, *only what failed last* and a name filter. **Run tests** starts `pso test` in the workspace; the panel shows each project as queued, running and finished with its counts, and the runner output as it arrives. **Cancel** stops the run: the `pso test` process and every runner it started, and removes the toolchain containers of that run.

Boundaries that stay in force:

- Studio listens on loopback only and needs the access cookie from the URL it printed; starting and cancelling also need a same-origin request with the `x-pso-studio` header and a JSON body.
- A project can only be one of the workspace; the test types, the filter and the options are a fixed grammar. Nothing the browser sends becomes a command line or a path.
- One run at a time (a second request gets a 409). The live output is bounded and redacted. A run started from Studio is stopped when Studio closes.
- Source excerpts are read only from files inside a project of the workspace, never from `node_modules`, `.env` files or outside the project, and they are redacted.

## Limits

- Without `--testing`, the page is read-only: it shows the recorded runs and the projects, and says how to enable runs.
- The Testing Center does not edit tests and does not install anything; `pso testing:install` and `pso make:test` are shown as commands to run.
- A recorded run is what it was when it ran: the source excerpt is read from the current file, so it can differ if the file changed since.
