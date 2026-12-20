---
title: Django testing
description: How a Django service is tested with pytest-django and the pso-testing library, how pso test runs it, and complete tests for access control, events, consumers and calls to other services.
order: 7
keywords: [django, pytest, pytest-django, pso-testing, TestIssuer, TestDispatch, assert_problem, assert_response, pso test, coverage, markers]
related: [testing/overview, testing/running, testing/libraries, testing/generators, backends/django/security, backends/django/dispatch]
---
A Django service is tested with pytest and pytest-django, like any Django project. The PSO testing library, `pso-testing`, adds only what those tools lack: a test identity provider that the service's **real** token verifier trusts, assertions for HTTP responses and RFC 9457 problems with structured differences, the real Dispatch runtime on an in-memory transport, and the pytest plugin that `pso test` relies on. It is a `dev` dependency and never reaches the image.

## What a new service contains

```toml title="pyproject.toml"
[dependency-groups]
dev = ["pso-testing==0.3.0", "pytest==9.2.0", "pytest-cov==7.1.0", "pytest-django==4.14.0"]
...
[tool.pytest.ini_options]
DJANGO_SETTINGS_MODULE = "config.test_settings"
python_files = ["test_*.py"]
pythonpath = ["."]
```

```python title="config/test_settings.py"
"""Tests run the real pipeline on SQLite (no PostgreSQL needed); everything else is the production configuration."""

import os

# the PSO environment of the tests (a test identity provider; the tests sign their own tokens): set before the settings are read
for k, v in {"PSO_SERVICE_NAME": "billing", "PSO_SERVICE_PREFIX": "/billing", "PSO_JWT_ISSUER": "https://idp.test", "PSO_JWT_AUDIENCE": "pso-api",
             "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_RATE_LIMIT_BURST": "1000"}.items():
    os.environ.setdefault(k, v)

from config.settings import *  # noqa: E402,F403

SECRET_KEY = "test-only"
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
PSO_CONFIGURE_LOGGING = False
```

The tests run the production settings with three changes: a fixed PSO environment, an in-memory SQLite database and Django's own logging. Middleware, DRF defaults, the exception handler and the system checks are the real ones, so a test sees the same `401`, `403` and problem bodies as a client. The JWKS address `https://idp.test/jwks` is never fetched: the test identity provider replaces the key source.

The generated `products/tests/test_api.py` runs the CRUD through the whole pipeline, and `products/tests/test_rules.py` checks the serializer and paging rules without a database.

## Run them

```bash
pso test --service billing
pso test --service billing --filter deactivat
pso test --service billing --coverage --threshold-lines 80
```

`pso test` runs `uv run pytest -q` in the service with a JUnit report and the category marker (`-m "not integration and not contract and not e2e"` for unit tests), then prints one result:

```text evidence="expected"
PSO Testing 0.3.0

Project:  billing
Runtime:  Django (pytest-django)
Category: Unit
Runner:   pytest

PASS  products.tests.test_access           5/5
PASS  products.tests.test_api              2/2
PASS  products.tests.test_events           2/2
PASS  products.tests.test_handlers         2/2
PASS  products.tests.test_order_summary    2/2
PASS  products.tests.test_rules           10/10

Results:
  Total:        23
  Passed:       23
...
Status:   PASSED
```

A failure prints the test, the location, the structured difference and the native command that reproduces it. `uv run pytest` in the service directory works too; the plugin is loaded either way. `--coverage` uses pytest-cov with the `[tool.coverage.run]` section of `pyproject.toml`, which leaves out tests, migrations, `config/` and `manage.py`. The exit codes, reports and history are the same for every runtime ([running tests](/testing/running)).

Categories are pytest markers registered by the plugin: a test without one is a unit test, `@pytest.mark.integration`, `@pytest.mark.contract` and `@pytest.mark.e2e` select the others (`pso test --type integration`).

## Call the API with a token

`TestIssuer` signs ES256 tokens with a key that exists only in the test process. `IDP.trust(service())` gives the service's real `JwtVerifier` that key as its only key source, so issuer, audience, algorithm and expiry are still checked:

