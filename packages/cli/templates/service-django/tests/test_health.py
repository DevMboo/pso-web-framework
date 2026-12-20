"""The service starts with its PSO configuration and answers through the PSO pipeline (kept by every template)."""

import pytest


@pytest.mark.django_db
def test_the_service_is_alive(client) -> None:  # type: ignore[no-untyped-def]
    assert client.get("/health/live").status_code == 200


@pytest.mark.django_db
def test_an_anonymous_request_is_refused_with_a_problem(client) -> None:  # type: ignore[no-untyped-def]
    # every route requires a token unless it allows anonymous access: the refusal speaks the problem standard
    r = client.get("{{prefix}}/no-such-resource")
    assert r.status_code == 401 and r["Content-Type"].startswith("application/problem+json")
