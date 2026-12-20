from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi import APIRouter, Depends, FastAPI
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

from pso.errors import ConfigurationError
from pso.security import JwksCache, JwtVerifier, Principal
from pso.service import build_service
from pso_fastapi import ProblemException, Pso, principal, public, require

FIX = Path(__file__).resolve().parents[4] / "support" / "fixtures" / "contracts"
JWT = json.loads((FIX / "jwt" / "cases.json").read_text(encoding="utf-8"))
VALID = next(c["token"] for c in JWT["cases"] if c["name"] == "valid token")  # scope customers:read, roles [admin]
EXPIRED = next(c["token"] for c in JWT["cases"] if c["name"] == "expired")


class ProductIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    price: str = Field(pattern=r"^\d+\.\d{2}$")


def make_app(tmp: Path, **env: str) -> tuple[FastAPI, Pso]:
    base = {"PSO_SERVICE_NAME": "catalog", "PSO_SERVICE_PREFIX": "/catalog", "PSO_JWT_ISSUER": JWT["issuer"], "PSO_JWT_AUDIENCE": JWT["audience"],
            "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_RATE_LIMIT_BURST": "1000", **env}
    svc = build_service(project_dir=tmp, env=base, configure_logs=False)
    svc.verifier = JwtVerifier(svc.settings.jwt, JwksCache(svc.settings.jwt, fetch=lambda: JWT["jwks"]))
    pso = Pso(svc, database=False)
    app = FastAPI(lifespan=pso.lifespan)
    pso.install(app)
    r = APIRouter(prefix="/products")

    @r.get("", dependencies=[Depends(require("customers:read"))])
    async def list_products() -> list[dict[str, str]]:
        return [{"name": "a"}]

    @r.post("", status_code=201)
    async def create(body: ProductIn, who: Principal = Depends(require("products:write"))) -> dict[str, str]:
        return body.model_dump()

    @r.get("/{pid}", dependencies=[Depends(principal)])
    async def get_one(pid: str) -> dict[str, str]:
        raise ProblemException("not_found", f"product {pid} does not exist")

    @r.get("/status/public", dependencies=[Depends(public)])
    async def status() -> dict[str, str]:
        return {"ok": "yes"}

    @r.get("/boom/crash", dependencies=[Depends(public)])
    async def boom() -> dict[str, str]:
        raise RuntimeError("secret detail password=hunter2")
    app.include_router(r, prefix=pso.prefix)
    return app, pso


def test_pipeline_problems_and_security(tmp_path: Path) -> None:
    app, _ = make_app(tmp_path)
    with TestClient(app) as c:
        assert c.get("/health/live").json() == {"status": "UP"}
        assert c.get("/health/ready").status_code == 200
        r = c.get("/catalog/products")
        assert r.status_code == 401 and r.headers["content-type"] == "application/problem+json"
        assert r.json()["code"] == "PSO_AUTH_UNAUTHORIZED" and r.headers["www-authenticate"] == "Bearer"
        r = c.get("/catalog/products", headers={"authorization": f"Bearer {EXPIRED}"})
        assert r.status_code == 401 and "invalid_token" in r.headers["www-authenticate"]
        r = c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}", "X-Correlation-ID": "abcd-1234-xyz"})
        assert r.status_code == 200 and r.headers["x-correlation-id"] == "abcd-1234-xyz" and r.headers["x-content-type-options"] == "nosniff"
        r = c.post("/catalog/products", json={"name": "", "price": "1"}, headers={"authorization": f"Bearer {VALID}"})
        assert r.status_code == 403  # authorization is decided before the body is validated: no scope products:write
        r = c.get("/catalog/products/p1", headers={"authorization": f"Bearer {VALID}"})
        b = r.json()
        assert r.status_code == 404 and list(b) == ["type", "title", "status", "detail", "instance", "code", "correlationId", "error"]
        assert b["instance"] == "/catalog/products/p1" and b["detail"] == "product p1 does not exist"
        assert c.get("/catalog/products/status/public").json() == {"ok": "yes"}
        r = c.get("/catalog/products/boom/crash")
        assert r.status_code == 500 and "hunter2" not in r.text and r.json()["code"] == "PSO_INTERNAL_ERROR" and r.headers["x-correlation-id"] == r.json()["correlationId"]
        # deny by default: an unknown path is 401 for an anonymous caller (like the Spring filter chain), 404 otherwise
        assert c.get("/nothing-here").status_code == 401
        r = c.get("/nothing-here", headers={"authorization": f"Bearer {VALID}"})
        assert r.status_code == 404 and r.json()["code"] == "PSO_HTTP_NOT_FOUND"
        assert "pso_http_requests_total" in c.get("/metrics").text