```python title="products/tests/test_access.py"
"""Public, authenticated and scope + role access, through the real verifier."""

from decimal import Decimal

import pytest

from products.models import Product
from pso_django.apps import service
from pso_testing import TestIssuer, assert_problem, assert_response

IDP = TestIssuer()  # issuer and audience from PSO_JWT_ISSUER / PSO_JWT_AUDIENCE


@pytest.fixture(autouse=True)
def trusted() -> None:
    IDP.trust(service())


@pytest.mark.django_db
def test_the_price_list_needs_no_token(client) -> None:
    Product.objects.create(sku="KB-100", name="Keyboard", price=Decimal("49.90"))
    r = client.get("/billing/prices")
    assert_response(r, status=200, json_body=[{"sku": "KB-100", "price": "49.90"}])


def test_me_needs_a_valid_token(client) -> None:
    assert_problem(client.get("/billing/me"), status=401, code="PSO_AUTH_UNAUTHORIZED")
    r = client.get("/billing/me", **IDP.django_headers("ana", scopes=["products:read"]))
    me = {"subject": "ana", "scopes": ["products:read"]}
    assert_response(r, status=200, json_body=me)


@pytest.mark.django_db
def test_deactivating_needs_the_scope_and_the_role(client) -> None:
    p = Product.objects.create(sku="KB-100", name="Keyboard", price=Decimal("49.90"))
    url = f"/billing/products/{p.id}/deactivate"
    writer = IDP.django_headers("ana", scopes=["products:write"])
    admin = IDP.django_headers("bo", scopes=["products:write"], roles=["admin"])
    assert_problem(client.post(url, **writer), status=403, code="PSO_AUTH_FORBIDDEN")
    assert_response(client.post(url, **admin), status=204)


def test_a_bad_token_is_refused_even_on_a_public_view(client) -> None:
    r = client.get("/billing/prices", HTTP_AUTHORIZATION="Bearer not-a-token")
    assert_problem(r, status=401, code="PSO_AUTH_UNAUTHORIZED")


def test_an_unknown_url_is_401_without_a_token_and_404_with_one(client) -> None:
    assert_problem(client.get("/billing/nothing-here"), status=401)
    r = client.get("/billing/nothing-here", **IDP.django_headers("ana"))
    assert_problem(r, status=404, code="PSO_HTTP_NOT_FOUND")
```

