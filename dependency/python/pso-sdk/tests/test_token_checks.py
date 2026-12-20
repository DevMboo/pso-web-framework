"""Revocation list + RFC 7662 introspection (pso.token_checks), with the shared revocation contract and a real local HTTP endpoint."""

from __future__ import annotations

import base64
import json
import logging
import os
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import parse_qs

import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from jwt.algorithms import ECAlgorithm

from pso.errors import ConfigurationError
from pso.security import AuthenticationFailed, JwksCache, JwtVerifier
from pso.settings import IntrospectionSettings, load_settings
from pso.token_checks import (
    Introspector,
    RevocationListError,
    RevocationWatcher,
    TokenChecks,
    TokenRejected,
    basic_credentials,
    parse_revocation,
)

FIX = Path(__file__).resolve().parents[4] / "support" / "fixtures" / "contracts"
REVOCATION = json.loads((FIX / "revocation" / "cases.json").read_text(encoding="utf-8"))

ISSUER, AUDIENCE = "https://idp.test", "pso-api"
KEY = ec.generate_private_key(ec.SECP256R1())
KID = "token-checks-test"
JWKS = {"keys": [{**ECAlgorithm.to_jwk(KEY.public_key(), as_dict=True), "kid": KID, "use": "sig", "alg": "ES256"}]}
BASE_ENV = {"PSO_SERVICE_NAME": "catalog", "PSO_JWT_ISSUER": ISSUER, "PSO_JWT_AUDIENCE": AUDIENCE, "PSO_JWT_JWKS_URI": "https://idp.test/jwks",
            "PSO_JWT_ALGORITHMS": "ES256"}
SECRET = "s3cr3t value&=+"


def token(sub: str = "user-1", *, expires_in: int = 300, **claims: Any) -> str:
    payload = {"iss": ISSUER, "aud": AUDIENCE, "sub": sub, "exp": int(time.time()) + expires_in, **claims}
    return pyjwt.encode(payload, KEY, algorithm="ES256", headers={"kid": KID})


def verifier(env: dict[str, str] | None = None, *, checks: TokenChecks | None = None) -> JwtVerifier:
    s = load_settings({**BASE_ENV, **(env or {})})
    return JwtVerifier(s.jwt, JwksCache(s.jwt, fetch=lambda: JWKS), checks=checks)


def accepted(v: JwtVerifier, t: str) -> bool:
    try:
        v.verify(t)
        return True
    except AuthenticationFailed as ex:
        assert ex.reason == "invalid"  # never more detail than for any other bad token
        return False


# ------------------------------------------------------------------------------------------------------------ revocation contract

@pytest.mark.parametrize("case", REVOCATION["cases"], ids=lambda c: c["name"])
def test_revocation_fixture_verdicts(case: dict, tmp_path: Path) -> None:
    assert parse_revocation(json.dumps(REVOCATION["list"])).revoked(case["claims"]) is case["revoked"]
    # and end to end through the verifier: a signed token with these claims, the list as PSO_JWT_REVOCATION_FILE
    f = tmp_path / "revoked.json"
    f.write_text(json.dumps(REVOCATION["list"]), encoding="utf-8")
    claims = dict(case["claims"])
    v = verifier({"PSO_JWT_REVOCATION_FILE": str(f)})
    assert accepted(v, token(claims.pop("sub"), **claims)) is (not case["revoked"])


@pytest.mark.parametrize("case", REVOCATION["invalid"], ids=lambda c: c["name"])
def test_revocation_fixture_invalid_contents_are_refused(case: dict, tmp_path: Path) -> None:
    with pytest.raises(RevocationListError):
        parse_revocation(case["content"])
    f = tmp_path / "revoked.json"
    f.write_text(case["content"], encoding="utf-8")
    with pytest.raises(ConfigurationError) as ex:
        load_settings({**BASE_ENV, "PSO_JWT_REVOCATION_FILE": str(f)})
    assert any("PSO_JWT_REVOCATION_FILE" in p and "not a valid revocation list" in p for p in ex.value.problems)