def test_access_is_decided_before_the_body_is_read(tmp_path: Path) -> None:
    app, pso = make_app(tmp_path)
    with TestClient(app) as c:
        # malformed JSON from a caller without the scope: 403 (as the Spring filter chain answers), never a 400 that reveals the contract
        r = c.post("/catalog/products", content=b"{bad json", headers={"authorization": f"Bearer {VALID}", "content-type": "application/json"})
        assert r.status_code == 403
        r = c.post("/catalog/products", content=b"{bad json", headers={"content-type": "application/json"})
        assert r.status_code == 401


def test_validation_problem_for_an_authorized_caller(tmp_path: Path) -> None:
    app, pso = make_app(tmp_path)

    @app.post("/catalog/echo", dependencies=[Depends(require("customers:read"))])
    async def echo(body: ProductIn) -> dict[str, str]:
        return body.model_dump()
    with TestClient(app) as c:
        h = {"authorization": f"Bearer {VALID}"}
        r = c.post("/catalog/echo", json={"name": "", "price": "1", "extra": 1}, headers=h)
        b = r.json()
        assert r.status_code == 400 and b["code"] == "PSO_VALIDATION_FAILED" and {e["field"] for e in b["errors"]} == {"name", "price"}
        assert all("1" not in e["message"] or "least" in e["message"] for e in b["errors"])
        r = c.post("/catalog/echo", content=b"{bad", headers={**h, "content-type": "application/json"})
        assert r.status_code == 400 and r.json()["code"] == "PSO_HTTP_INVALID_JSON"
        assert c.post("/catalog/echo", json={"name": "Desk", "price": "12.50"}, headers=h).json() == {"name": "Desk", "price": "12.50"}


def test_unsecured_route_refuses_to_start(tmp_path: Path) -> None:
    app, _ = make_app(tmp_path)

    @app.get("/catalog/open")
    async def open_route() -> dict[str, str]:
        return {}
    with pytest.raises(ConfigurationError) as ex:
        with TestClient(app):
            pass
    assert "PSO_ROUTE_UNSECURED" == ex.value.code and "GET /catalog/open" in str(ex.value)


def test_body_and_rate_limits(tmp_path: Path) -> None:
    app, _ = make_app(tmp_path, PSO_RATE_LIMIT_BURST="2", PSO_RATE_LIMIT_LIMIT="60", PSO_HTTP_MAX_BODY_BYTES="64")
    with TestClient(app) as c:
        assert c.get("/catalog/products/status/public").status_code == 200
        assert c.get("/catalog/products/status/public").status_code == 200
        r = c.get("/catalog/products/status/public")
        assert r.status_code == 429 and r.json()["code"] == "PSO_RATE_LIMITED" and int(r.headers["retry-after"]) >= 1
    app, _ = make_app(tmp_path, PSO_HTTP_MAX_BODY_BYTES="64")
    with TestClient(app) as c:
        r = c.post("/catalog/products", content=b"x" * 200, headers={"content-type": "application/json"})
        assert r.status_code == 413 and r.json()["code"] == "PSO_HTTP_PAYLOAD_TOO_LARGE"


def test_unsecured_route_inside_an_included_router_refuses_to_start(tmp_path: Path) -> None:
    app, pso = make_app(tmp_path)
    extra = APIRouter(prefix="/reports")

    @extra.get("/daily")
    async def daily() -> dict[str, str]:
        return {}
    app.include_router(extra, prefix=pso.prefix)
    with pytest.raises(ConfigurationError) as ex:
        with TestClient(app):
            pass
    assert "GET /catalog/reports/daily" in str(ex.value)