The views are the ones on the [security](/backends/django/security#decide-access-per-view) page. `IDP.django_headers(...)` returns the `HTTP_AUTHORIZATION` keyword of Django's test client; `IDP.headers(...)` is the plain header for other HTTP clients. `token()` accepts `scopes`, `roles`, `expires_in` and any extra claim. The plugin also provides a `pso_issuer` fixture that builds a fresh `TestIssuer`.

`assert_problem(response, status=..., code=...)` checks the status, the `application/problem+json` content type and the problem members. `assert_response` checks status, content type and the JSON body (`json_body` for equality, `matches` for a subset). On a mismatch both list each differing path (`$.items[0].price`) with its expected and actual value.

`TestIssuer` refuses to run when `PSO_ENV=production` or `DJANGO_ENV=production`, so it cannot be used to mint tokens for a real deployment.

## Test events

`outbox.publish()` needs Dispatch to be enabled, so the test environment enables it with the in-memory provider. Add two lines to `config/test_settings.py`, after the loop and before the settings import:

```python title="config/test_settings.py"
...
    os.environ.setdefault(k, v)
os.environ.setdefault("PSO_DISPATCH_ENABLED", "true")  # outbox.publish() needs Dispatch
os.environ.setdefault("PSO_DISPATCH_PROVIDER", "memory")  # in process, refused in production

from config.settings import *  # noqa: E402,F403
...
```

Then assert the outbox row that the code wrote, inside the test's transaction:

```python title="products/tests/test_events.py"
"""products.created leaves through the transactional outbox, with the product."""

import json
from decimal import Decimal

import pytest
from django.db import transaction

from products import services
from pso_django.models import OutboxEvent
from pso_testing import assert_equals


@pytest.mark.django_db
def test_creating_a_product_stores_its_event_in_the_outbox() -> None:
    data = {"sku": "KB-100", "name": "Keyboard", "price": Decimal("49.90")}
    product = services.create(data)

    row = OutboxEvent.objects.get()
    envelope = json.loads(row.envelope)
    assert_equals(row.channel, "products.events")
    assert_equals(envelope["type"], "products.created")
    expected = {"productId": str(product.id), "sku": "KB-100", "price": "49.90"}
    assert_equals(envelope["payload"], expected)


@pytest.mark.django_db
def test_a_rolled_back_creation_leaves_no_event() -> None:
    with pytest.raises(RuntimeError), transaction.atomic():
        services.create({"sku": "KB-200", "name": "Mouse", "price": Decimal("19.90")})
        raise RuntimeError("the surrounding operation failed")

    assert_equals(OutboxEvent.objects.count(), 0)
```

The relay itself is not run here: it uses its own thread and database connection, which an in-memory SQLite database does not share.

### Test a consumer

Test the handler's rule as a plain function with the database, and its delivery with `TestDispatch`: the real Dispatch runtime (contract, schema, envelope, retries) on the in-memory transport. The handler is the one on the [dispatch](/backends/django/dispatch#use-the-orm-from-a-handler) page.

```python title="products/tests/test_handlers.py"
"""The prices.changed consumer: its rule on the database, and its delivery."""

import asyncio
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

import pytest
from django.conf import settings

from products import handlers
from products.models import Product
from pso.events import EventRegistry
from pso_testing import assert_equals
from pso_testing.dispatch import TestDispatch


@pytest.mark.django_db
def test_a_price_change_updates_the_product() -> None:
    Product.objects.create(sku="KB-100", name="Keyboard", price=Decimal("49.90"))

    changed = handlers.apply_price({"sku": "KB-100", "price": "44.90"})

    assert_equals(changed, 1)
    assert_equals(Product.objects.get(sku="KB-100").price, Decimal("44.90"))


def pricing_events() -> EventRegistry:
    """prices.changed as its publisher sees it: this service's declaration, publishable."""
    ours = EventRegistry.from_directory(Path(settings.BASE_DIR) / "dispatch")
    decl = ours.get("prices.changed")
    assert decl is not None
    registry = EventRegistry()
    registry.add(replace(decl, publish=True))
    return registry


def test_the_declared_event_reaches_the_handler(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[dict] = []
    monkeypatch.setattr(handlers, "apply_price", lambda payload: seen.append(payload))
    bus = TestDispatch("pricing", pricing_events())  # "pricing" is the declared publisher

    async def scenario() -> None:
        bus.dispatch.register("prices.changed", handlers.on_prices_changed)
        await bus.dispatch.start()
        await bus.dispatch.publish("prices.changed", {"sku": "KB-100", "price": "44.90"})
        for _ in range(100):
            if seen:
                break
            await asyncio.sleep(0.01)
        await bus.dispatch.stop()

    asyncio.run(scenario())
    assert_equals(seen, [{"sku": "KB-100", "price": "44.90"}])
    bus.assert_published("prices.changed", {"sku": "KB-100"})
```

The service declares `prices.changed` as consume-only, so the test builds the publisher's view of the same declaration. The rule is replaced in the delivery test because the in-memory SQLite database is not visible from the thread `sync_to_async` uses. `assert_published(type, payload, times=1)` and `assert_nothing_published()` check what was sent; `dead_lettered` lists what ended in a dead-letter channel.

## Test a call to another service

A real HTTP server on a free local port stands in for the upstream, and the generated client is pointed at it. Nothing in the service code changes:

```python title="products/tests/test_order_summary.py"
"""The order summary through the generated client, against a stand-in orders service."""

import json
import threading
from collections.abc import Iterator
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

from clients import orders as orders_client
from pso.http import SyncServiceClient
from pso.settings import Upstream
from pso_django.apps import service
from pso_testing import TestIssuer, assert_problem, assert_response

IDP = TestIssuer()
ORDER_ID = "6f1c1a52-8a3e-4c8e-9a51-0d6f0f9a3b10"


class FakeOrders(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 - the http.server naming
        found = self.path == f"/orders/{ORDER_ID}"
        body = {"id": ORDER_ID, "total": 120.5, "status": "PAID"} if found else {}
        data = json.dumps(body).encode()
        self.send_response(200 if found else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args: object) -> None:
        pass


@pytest.fixture(autouse=True)
def orders(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    IDP.trust(service())
    server = HTTPServer(("127.0.0.1", 0), FakeOrders)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    # what PSO_UPSTREAM_ORDERS=127.0.0.1:<port> and PSO_UPSTREAM_ORDERS_TLS=false declare
    upstream = Upstream("orders", "127.0.0.1", server.server_address[1], tls=False)
    settings = replace(service().settings, upstreams={"orders": upstream})
    monkeypatch.setattr(orders_client, "_default_client",
                        lambda: SyncServiceClient(settings))
    yield
    server.shutdown()


def test_the_summary_comes_from_the_orders_service(client) -> None:
    headers = IDP.django_headers("ana", scopes=["orders:read"])
    r = client.get(f"/billing/orders/{ORDER_ID}/summary", **headers)
    body = {"id": ORDER_ID, "total": "120.50", "status": "PAID"}
    assert_response(r, status=200, json_body=body)


def test_an_order_the_upstream_does_not_know_is_a_404_problem(client) -> None:
    missing = "00000000-0000-0000-0000-000000000000"
    headers = IDP.django_headers("ana", scopes=["orders:read"])
    r = client.get(f"/billing/orders/{missing}/summary", **headers)
    assert_problem(r, status=404, code="PSO_UPSTREAM_NOT_FOUND")
```

The upstream is replaced in the settings the client reads, not in the environment, because the PSO settings are read once when Django starts.

## Generate a test skeleton

```bash
pso make:test page_of --service billing
```

The generator finds the function or class in the service's applications and writes `<app>/tests/test_<name>.py` with each scenario marked pending (`pso_testing.pending(...)`). `pso test` reports pending scenarios as incomplete, never as passed, until you write them ([test generators](/testing/generators)).

## Limits

- The tests use SQLite, not PostgreSQL. Behaviour only PostgreSQL has (its error messages, its locking, `select_for_update(skip_locked=True)` in the relay) is not exercised; a test that needs it needs a settings module of its own with a PostgreSQL database.
- `pso test --watch` is not available for Python projects.
- `TestDispatch` is not a broker: Redis, RabbitMQ and Kafka behaviour belongs to integration tests ([libraries](/testing/libraries)).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| every authenticated request in a test is `401` | `IDP.trust(service())` was not called for this test, or the `TestIssuer` was created with another issuer or audience |
| `PSO_DISPATCH_DISABLED` in a test that creates data | the code publishes to the outbox: enable the memory provider in `config/test_settings.py` |
| a setting changed in a test file has no effect | the PSO environment is read once at start-up; set it in `config/test_settings.py`, or replace `service().settings` as above |
| `Database access not allowed` | the test touches the ORM without `@pytest.mark.django_db` |
| `no such table` inside `sync_to_async` | the in-memory database belongs to the test's thread; test the function directly instead |