def test_revocation_limits_and_types() -> None:
    for bad in ('{"jti":"revoked-1"}', '{"subjects":{}}', '{"jti":["' + "x" * 513 + '"]}', '{"subjects":[{"sub":"","issuedBefore":1}]}',
                '{"subjects":[{"sub":"u","issuedBefore":true}]}', '{"subjects":[{"sub":"u","issuedBefore":1.5}]}',
                '{"subjects":[{"sub":"u","issuedBefore":"2025-12-20T00:00:00"}]}', '{"subjects":[{"sub":"u","issuedBefore":"2025-12-20"}]}',
                '{"jti":[' + ",".join('"j%d"' % i for i in range(100_001)) + "]}", " " * (4 * 1024 * 1024 + 1)):
        with pytest.raises(RevocationListError):
            parse_revocation(bad)
    assert parse_revocation("{}").revoked({"sub": "u", "jti": "x"}) is False
    assert parse_revocation('{"subjects":[{"sub":"u","issuedBefore":"2025-12-20T01:00:00+01:00"}]}').subjects["u"] == 1766188800


def test_revocation_file_must_exist_at_start_up(tmp_path: Path) -> None:
    with pytest.raises(ConfigurationError) as ex:
        load_settings({**BASE_ENV, "PSO_JWT_REVOCATION_FILE": str(tmp_path / "missing.json")})
    assert any("cannot be read" in p for p in ex.value.problems)