def test_revoked_token_is_the_ordinary_401(tmp_path: Path) -> None:
    """PSO_JWT_REVOCATION_FILE goes through the SDK verifier: a revoked token gets exactly the answer of an expired one."""
    rev = tmp_path / "revoked.json"
    rev.write_text('{"subjects": [{"sub": "user-1", "issuedBefore": 1766188800}]}', encoding="utf-8")  # VALID has no iat: revoked
    app, _ = make_app(tmp_path, PSO_JWT_REVOCATION_FILE=str(rev))
    with TestClient(app) as c:
        revoked = c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}"})
        expired = c.get("/catalog/products", headers={"authorization": f"Bearer {EXPIRED}"})
        assert revoked.status_code == expired.status_code == 401
        assert revoked.headers["www-authenticate"] == expired.headers["www-authenticate"] == 'Bearer error="invalid_token"'
        assert revoked.json()["code"] == expired.json()["code"] == "PSO_AUTH_UNAUTHORIZED"
        assert {k: v for k, v in revoked.json().items() if k != "correlationId"} == {k: v for k, v in expired.json().items() if k != "correlationId"}
    rev.write_text("{}", encoding="utf-8")
    app, _ = make_app(tmp_path, PSO_JWT_REVOCATION_FILE=str(rev))
    with TestClient(app) as c:
        assert c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}"}).status_code == 200


def test_introspection_inactive_token_is_the_ordinary_401(tmp_path: Path) -> None:
    """PSO_JWT_INTROSPECTION_* through the SDK verifier (run in the thread pool): inactive = 401, active = 200, cached afterwards."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    answer = {"active": False}
    calls: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            calls.append(self.path)
            data = json.dumps(answer).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()
    try:
        env = {"PSO_JWT_INTROSPECTION_URI": f"http://127.0.0.1:{server.server_address[1]}/introspect", "PSO_JWT_INTROSPECTION_CLIENT_ID": "catalog",
               "PSO_JWT_INTROSPECTION_CLIENT_SECRET": "test-secret"}
        app, _ = make_app(tmp_path, **env)
        with TestClient(app) as c:
            r = c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}"})
            assert r.status_code == 401 and r.json()["code"] == "PSO_AUTH_UNAUTHORIZED" and r.headers["www-authenticate"] == 'Bearer error="invalid_token"'
        answer["active"] = True
        app, _ = make_app(tmp_path, **env)
        with TestClient(app) as c:
            assert c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}"}).status_code == 200
            assert c.get("/catalog/products", headers={"authorization": f"Bearer {VALID}"}).status_code == 200
        assert len(calls) == 2  # one per application (each has its own cache); the repeated request was served from the cache
    finally:
        server.shutdown()
        server.server_close()


def test_cors_only_the_listed_origins(tmp_path: Path) -> None:
    pre = {"Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization"}
    # no list: no origin is allowed (FastAPI applies no CORS of its own either)
    app, _ = make_app(tmp_path)
    with TestClient(app) as c:
        r = c.options("/catalog/products", headers={"Origin": "https://app.example", **pre})
        assert r.status_code == 204 and "access-control-allow-origin" not in r.headers
        assert "access-control-allow-origin" not in c.get("/catalog/products/status/public", headers={"Origin": "https://app.example"}).headers
    app, _ = make_app(tmp_path, PSO_CORS_ALLOWED_ORIGINS="https://app.example,https://admin.example")
    with TestClient(app) as c:
        # the preflight carries no token: answered before the access decision
        r = c.options("/catalog/products", headers={"Origin": "https://app.example", **pre})
        assert r.status_code == 204 and r.headers["access-control-allow-origin"] == "https://app.example"
        assert r.headers["access-control-allow-methods"] == "GET, POST, PUT, PATCH, DELETE" and "access-control-allow-credentials" not in r.headers
        assert r.headers["x-content-type-options"] == "nosniff"
        r = c.options("/catalog/products", headers={"Origin": "https://evil.example", **pre})
        assert r.status_code == 204 and "access-control-allow-origin" not in r.headers
        r = c.get("/catalog/products/status/public", headers={"Origin": "https://app.example"})
        assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "https://app.example" and r.headers["vary"] == "Origin"
        assert "access-control-allow-origin" not in c.get("/catalog/products/status/public", headers={"Origin": "https://evil.example"}).headers
        # a problem for a listed origin carries it too, so the page can read it
        r = c.get("/catalog/products", headers={"Origin": "https://app.example"})
        assert r.status_code == 401 and r.headers["access-control-allow-origin"] == "https://app.example"
