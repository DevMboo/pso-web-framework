---
title: Testing FastAPI services
description: pytest in a FastAPI service, the generated tests and fixtures, the pso-testing library (test identity provider, problem assertions, in-memory Dispatch) and how pso test runs, categorizes and reports them.
order: 7
keywords: [fastapi, pytest, pso-testing, pso test, TestIssuer, assert_problem, TestDispatch, markers, coverage, conftest, TestClient]
related: [testing/overview, testing/running, testing/libraries, testing/diagnostics, backends/fastapi/security, backends/fastapi/dispatch]
---
A FastAPI service is tested with pytest, FastAPI's `TestClient` and plain `assert`, exactly as without PSO. `pso-testing` adds what PSO-specific tests need and nothing else: tokens that the service's **real** verifier accepts, assertions for RFC 9457 problems, the real Dispatch runtime on an in-process transport, and a pytest plugin. `pso test` runs pytest and reports the result in the same format as every other runtime ([Running tests](/testing/running)).

## What a new service contains

The `dev` dependency group of `pyproject.toml` pins the tools, and pytest is configured for async tests:

```toml title="pyproject.toml (excerpt)"
[dependency-groups]
dev = ["pso-testing==0.3.0", "pytest==9.2.0", "pytest-cov==7.1.0", "pytest-asyncio==1.5.0", "aiosqlite==0.22.1", "httpx2==2.16.2"]

[tool.pytest.ini_options]
asyncio_mode = "auto"
testpaths = ["tests"]
pythonpath = ["."]
```

| File | What it tests |
|---|---|
| `tests/conftest.py` | no test: sets the PSO environment, creates a test identity provider and a `client` fixture on SQLite |
| `tests/test_health.py` | every template: `/health/live` answers, and an anonymous request is refused with a `401` problem |
| `tests/test_products.py` | the products API through the whole pipeline: security, validation, problems, the CRUD lifecycle |
| `tests/test_product_schema.py` | the request rules of `ProductRequest`, without HTTP or a database |

`asyncio_mode = "auto"` means an `async def test_...` needs no decorator. `pythonpath = ["."]` lets tests import `app`.

## The fixture that makes the pipeline real

```python title="tests/conftest.py"
"""The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL."""

import os

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

ISSUER, AUDIENCE = "https://idp.test", "pso-api"
...

from pso_testing import TestIssuer  # noqa: E402 - the PSO environment above is read when the application is imported

from app.db import Base  # noqa: E402
from app.main import app, pso  # noqa: E402

# PSO Testing: a test identity provider; the service's REAL verifier trusts its key (issuer, audience, algorithms and expiry still checked)
IDP = TestIssuer(issuer=ISSUER, audience=AUDIENCE)


def token(*scopes: str) -> str:
    return IDP.token("tester", scopes=scopes)


@pytest.fixture()
def client() -> TestClient:
    IDP.trust(pso.service)
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
    with TestClient(app) as c:
        app.state.pso_sessions = async_sessionmaker(engine, expire_on_commit=False)
        c.portal.call(_create_schema, engine)  # type: ignore[union-attr]
        yield c
...
```

Three decisions are worth understanding before you change it:

1. **The environment is set before `app.main` is imported** (the omitted line sets the service name, the prefix, the `PSO_JWT_*` values, text logs and a high rate-limit burst). The settings are read once, at import, so a variable set later has no effect.
2. **`IDP.trust(pso.service)` keeps validation real.** It replaces only the key source of the verifier with the test issuer's in-memory ES256 key. Issuer, audience, algorithm, expiry and `sub` are still checked, so a test with a wrong audience fails as production would. `TestIssuer` refuses to run when `PSO_ENV=production`.
3. **`TestClient(app)` runs the lifespan**, so the route-rule check and the middleware are the production ones. The session factory is swapped for SQLite after start-up; see [Database: tests](/backends/fastapi/database#tests) for what that does not cover.

## Writing a test

Arrange, act, assert, with the helpers where they say more than `assert`:

```python title="tests/test_product_problems.py (your code)"
from uuid import uuid4

from conftest import token
from pso_testing import assert_problem

BASE = "/billing/products"


def test_an_unknown_product_is_a_problem(client) -> None:  # type: ignore[no-untyped-def]
    # Arrange
    headers = {"authorization": f"Bearer {token('products:read')}"}
    # Act
    response = client.get(f"{BASE}/{uuid4()}", headers=headers)
    # Assert
    assert_problem(response, status=404, code="PSO_HTTP_NOT_FOUND")
```

`assert_problem` checks the status, `application/problem+json`, `type`, `title`, the `status` member and the code. `IDP.token(sub, scopes=..., roles=..., expires_in=..., **claims)` builds any identity, including expired or role-bearing ones; `IDP.headers(...)` returns the `Authorization` header directly.

| Helper | Use |
|---|---|
| `assert_equals(actual, expected)`, `assert_matches(actual, shape)` | structures, with a path for every difference |
| `assert_response(r, status=, content_type=, json_body=, matches=)` | an HTTP response; returns the body |
| `assert_problem(r, status=, code=, title=)` | an RFC 9457 problem |
| `assert_raises(Error, match=)` | a context manager; the exception is in `caught["error"]` |
| `LogCapture()` | `with LogCapture() as logs:` then `logs.assert_logged("error", "...")` |
| `pending("reason")` | a scenario not written yet: reported as incomplete, never as passed |
| the `pso_issuer` fixture | a `TestIssuer` with the configured issuer and audience |

## Testing events

`pso_testing.dispatch.TestDispatch` is the real Dispatch runtime (contracts, schema validation, envelope, retries, dead letters) on an in-process transport, loaded from the service's own `dispatch/` folder. It is not a broker: Redis, RabbitMQ and Kafka behaviour belongs to integration tests.

```python title="tests/test_invoice_events.py (your code)"
"""Contract tests of invoice.paid: the real Dispatch runtime, in-process adapter."""

from pathlib import Path

import pytest

from pso.errors import DispatchError
from pso_testing import assert_raises
from pso_testing.dispatch import TestDispatch

EVENTS = Path(__file__).resolve().parents[1] / "dispatch"


@pytest.mark.contract
async def test_invoice_paid_is_published_with_its_contract() -> None:
    bus = TestDispatch("billing", EVENTS)
    await bus.dispatch.publish("invoice.paid", {"invoiceId": "inv-1", "total": 12.5})
    bus.assert_published("invoice.paid", {"invoiceId": "inv-1"})


@pytest.mark.contract
async def test_a_payload_outside_the_schema_is_refused() -> None:
    bus = TestDispatch("billing", EVENTS)
    with assert_raises(DispatchError):
        await bus.dispatch.publish("invoice.paid", {"invoiceId": "inv-1"})
    bus.assert_nothing_published()
```

## How `pso test` runs it

```bash
pso test --service billing                    # unit tests (the default category)
pso test --service billing --type contract    # tests marked @pytest.mark.contract
pso test --service billing --type all --coverage
pso test --service billing --filter unknown_product
```

The plugin in `pso-testing` registers three markers: `integration`, `contract` and `e2e`. A test without one is a unit test. `pso test` turns the category into a marker expression and runs, in the service folder, `uv run pytest -q --junitxml=<run>/junit.xml -o junit_family=xunit2 -m "not integration and not contract and not e2e"` for unit tests (`-m contract` for contract tests, and so on). `--filter` becomes `-k`, and `--coverage` adds `--cov=app` with a Cobertura report. `--watch` is not available: pytest has no watch mode. The JUnit report is what PSO reads, so plain `uv run pytest` keeps working for your editor.

```text evidence="expected"
Project:  billing
Runtime:  FastAPI (pytest)
Category: Unit
Runner:   pytest

PASS  tests.test_health              2/2
PASS  tests.test_product_problems    1/1
PASS  tests.test_product_schema      6/6
PASS  tests.test_products            2/2

Coverage (cobertura): lines 76.7% (158/206), branches 45% (9/20)
```

A failed PSO assertion is reported with the path that differs, not only pytest's text:

```text evidence="expected"
FAIL  tests.test_product_problems    0/1

PSO_TEST_ASSERTION_FAILED  Expected and actual results differ

Path: $.code
  Expected: "PSO_HTTP_CONFLICT"
  Actual:   "PSO_HTTP_NOT_FOUND"
```

The plugin adds the same structured comparison to a plain `assert actual == expected`.

## Integration tests

Mark tests that need real infrastructure with `@pytest.mark.integration`, so the default run stays fast. PSO provides no PostgreSQL or broker fixture for Python: start them yourself (for example `pso dev --service billing --with-dependencies` in another terminal), give the test process the same `PSO_DB_*` or `PSO_DISPATCH_*` values, and run `pso test --service billing --type integration`. A category with no test is reported as `PSO_TEST_NO_TESTS_FOUND`, a runner failure rather than a pass.

## What goes wrong

| You see | Cause and fix |
|---|---|
| `PSO_TEST_COMPILATION_FAILED` | an import error in the app or the tests (for example a module imported before `pso` exists); run `uv run pytest -q` to see the trace |
| every request is `401` in tests | the test environment was set after `app.main` was imported, or `IDP.trust(pso.service)` was not called |
| `429` in a long test module | the rate limit counts test requests too; the generated environment raises the burst, keep that line |
| `TestSecurityError` | `PSO_ENV=production` in the test process: test identities refuse to exist there |
| `PSO_TEST_NO_TESTS_FOUND` for `--type all` | the categories without tests are reported; add tests or run the category you have |

## Common mistakes

- Making a route `public` so a test can call it without a token.
- Mocking the verifier instead of trusting a `TestIssuer`: the test would no longer check issuer, audience or expiry.
- Asserting on whole problem bodies, including the `correlationId` that changes on every request: use `assert_problem`.