def test_revocation_reload_keeps_the_last_good_list(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    f = tmp_path / "revoked.json"
    f.write_text('{"jti": []}', encoding="utf-8")
    now = [1000.0]
    watcher = RevocationWatcher(str(f), 5, clock=lambda: now[0])
    v = verifier(checks=TokenChecks(revocation=watcher))
    t = token(jti="session-42")
    assert accepted(v, t)
    f.write_text('{"jti": ["session-42", "other"]}', encoding="utf-8")
    now[0] += 4
    assert accepted(v, t)  # not yet checked again (the reload interval)
    now[0] += 1
    assert not accepted(v, t)  # reloaded: revoked
    with caplog.at_level(logging.WARNING, logger="pso.security"):
        f.write_text('{"jti": "not a list"}', encoding="utf-8")
        now[0] += 5
        assert not accepted(v, t)  # an invalid replacement is ignored: still revoked
        os.remove(f)
        now[0] += 5
        assert not accepted(v, t)  # a removed file too
    assert "last good list keeps applying" in caplog.text and t not in caplog.text
    f.write_text('{"jti": ["other"]}', encoding="utf-8")
    now[0] += 5
    assert accepted(v, t)  # a valid replacement applies again


def test_revocation_reload_through_settings(tmp_path: Path) -> None:
    f = tmp_path / "revoked.json"
    f.write_text('{"subjects": []}', encoding="utf-8")
    v = verifier({"PSO_JWT_REVOCATION_FILE": str(f), "PSO_JWT_REVOCATION_RELOAD_SECONDS": "1"})
    t = token("user-9", iat=int(time.time()) - 10)
    assert accepted(v, t)
    f.write_text(json.dumps({"subjects": [{"sub": "user-9", "issuedBefore": int(time.time())}]}), encoding="utf-8")
    time.sleep(1.1)
    assert not accepted(v, t)


# ------------------------------------------------------------------------------------------------------------ introspection endpoint

class Endpoint:
    """A real RFC 7662 endpoint on 127.0.0.1 whose answer the test sets."""

    def __init__(self) -> None:
        self.status = 200
        self.body: Any = {"active": True}
        self.delay = 0.0
        self.headers: dict[str, str] = {}
        self.requests: list[dict[str, Any]] = []
        ep = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                n = int(self.headers.get("Content-Length") or 0)
                ep.requests.append({"method": "POST", "path": self.path, "headers": dict(self.headers.items()), "body": self.rfile.read(n).decode()})
                if ep.delay:
                    time.sleep(ep.delay)
                data = ep.body if isinstance(ep.body, bytes) else json.dumps(ep.body).encode()
                try:
                    self.send_response(ep.status)
                    for k, val in ep.headers.items():
                        self.send_header(k, val)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass  # the client gave up (timeout test)

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.uri = f"http://127.0.0.1:{self.server.server_address[1]}/oauth2/introspect"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def endpoint() -> Iterator[Endpoint]:
    ep = Endpoint()
    yield ep
    ep.close()


def intro_env(ep: Endpoint, **extra: str) -> dict[str, str]:
    return {"PSO_JWT_INTROSPECTION_URI": ep.uri, "PSO_JWT_INTROSPECTION_CLIENT_ID": "pso client", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": SECRET, **extra}


def test_active_token_is_accepted_and_the_request_is_rfc7662(endpoint: Endpoint, caplog: pytest.LogCaptureFixture) -> None:
    v = verifier(intro_env(endpoint))
    t = token()
    with caplog.at_level(logging.DEBUG, logger="pso.security"):
        assert v.verify(t).subject == "user-1"
    (req,) = endpoint.requests
    assert req["method"] == "POST" and req["path"] == "/oauth2/introspect"
    h = {k.lower(): val for k, val in req["headers"].items()}
    assert h["content-type"] == "application/x-www-form-urlencoded" and h["accept"] == "application/json"
    assert parse_qs(req["body"]) == {"token": [t], "token_type_hint": ["access_token"]}
    assert h["authorization"] == "Basic " + base64.b64encode(b"pso+client:s3cr3t+value%26%3D%2B").decode()
    assert h["authorization"] == basic_credentials("pso client", SECRET)
    assert t not in caplog.text and SECRET not in caplog.text


def test_inactive_token_is_rejected_even_with_open_policy(endpoint: Endpoint) -> None:
    endpoint.body = {"active": False}
    assert not accepted(verifier(intro_env(endpoint)), token())
    assert not accepted(verifier(intro_env(endpoint, PSO_JWT_INTROSPECTION_ON_FAILURE="open")), token())


def test_another_subject_is_treated_as_inactive(endpoint: Endpoint) -> None:
    endpoint.body = {"active": True, "sub": "someone-else"}
    assert not accepted(verifier(intro_env(endpoint, PSO_JWT_INTROSPECTION_ON_FAILURE="open")), token())
    endpoint.body = {"active": True, "sub": "user-1"}
    assert accepted(verifier(intro_env(endpoint)), token())


def test_timeout_closed_rejects_open_accepts(endpoint: Endpoint) -> None:
    endpoint.delay = 1.0
    started = time.monotonic()
    assert not accepted(verifier(intro_env(endpoint, PSO_JWT_INTROSPECTION_TIMEOUT_MS="200")), token())
    assert time.monotonic() - started < 0.8  # the whole exchange is bounded by the timeout
    assert accepted(verifier(intro_env(endpoint, PSO_JWT_INTROSPECTION_TIMEOUT_MS="200", PSO_JWT_INTROSPECTION_ON_FAILURE="open")), token())


@pytest.mark.parametrize("status,body,headers", [
    (500, {"error": "boom"}, {}), (503, {"active": True}, {}), (401, {"active": True}, {}), (302, {"active": True}, {"Location": "http://127.0.0.1:1/x"}),
    (200, b"not json", {}), (200, {"activ": True}, {}), (200, {"active": "true"}, {}), (200, [True], {}),
    (200, b'{"active":true,"pad":"' + b"x" * (64 * 1024) + b'"}', {}),
], ids=["500", "503", "401", "redirect", "not-json", "no-active", "active-string", "not-object", "too-large"])
def test_failures_closed_rejects_open_accepts_and_nothing_is_cached(endpoint: Endpoint, status: int, body: Any, headers: dict[str, str]) -> None:
    endpoint.status, endpoint.body, endpoint.headers = status, body, headers
    closed = verifier(intro_env(endpoint))
    t = token()
    assert not accepted(closed, t)
    assert not accepted(closed, t)
    assert len(endpoint.requests) == 2  # a failure is never cached
    assert closed.checks.introspection is not None and closed.checks.introspection.cache_size == 0
    opened = verifier(intro_env(endpoint, PSO_JWT_INTROSPECTION_ON_FAILURE="open"))
    assert accepted(opened, t) and accepted(opened, t)
    assert len(endpoint.requests) == 4


def test_connection_refused_is_a_failure() -> None:
    import socket

    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()  # nothing listens there any more
    env = {"PSO_JWT_INTROSPECTION_URI": f"http://127.0.0.1:{port}/i", "PSO_JWT_INTROSPECTION_CLIENT_ID": "c", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": "x",
           "PSO_JWT_INTROSPECTION_TIMEOUT_MS": "500"}  # Windows retries a refused connection for ~2 s
    assert not accepted(verifier(env), token())
    assert accepted(verifier({**env, "PSO_JWT_INTROSPECTION_ON_FAILURE": "open"}), token())


def test_revocation_runs_before_introspection(endpoint: Endpoint, tmp_path: Path) -> None:
    f = tmp_path / "revoked.json"
    f.write_text('{"jti": ["gone"]}', encoding="utf-8")
    v = verifier({**intro_env(endpoint), "PSO_JWT_REVOCATION_FILE": str(f)})
    assert not accepted(v, token(jti="gone"))
    assert endpoint.requests == []
    assert accepted(v, token(jti="kept"))
    assert len(endpoint.requests) == 1


# ------------------------------------------------------------------------------------------------------------ cache

def test_cache_serves_repeated_verifications(endpoint: Endpoint) -> None:
    v = verifier(intro_env(endpoint))
    t = token()
    assert accepted(v, t) and accepted(v, t) and accepted(v, t)
    assert len(endpoint.requests) == 1
    endpoint.body = {"active": False}
    t2 = token(jti="other")
    assert not accepted(v, t2) and not accepted(v, t2)
    assert len(endpoint.requests) == 2  # the inactive answer is cached too


def test_cache_entry_never_outlives_the_token(endpoint: Endpoint) -> None:
    now = [2_000_000_000.0]
    cfg = IntrospectionSettings(uri=endpoint.uri, client_id="c", client_secret="s", cache_ttl_seconds=3600, negative_cache_ttl_seconds=300)
    intro = Introspector(cfg, clock=lambda: now[0])
    claims = {"sub": "user-1", "exp": now[0] + 2}
    intro.check("tok", claims)
    intro.check("tok", claims)
    assert len(endpoint.requests) == 1
    now[0] += 2.5  # past the token's exp: the entry is not served any more
    intro.check("tok", claims)
    assert len(endpoint.requests) == 2
    # the TTL computation itself
    n = now[0]
    assert intro.cache_ttl(True, n + 10_000, None, n) == 3600
    assert intro.cache_ttl(True, n + 2, None, n) == 2
    assert intro.cache_ttl(True, n + 10_000, n + 30, n) == 30  # the response's exp
    assert intro.cache_ttl(False, n + 10_000, n + 30, n) == 300  # the response's exp only bounds an active answer
    assert intro.cache_ttl(False, n + 5, None, n) == 5
    assert intro.cache_ttl(True, n - 1, None, n) <= 0


def test_zero_ttl_caches_nothing_and_response_exp_bounds(endpoint: Endpoint) -> None:
    now = [2_000_000_000.0]
    intro = Introspector(IntrospectionSettings(uri=endpoint.uri, client_id="c", client_secret="s", cache_ttl_seconds=0), clock=lambda: now[0])
    claims = {"sub": "user-1", "exp": now[0] + 600}
    intro.check("a", claims)
    intro.check("a", claims)
    assert len(endpoint.requests) == 2 and intro.cache_size == 0
    endpoint.body = {"active": True, "exp": now[0] + 1}
    intro2 = Introspector(IntrospectionSettings(uri=endpoint.uri, client_id="c", client_secret="s"), clock=lambda: now[0])
    intro2.check("b", claims)
    now[0] += 1.5
    intro2.check("b", claims)
    assert len(endpoint.requests) == 4


def test_cache_is_bounded_and_keyed_by_hash(endpoint: Endpoint) -> None:
    now = [2_000_000_000.0]
    intro = Introspector(IntrospectionSettings(uri=endpoint.uri, client_id="c", client_secret="s", cache_max_entries=2), clock=lambda: now[0])
    claims = {"sub": "user-1", "exp": now[0] + 600}
    for t in ("t1", "t2", "t3"):
        intro.check(t, claims)
    assert intro.cache_size == 2
    assert all(len(k) == 64 and k not in ("t1", "t2", "t3") for k in intro._cache)  # noqa: SLF001 - SHA-256 hex, never the token
    intro.check("t1", claims)  # the oldest entry was evicted: asked again
    assert len(endpoint.requests) == 4
    intro.check("t3", claims)
    assert len(endpoint.requests) == 4


def test_rejection_reason_is_logged_not_returned(endpoint: Endpoint, caplog: pytest.LogCaptureFixture) -> None:
    endpoint.body = {"active": False}
    checks = TokenChecks(introspection=Introspector(IntrospectionSettings(uri=endpoint.uri, client_id="c", client_secret="s")))
    with caplog.at_level(logging.INFO, logger="pso.security"), pytest.raises(TokenRejected) as ex:
        checks.check("raw-token-value", {"sub": "user-1", "exp": time.time() + 60})
    assert ex.value.reason == "inactive" and "inactive" in caplog.text and "raw-token-value" not in caplog.text


# ------------------------------------------------------------------------------------------------------------ configuration

def problems(env: dict[str, str]) -> list[str]:
    with pytest.raises(ConfigurationError) as ex:
        load_settings({**BASE_ENV, **env})
    return ex.value.problems


def test_configuration_is_opt_in() -> None:
    s = load_settings(BASE_ENV)
    assert s.jwt.revocation_file is None and s.jwt.introspection is None
    assert not JwtVerifier(s.jwt).checks.enabled


def test_configuration_validation(tmp_path: Path) -> None:
    ok = {"PSO_JWT_INTROSPECTION_URI": "https://idp.example.com/introspect", "PSO_JWT_INTROSPECTION_CLIENT_ID": "c", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": SECRET}
    s = load_settings({**BASE_ENV, **ok})
    assert s.jwt.introspection is not None and s.jwt.introspection.client_secret == SECRET and s.jwt.introspection.on_failure == "closed"
    assert SECRET not in repr(s)
    assert any("must use https" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_URI": "http://idp.example.com/introspect"}))
    assert load_settings({**BASE_ENV, **ok, "PSO_JWT_INTROSPECTION_URI": "http://127.0.0.2:9000/i"}).jwt.introspection is not None
    assert load_settings({**BASE_ENV, **ok, "PSO_JWT_INTROSPECTION_URI": "http://localhost:9000/i"}).jwt.introspection is not None
    assert any("refused in production" in p for p in problems({**ok, "PSO_ENV": "production", "PSO_JWT_INTROSPECTION_URI": "http://localhost:9000/i"}))
    assert any("credentials" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_URI": "https://u:p@idp.example.com/i"}))
    assert any("blocked address" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_URI": "https://169.254.169.254/i"}))
    assert any("blocked address" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_URI": "https://10.0.0.5:8443/i"}))
    assert load_settings({**BASE_ENV, **ok, "PSO_JWT_INTROSPECTION_URI": "https://10.0.0.5:8443/i",
                          "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS": "10.0.0.5:8443"}).jwt.introspection is not None
    assert any("PSO_JWT_INTROSPECTION_CLIENT_ID is required" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_CLIENT_ID": ""}))
    assert any("is required" in p and "CLIENT_SECRET" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_CLIENT_SECRET": ""}))
    sf = tmp_path / "secret"
    sf.write_text(f"  {SECRET}\n", encoding="utf-8")
    both = problems({**ok, "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE": str(sf)})
    assert any("exclusive" in p for p in both)
    from_file = load_settings({**BASE_ENV, **ok, "PSO_JWT_INTROSPECTION_CLIENT_SECRET": "", "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE": str(sf)})
    assert from_file.jwt.introspection is not None and from_file.jwt.introspection.client_secret == SECRET
    empty = tmp_path / "empty"
    empty.write_text(" \n", encoding="utf-8")
    big = tmp_path / "big"
    big.write_text("x" * 4097, encoding="utf-8")
    for f, why in ((empty, "is empty"), (big, "larger than 4 KiB"), (tmp_path / "missing", "cannot be read")):
        assert any(why in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_CLIENT_SECRET": "", "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE": str(f)}))
    for k, bad in (("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "99"), ("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "10001"), ("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "2s"),
                   ("PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", "-1"), ("PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", "3601"),
                   ("PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", "1.5"), ("PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", "0"),
                   ("PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", "100001"), ("PSO_JWT_REVOCATION_RELOAD_SECONDS", "0"), ("PSO_JWT_REVOCATION_RELOAD_SECONDS", "301")):
        assert any(k in p and "whole number" in p for p in problems({**ok, k: bad})), (k, bad)
    assert any("ON_FAILURE must be closed or open" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_ON_FAILURE": "maybe"}))
    assert any("CA_FILE" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_CA_FILE": str(tmp_path / "nope.pem")}))
    assert any("not host:port" in p for p in problems({**ok, "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS": "10.0.0.5"}))
    # a variable without the URI has no effect: refused
    no_uri = problems({"PSO_JWT_INTROSPECTION_CLIENT_ID": "c", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": SECRET})
    assert any("PSO_JWT_INTROSPECTION_CLIENT_ID has no effect without PSO_JWT_INTROSPECTION_URI" in p for p in no_uri)
    assert any("PSO_JWT_INTROSPECTION_CLIENT_SECRET has no effect" in p for p in no_uri)
    # without JWT validation
    rev = tmp_path / "rev.json"
    rev.write_text("{}", encoding="utf-8")
    with pytest.raises(ConfigurationError) as ex:
        load_settings({"PSO_SERVICE_NAME": "catalog", **ok})
    assert any("need JWT validation" in p for p in ex.value.problems)
    with pytest.raises(ConfigurationError) as ex:
        load_settings({"PSO_SERVICE_NAME": "catalog", "PSO_JWT_REVOCATION_FILE": str(rev)})
    assert any("need JWT validation" in p for p in ex.value.problems)


def test_secret_never_appears_in_any_problem(tmp_path: Path) -> None:
    secret = f"top-secret-{uuid.uuid4().hex}"
    envs = [
        {"PSO_JWT_INTROSPECTION_URI": "http://idp.example.com/i", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": secret, "PSO_JWT_INTROSPECTION_TIMEOUT_MS": "x"},
        {"PSO_JWT_INTROSPECTION_URI": "https://idp.example.com/i", "PSO_JWT_INTROSPECTION_CLIENT_ID": "c", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": secret,
         "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE": str(tmp_path / "s")},
        {"PSO_JWT_INTROSPECTION_CLIENT_SECRET": secret},
        {"PSO_ENV": "production", "PSO_JWT_INTROSPECTION_URI": "http://localhost/i", "PSO_JWT_INTROSPECTION_CLIENT_SECRET": secret},
    ]
    for env in envs:
        ps = problems(env)
        assert ps and not any(secret in p for p in ps)
        with pytest.raises(ConfigurationError) as ex:
            load_settings({**BASE_ENV, **env})
        assert secret not in str(ex.value) and secret not in repr(ex.value)
