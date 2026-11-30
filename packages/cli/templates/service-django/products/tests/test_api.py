"""The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL."""

import os

import pytest

ISSUER, AUDIENCE = "https://idp.test", "pso-api"
os.environ.update({"PSO_SERVICE_NAME": "{{name}}", "PSO_SERVICE_PREFIX": "{{prefix}}", "PSO_JWT_ISSUER": ISSUER, "PSO_JWT_AUDIENCE": AUDIENCE,
                   "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_RATE_LIMIT_BURST": "1000"})
BASE = "{{prefix}}/products"

from pso_testing import TestIssuer  # noqa: E402

# PSO Testing: a test identity provider; the service's REAL verifier trusts its key (issuer, audience, algorithms and expiry still checked)
IDP = TestIssuer(issuer=ISSUER, audience=AUDIENCE)


def auth(*scopes: str) -> dict[str, str]:
    return IDP.django_headers("tester", scopes=scopes)


@pytest.fixture(autouse=True)
def keys() -> None:
    from pso_django.apps import service  # noqa: PLC0415 - after Django is configured by pytest-django

    IDP.trust(service())


@pytest.mark.django_db
def test_crud_lifecycle(client) -> None:  # type: ignore[no-untyped-def]
    r = client.post(BASE, {"sku": "KB-100", "name": " Keyboard ", "price": "49.90"}, content_type="application/json", **auth("products:write"))
    assert r.status_code == 201, r.content
    p = r.json()
    assert p["name"] == "Keyboard" and p["price"] == "49.90" and p["active"] is True and p["createdAt"].endswith("Z") and "version" not in p
    assert r["Location"].endswith(f"/products/{p['id']}")
    dup = client.post(BASE, {"sku": "KB-100", "name": "Other", "price": "1.00"}, content_type="application/json", **auth("products:write"))
    assert dup.status_code == 409 and dup.json()["code"] == "PSO_HTTP_CONFLICT"
    page = client.get(f"{BASE}?name=keyb&size=10", **auth("products:read")).json()
    assert page["totalItems"] == 1 and page["items"][0]["sku"] == "KB-100"
    put = client.put(f"{BASE}/{p['id']}", {"sku": "KB-100", "name": "Keyboard 2", "price": "59.00", "active": False}, content_type="application/json", **auth("products:write"))
    assert put.json()["price"] == "59.00" and put.json()["active"] is False
    assert client.delete(f"{BASE}/{p['id']}", **auth("products:write")).status_code == 204
    assert client.get(f"{BASE}/{p['id']}", **auth("products:read")).status_code == 404


@pytest.mark.django_db
def test_security_and_validation_speak_the_problem_standard(client) -> None:  # type: ignore[no-untyped-def]
    r = client.get(BASE)
    assert r.status_code == 401 and r["Content-Type"] == "application/problem+json"
    assert client.post(BASE, {}, content_type="application/json", **auth("products:read")).status_code == 403
    r = client.post(BASE, {"sku": "x", "name": "", "price": "-1"}, content_type="application/json", **auth("products:write"))
    b = r.json()
    assert r.status_code == 400 and b["code"] == "PSO_VALIDATION_FAILED" and {e["field"] for e in b["errors"]} == {"sku", "name", "price"}
    r = client.get(f"{BASE}?sort=version", **auth("products:read"))
    assert r.status_code == 400 and r.json()["detail"].startswith("sort must be one of")
