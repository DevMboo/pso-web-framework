from __future__ import annotations

from conftest import JWT
from django.core.management import call_command
from django.test import Client

VALID = next(c["token"] for c in JWT["cases"] if c["name"] == "valid token")
H = {"HTTP_AUTHORIZATION": f"Bearer {VALID}"}


def test_security_problems_and_pipeline() -> None:
    c = Client(raise_request_exception=False)
    assert c.get("/health/live").json() == {"status": "UP"}
    r = c.get("/reports/reports")
    assert r.status_code == 401 and r["Content-Type"] == "application/problem+json" and r.json()["code"] == "PSO_AUTH_UNAUTHORIZED" and r["WWW-Authenticate"] == "Bearer"
    r = c.get("/reports/reports", HTTP_AUTHORIZATION="Bearer nope.nope.nope")
    assert r.status_code == 401 and "invalid_token" in r["WWW-Authenticate"]
    r = c.get("/reports/reports", HTTP_X_CORRELATION_ID="corr-1234-abcd", **H)
    assert r.status_code == 200 and r["X-Correlation-ID"] == "corr-1234-abcd" and r.json()[0]["by"] == "user-1" and r["X-Content-Type-Options"] == "nosniff"
    # authorization before the body: malformed JSON from a caller without reports:write is a 403
    r = c.post("/reports/reports", data="{bad", content_type="application/json", **H)
    assert r.status_code == 403 and r.json()["code"] == "PSO_AUTH_FORBIDDEN"
    r = c.post("/reports/echo", data="{bad", content_type="application/json", **H)
    assert r.status_code == 400 and r.json()["code"] == "PSO_HTTP_INVALID_JSON"
    r = c.post("/reports/echo", data={"title": "", "amount": "x"}, content_type="application/json", **H)
    b = r.json()
    assert r.status_code == 400 and b["code"] == "PSO_VALIDATION_FAILED" and {e["field"] for e in b["errors"]} == {"title", "amount"}
    r = c.post("/reports/echo", data={"title": "Q4", "amount": "12.50"}, content_type="application/json", **H)
    assert r.status_code == 201 and r.json() == {"title": "Q4", "amount": "12.50"}
    r = c.get("/reports/reports/r9", **H)
    b = r.json()
    assert r.status_code == 404 and list(b) == ["type", "title", "status", "detail", "instance", "code", "correlationId", "error"] and b["instance"] == "/reports/reports/r9"
    assert c.get("/reports/status").json() == {"ok": True}
    r = c.get("/reports/crash")
    assert r.status_code == 500 and "hunter2" not in r.content.decode() and r.json()["code"] == "PSO_INTERNAL_ERROR"
    assert c.get("/nowhere").status_code == 401  # deny by default for an anonymous caller, like the Spring filter chain
    r = c.get("/nowhere", **H)
    assert r.status_code == 404 and r.json()["code"] == "PSO_HTTP_NOT_FOUND"
    r = c.post("/reports/echo", data="x" * 5000, content_type="application/json", **H)
    assert r.status_code == 413
    assert "pso_http_requests_total" in c.get("/metrics").content.decode()


def test_system_checks_pass() -> None:
    call_command("check", "--fail-level", "ERROR")


def test_revoked_token_is_the_ordinary_401(tmp_path) -> None:
    """The revocation list is checked by the SDK verifier the middleware and DRF use: a revoked token is the ordinary 401."""
    from pso.security import JwksCache, JwtVerifier
    from pso.token_checks import RevocationWatcher, TokenChecks
    from pso_django import apps as pso_apps

    rev = tmp_path / "revoked.json"
    rev.write_text('{"subjects": [{"sub": "user-1", "issuedBefore": 1766188800}]}', encoding="utf-8")  # VALID has no iat: revoked
    svc = pso_apps.service()
    previous = svc.verifier
    svc.verifier = JwtVerifier(svc.settings.jwt, JwksCache(svc.settings.jwt, fetch=lambda: JWT["jwks"]), checks=TokenChecks(RevocationWatcher(str(rev))))
    try:
        c = Client(raise_request_exception=False)
        r = c.get("/reports/reports", **H)
        assert r.status_code == 401 and r.json()["code"] == "PSO_AUTH_UNAUTHORIZED" and r["WWW-Authenticate"] == 'Bearer error="invalid_token"'
        bad = c.get("/reports/reports", HTTP_AUTHORIZATION="Bearer nope.nope.nope")
        assert {k: v for k, v in r.json().items() if k != "correlationId"} == {k: v for k, v in bad.json().items() if k != "correlationId"}
    finally:
        svc.verifier = previous
    assert Client().get("/reports/reports", **H).status_code == 200


def test_cors_only_the_listed_origins() -> None:
    # PSO_CORS_ALLOWED_ORIGINS=https://app.example (conftest): Django itself applies no CORS
    c = Client(raise_request_exception=False)
    pre = {"HTTP_ACCESS_CONTROL_REQUEST_METHOD": "GET", "HTTP_ACCESS_CONTROL_REQUEST_HEADERS": "authorization"}
    # the preflight carries no token: answered before authentication
    r = c.options("/reports/reports", HTTP_ORIGIN="https://app.example", **pre)
    assert r.status_code == 204 and r["Access-Control-Allow-Origin"] == "https://app.example"
    assert r["Access-Control-Allow-Methods"] == "GET, POST, PUT, PATCH, DELETE" and "Access-Control-Allow-Credentials" not in r
    assert r["X-Content-Type-Options"] == "nosniff"
    r = c.options("/reports/reports", HTTP_ORIGIN="https://evil.example", **pre)
    assert r.status_code == 204 and "Access-Control-Allow-Origin" not in r
    r = c.get("/reports/status", HTTP_ORIGIN="https://app.example")
    assert r.status_code == 200 and r["Access-Control-Allow-Origin"] == "https://app.example" and r["Vary"] == "Origin"
    assert "Access-Control-Allow-Origin" not in c.get("/reports/status", HTTP_ORIGIN="https://evil.example")
    # a problem for a listed origin carries it too, so the page can read it
    r = c.get("/reports/reports", HTTP_ORIGIN="https://app.example")
    assert r.status_code == 401 and r["Access-Control-Allow-Origin"] == "https://app.example"
