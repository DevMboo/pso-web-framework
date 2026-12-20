"""Service credentials for outbound calls (pso.service_tokens + pso.http): OAuth 2.0 client credentials and RFC 8693 token exchange,
against a REAL local token endpoint and a REAL local upstream (loopback http, development). No mock of the HTTP layer."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.parse import parse_qs, unquote_plus

import pytest

from pso.errors import ConfigurationError
from pso.http import ServiceClient, SyncServiceClient, UpstreamError
from pso.service_tokens import ServiceTokens, TokenFailure
from pso.settings import OAuthClientSettings, Upstream, load_settings

SECRET = "s3cr3t value&=+:"
CLIENT_ID = "orders client:1"


# ------------------------------------------------------------------------------------------------------------------ real servers

class Server:
    """A loopback HTTP server recording every request; ``respond`` builds (status, body bytes, headers) for each one."""

    def __init__(self, path: str, respond: Callable[["Server", dict[str, Any]], tuple[int, bytes, dict[str, str]]]) -> None:
        self.requests: list[dict[str, Any]] = []
        self.delay = 0.0
        self.respond = respond
        self.lock = threading.Lock()
        srv = self

        class Handler(BaseHTTPRequestHandler):
            def _handle(self) -> None:
                n = int(self.headers.get("Content-Length") or 0)
                req = {"method": self.command, "path": self.path, "headers": {k.lower(): v for k, v in self.headers.items()},
                       "body": self.rfile.read(n).decode()}
                with srv.lock:
                    srv.requests.append(req)
                if srv.delay:
                    time.sleep(srv.delay)
                status, data, headers = srv.respond(srv, req)
                try:
                    self.send_response(status)
                    for k, v in headers.items():
                        self.send_header(k, v)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass  # the client gave up (timeout test)

            do_GET = do_POST = _handle  # noqa: N815

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.uri = f"http://127.0.0.1:{self.port}{path}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class TokenEndpoint(Server):
    def __init__(self) -> None:
        self.status = 200
        self.body: Any = None  # None: a fresh token per request
        self.expires_in: Any = 300
        self.counter = 0

        def respond(s: Server, req: dict[str, Any]) -> tuple[int, bytes, dict[str, str]]:
            with s.lock:
                self.counter += 1
                n = self.counter
            body = self.body
            if body is None:
                body = {"access_token": f"svc-token-{n}", "token_type": "Bearer"}
                if self.expires_in is not None:
                    body["expires_in"] = self.expires_in
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            return self.status, data, {"Content-Type": "application/json"}

        super().__init__("/oauth2/token", respond)

    def form(self, i: int = -1) -> dict[str, str]:
        return {k: v[0] for k, v in parse_qs(self.requests[i]["body"], keep_blank_values=True).items()}


class UpstreamServer(Server):
    def __init__(self) -> None:
        super().__init__("", lambda s, req: (200, b'{"ok": true}', {"Content-Type": "application/json"}))

    @property
    def authorizations(self) -> list[str | None]:
        return [r["headers"].get("authorization") for r in self.requests]


@pytest.fixture
def idp() -> Iterator[TokenEndpoint]:
    s = TokenEndpoint()
    yield s
    s.close()


@pytest.fixture
def users() -> Iterator[UpstreamServer]:
    s = UpstreamServer()
    yield s
    s.close()


def env(idp: TokenEndpoint, users: UpstreamServer, auth: str = "client-credentials", **extra: str) -> dict[str, str]:
    return {"PSO_SERVICE_NAME": "orders", "PSO_UPSTREAM_USERS_SERVICE": f"127.0.0.1:{users.port}", "PSO_UPSTREAM_USERS_SERVICE_TLS": "false",
            "PSO_UPSTREAM_USERS_SERVICE_AUTH": auth, "PSO_OAUTH_TOKEN_URI": idp.uri, "PSO_OAUTH_CLIENT_ID": CLIENT_ID,
            "PSO_OAUTH_CLIENT_SECRET": SECRET, **extra}


def caller_token(exp: float | None = None, sub: str = "user-1") -> str:
    """A JWT-shaped caller token (the inbound authentication verified it; the exchange only decodes its exp)."""
    def b64(d: dict[str, Any]) -> str:
        return base64.urlsafe_b64encode(json.dumps(d).encode()).rstrip(b"=").decode()
    claims: dict[str, Any] = {"sub": sub}
    if exp is not None:
        claims["exp"] = int(exp)
    return f"{b64({'alg': 'ES256', 'typ': 'JWT'})}.{b64(claims)}.c2lnbmF0dXJl"


def oauth(idp_uri: str, **kw: Any) -> OAuthClientSettings:
    return OAuthClientSettings(token_uri=idp_uri, client_id=CLIENT_ID, client_secret=SECRET, **kw)


def cc_upstream(**kw: Any) -> Upstream:
    return Upstream("users-service", "127.0.0.1", 1, tls=False, auth="client-credentials", **kw)


def problems(e: dict[str, str]) -> list[str]:
    with pytest.raises(ConfigurationError) as ex:
        load_settings(e)
    return ex.value.problems


# ---------------------------------------------------------------------------------------------------- client credentials (sync)

def test_client_credentials_token_attached_cached_and_request_shape(idp: TokenEndpoint, users: UpstreamServer) -> None:
    s = load_settings(env(idp, users, PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE="users:read users:write",
                          PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE="users api", PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE="https://users.example/api"))
    client = SyncServiceClient(s)
    try:
        assert client.request("users-service", "GET", "/users/1").json() == {"ok": True}
        assert client.request("users-service", "GET", "/users/2").status_code == 200
    finally:
        client.close()
    assert len(idp.requests) == 1  # the second call was served from the cache
    assert users.authorizations == ["Bearer svc-token-1", "Bearer svc-token-1"]
    req = idp.requests[0]
    assert req["method"] == "POST" and req["path"] == "/oauth2/token"
    assert req["headers"]["content-type"] == "application/x-www-form-urlencoded"
    assert req["headers"]["accept"] == "application/json"
    assert idp.form() == {"grant_type": "client_credentials", "scope": "users:read users:write", "audience": "users api",
                          "resource": "https://users.example/api"}
    assert "+" in req["body"] and "%20" not in req["body"]  # application/x-www-form-urlencoded: space as +
    # client_secret_basic: Basic base64(urlencode(id) ":" urlencode(secret)), RFC 6749 2.3.1
    raw = base64.b64decode(req["headers"]["authorization"].removeprefix("Basic ")).decode()
    enc_id, enc_secret = raw.split(":")
    assert (unquote_plus(enc_id), unquote_plus(enc_secret)) == (CLIENT_ID, SECRET)
    assert " " not in raw and "&" not in enc_secret
    assert "client_secret" not in req["body"]


def test_upstream_without_auth_is_unchanged(idp: TokenEndpoint, users: UpstreamServer) -> None:
    e = env(idp, users)
    del e["PSO_UPSTREAM_USERS_SERVICE_AUTH"], e["PSO_OAUTH_TOKEN_URI"]
    s = load_settings(e)
    assert s.oauth is None and s.upstreams["users-service"].auth == "none"
    client = SyncServiceClient(s)
    try:
        client.request("users-service", "GET", "/a", bearer="caller-token")
        client.request("users-service", "GET", "/b")
    finally:
        client.close()
    assert users.authorizations == ["Bearer caller-token", None]
    assert idp.requests == []


def test_client_credentials_refuses_an_explicit_caller_token(idp: TokenEndpoint, users: UpstreamServer) -> None:
    client = SyncServiceClient(load_settings(env(idp, users)))
    try:
        with pytest.raises(UpstreamError) as ex:
            client.request("users-service", "GET", "/a", bearer="caller-token")
        assert ex.value.kind == "upstream_policy"
        with pytest.raises(UpstreamError) as ex:
            client.request("users-service", "GET", "/a", headers={"Authorization": "Bearer caller-token"})
        assert ex.value.kind == "upstream_policy"
    finally:
        client.close()
    assert users.requests == [] and idp.requests == []


# ------------------------------------------------------------------------------------------------------------- token exchange

def test_token_exchange_request_shape_and_exchanged_token_attached(idp: TokenEndpoint, users: UpstreamServer) -> None:
    s = load_settings(env(idp, users, "token-exchange", PSO_OAUTH_AUTH_METHOD="client_secret_post",
                          PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE="users:read", PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE="users-service",
                          PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE="urn:pso:users"))
    alice, bob = caller_token(time.time() + 600, "alice"), caller_token(time.time() + 600, "bob")
    client = SyncServiceClient(s)
    try:
        client.request("users-service", "GET", "/me", bearer=alice)
        client.request("users-service", "GET", "/me", bearer=alice)
        client.request("users-service", "GET", "/me", bearer=bob)
    finally:
        client.close()
    assert users.authorizations == ["Bearer svc-token-1", "Bearer svc-token-1", "Bearer svc-token-2"]
    assert all(alice not in (a or "") and bob not in (a or "") for a in users.authorizations)  # never the caller's token
    assert len(idp.requests) == 2  # cached per subject token
    assert idp.form(0) == {"grant_type": "urn:ietf:params:oauth:grant-type:token-exchange", "subject_token": alice,
                           "subject_token_type": "urn:ietf:params:oauth:token-type:access_token", "audience": "users-service",
                           "resource": "urn:pso:users", "scope": "users:read", "client_id": CLIENT_ID, "client_secret": SECRET}
    assert idp.form(1)["subject_token"] == bob
    assert "authorization" not in idp.requests[0]["headers"]  # client_secret_post: the credentials are in the body only


def test_token_exchange_without_caller_token_is_refused(idp: TokenEndpoint, users: UpstreamServer) -> None:
    client = SyncServiceClient(load_settings(env(idp, users, "token-exchange")))
    try:
        with pytest.raises(UpstreamError) as ex:
            client.request("users-service", "GET", "/me")
        assert ex.value.kind == "upstream_policy"
    finally:
        client.close()
    assert users.requests == [] and idp.requests == []


def test_exchanged_token_is_capped_at_the_subject_exp(idp: TokenEndpoint) -> None:
    now = [1_000_000.0]
    tokens = ServiceTokens(oauth(idp.uri, refresh_skew_seconds=30), clock=lambda: now[0])
    up = Upstream("users-service", "127.0.0.1", 1, tls=False, auth="token-exchange")
    subject = caller_token(now[0] + 50)  # expires_in is 300, but the subject token ends in 50 s: served until 50 - 30
    assert tokens.token_for(up, subject) == "svc-token-1"
    now[0] += 19
    assert tokens.token_for(up, subject) == "svc-token-1"
    now[0] += 1
    assert tokens.token_for(up, subject) == "svc-token-2"
    assert len(idp.requests) == 2


# ------------------------------------------------------------------------------------------------------------ cache and refresh

def test_refresh_before_expiry_with_a_controlled_clock(idp: TokenEndpoint) -> None:
    now = [5000.0]
    idp.expires_in = 100
    tokens = ServiceTokens(oauth(idp.uri, refresh_skew_seconds=30), clock=lambda: now[0])
    assert tokens.token_for(cc_upstream()) == "svc-token-1"
    now[0] += 69.9
    assert tokens.token_for(cc_upstream()) == "svc-token-1"
    now[0] += 0.1  # obtained + expires_in - skew: renewed before it expires
    assert tokens.token_for(cc_upstream()) == "svc-token-2"
    assert len(idp.requests) == 2


def test_absent_expires_in_assumes_60_seconds(idp: TokenEndpoint) -> None:
    now = [0.0]
    idp.expires_in = None
    tokens = ServiceTokens(oauth(idp.uri, refresh_skew_seconds=30), clock=lambda: now[0])
    tokens.token_for(cc_upstream())
    now[0] = 29.9
    assert tokens.token_for(cc_upstream()) == "svc-token-1"
    now[0] = 30.0
    assert tokens.token_for(cc_upstream()) == "svc-token-2"


def test_short_lived_token_is_used_but_not_cached_real_time(idp: TokenEndpoint, users: UpstreamServer) -> None:
    idp.expires_in = 2  # lifetime <= skew (30): used for the call, never cached
    client = SyncServiceClient(load_settings(env(idp, users)))
    try:
        client.request("users-service", "GET", "/a")
        client.request("users-service", "GET", "/b")
    finally:
        client.close()
    assert users.authorizations == ["Bearer svc-token-1", "Bearer svc-token-2"]
    assert client.service_tokens is not None and client.service_tokens.cache_size == 0


def test_cache_is_bounded_and_keyed_by_hash(idp: TokenEndpoint) -> None:
    tokens = ServiceTokens(oauth(idp.uri, cache_max_entries=2))
    up = Upstream("users-service", "127.0.0.1", 1, tls=False, auth="token-exchange")
    subjects = [caller_token(time.time() + 600, f"user-{i}") for i in range(3)]
    for t in subjects:
        tokens.token_for(up, t)
    assert tokens.cache_size == 2
    assert all(len(k) == 64 and all(t not in k for t in subjects) for k in tokens._cache)  # SHA-256 hex, never the raw token
    tokens.token_for(up, subjects[0])  # the oldest was evicted
    assert len(idp.requests) == 4


def test_single_flight_threads(idp: TokenEndpoint) -> None:
    idp.delay = 0.3
    tokens = ServiceTokens(oauth(idp.uri))
    results: list[str] = []
    threads = [threading.Thread(target=lambda: results.append(tokens.token_for(cc_upstream()))) for _ in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(5)
    assert results == ["svc-token-1"] * 8
    assert len(idp.requests) == 1


def test_single_flight_threads_share_a_failure(idp: TokenEndpoint) -> None:
    idp.delay, idp.status, idp.body = 0.3, 500, {"error": "server_error"}
    tokens = ServiceTokens(oauth(idp.uri))
    codes: list[str] = []

    def run() -> None:
        try:
            tokens.token_for(cc_upstream())
        except TokenFailure as ex:
            codes.append(ex.code)

    threads = [threading.Thread(target=run) for _ in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(5)
    assert codes == ["status_500"] * 5
    assert len(idp.requests) == 1
    idp.status, idp.body, idp.delay = 200, None, 0.0
    assert tokens.token_for(cc_upstream()) == "svc-token-2"  # failures are not cached


def test_async_client_single_flight_and_attachment(idp: TokenEndpoint, users: UpstreamServer) -> None:
    idp.delay = 0.3

    async def main() -> list[int]:
        client = ServiceClient(load_settings(env(idp, users)))
        try:
            res = await asyncio.gather(*(client.request("users-service", "GET", f"/users/{i}") for i in range(10)))
            await client.get("users-service", "/again")
            return [r.status_code for r in res]
        finally:
            await client.aclose()

    assert asyncio.run(main()) == [200] * 10
    assert len(idp.requests) == 1
    assert users.authorizations == ["Bearer svc-token-1"] * 11


def test_async_token_exchange(idp: TokenEndpoint, users: UpstreamServer) -> None:
    subject = caller_token(time.time() + 600)

    async def main() -> None:
        client = ServiceClient(load_settings(env(idp, users, "token-exchange")))
        try:
            await client.get("users-service", "/me", bearer=subject)
            with pytest.raises(UpstreamError) as ex:
                await client.get("users-service", "/me")
            assert ex.value.kind == "upstream_policy"
        finally:
            await client.aclose()

    asyncio.run(main())
    assert users.authorizations == ["Bearer svc-token-1"]
    assert idp.form()["subject_token"] == subject


# ------------------------------------------------------------------------------------------------------------------- failures

def test_endpoint_500_is_upstream_unavailable_and_nothing_is_sent(idp: TokenEndpoint, users: UpstreamServer, caplog: pytest.LogCaptureFixture) -> None:
    idp.status, idp.body = 500, {"error": "invalid_client", "error_description": "secret mismatch DESCRIPTION-NEVER-LOGGED"}
    client = SyncServiceClient(load_settings(env(idp, users)))
    try:
        with caplog.at_level(logging.DEBUG):
            with pytest.raises(UpstreamError) as ex:
                client.request("users-service", "GET", "/a")
        assert ex.value.kind == "upstream_unavailable"
        assert users.requests == []
        warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
        assert len(warnings) == 1
        text = warnings[0].getMessage()
        assert "users-service" in text and "status_500" in text and "oauthError=invalid_client" in text
        everything = caplog.text + str(ex.value) + repr(ex.value.detail)
        assert SECRET not in everything and "DESCRIPTION-NEVER-LOGGED" not in everything and "Basic" not in everything
        idp.status, idp.body = 200, None
        client.request("users-service", "GET", "/b")  # the failure was not cached
    finally:
        client.close()
    assert users.authorizations == ["Bearer svc-token-2"]


def test_unreachable_endpoint_is_upstream_unavailable(users: UpstreamServer) -> None:
    dead = TokenEndpoint()
    dead.close()  # nothing listens on this port any more
    client = SyncServiceClient(load_settings(env(dead, users)))
    try:
        with pytest.raises(UpstreamError) as ex:
            client.request("users-service", "GET", "/a")
        assert ex.value.kind == "upstream_unavailable" and "network" in (ex.value.detail or "")
    finally:
        client.close()

    async def main() -> str:
        c = ServiceClient(load_settings(env(dead, users)))
        try:
            with pytest.raises(UpstreamError) as ex2:
                await c.get("users-service", "/a")
            return ex2.value.kind
        finally:
            await c.aclose()

    assert asyncio.run(main()) == "upstream_unavailable"
    assert users.requests == []


@pytest.mark.parametrize(("status", "body", "code", "oauth_error"), [
    (302, b"", "redirect", None),
    (400, {"error": "invalid_scope", "error_description": "x"}, "status_400", "invalid_scope"),
    (401, {"error": "bad error with spaces"}, "status_401", None),
    (200, b"not json", "invalid_response", None),
    (200, [1, 2], "invalid_response", None),
    (200, {"token_type": "Bearer"}, "invalid_response", None),
    (200, {"access_token": "", "token_type": "Bearer"}, "invalid_response", None),
    (200, {"access_token": "has space", "token_type": "Bearer"}, "invalid_response", None),
    (200, {"access_token": "x" * 16385, "token_type": "Bearer"}, "invalid_response", None),
    (200, {"access_token": "abc", "token_type": "N_A"}, "token_type", None),
    (200, {"access_token": "abc"}, "token_type", None),
    (200, {"access_token": "abc", "token_type": "Bearer", "expires_in": 0}, "invalid_response", None),
    (200, {"access_token": "abc", "token_type": "Bearer", "expires_in": "300"}, "invalid_response", None),
    (200, {"access_token": "abc", "token_type": "Bearer", "pad": "x" * 70_000}, "too_large", None),
])
def test_response_acceptance(idp: TokenEndpoint, status: int, body: Any, code: str, oauth_error: str | None) -> None:
    idp.status, idp.body = status, body
    tokens = ServiceTokens(oauth(idp.uri))
    with pytest.raises(TokenFailure) as ex:
        tokens.token_for(cc_upstream())
    assert (ex.value.code, ex.value.oauth_error) == (code, oauth_error)
    assert tokens.cache_size == 0


def test_bearer_token_type_is_case_insensitive(idp: TokenEndpoint) -> None:
    idp.body = {"access_token": "abc.def-ghi", "token_type": "bearer", "expires_in": 120}
    assert ServiceTokens(oauth(idp.uri)).token_for(cc_upstream()) == "abc.def-ghi"


def test_timeout_bounds_the_whole_exchange(idp: TokenEndpoint) -> None:
    idp.delay = 1.5
    tokens = ServiceTokens(oauth(idp.uri, timeout_ms=200))
    started = time.monotonic()
    with pytest.raises(TokenFailure) as ex:
        tokens.token_for(cc_upstream())
    assert ex.value.code == "timeout"
    assert time.monotonic() - started < 1.2


def test_blocked_address_is_refused_before_connecting() -> None:
    tokens = ServiceTokens(oauth("https://169.254.169.254/token"))
    with pytest.raises(TokenFailure) as ex:
        tokens.token_for(cc_upstream())
    assert ex.value.code == "blocked_address"


# -------------------------------------------------------------------------------------------------------------- configuration

BASE = {"PSO_SERVICE_NAME": "orders", "PSO_UPSTREAM_USERS_SERVICE": "users.internal:8443", "PSO_UPSTREAM_USERS_SERVICE_AUTH": "client-credentials",
        "PSO_OAUTH_TOKEN_URI": "https://idp.example/oauth2/token", "PSO_OAUTH_CLIENT_ID": "orders", "PSO_OAUTH_CLIENT_SECRET": SECRET}


def test_valid_configuration_and_suffix_variables_are_not_upstreams() -> None:
    s = load_settings({**BASE, "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE": "a b:c", "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE": "users",
                       "PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE": "https://users.example/", "PSO_UPSTREAM_BILLING": "billing:443"})
    assert set(s.upstreams) == {"users-service", "billing"}
    u = s.upstreams["users-service"]
    assert (u.auth, u.auth_scope, u.auth_audience, u.auth_resource) == ("client-credentials", "a b:c", "users", "https://users.example/")
    assert s.upstreams["billing"].auth == "none"
    assert s.oauth is not None and s.oauth.client_secret == SECRET
    assert (s.oauth.auth_method, s.oauth.timeout_ms, s.oauth.refresh_skew_seconds, s.oauth.cache_max_entries) == ("client_secret_basic", 3000, 30, 1000)
    assert SECRET not in repr(s) and SECRET not in str(s.oauth.diagnostics())
    assert s.oauth.diagnostics()["clientSecret"] == "(set)"


def test_configuration_is_opt_in() -> None:
    s = load_settings({"PSO_SERVICE_NAME": "orders", "PSO_UPSTREAM_USERS": "users:443", "PSO_OAUTH_CLIENT_ID": "x", "PSO_OAUTH_TIMEOUT_MS": "bad"})
    assert s.oauth is None and s.upstreams["users"].auth == "none"


@pytest.mark.parametrize(("extra", "expected"), [
    ({"PSO_ENV": "production", "PSO_OAUTH_TOKEN_URI": "http://127.0.0.1:9000/token"},
     "PSO_OAUTH_TOKEN_URI: http to loopback is a development-only exception and is disabled in production"),
    ({"PSO_OAUTH_TOKEN_URI": "http://idp.example/token"}, "PSO_OAUTH_TOKEN_URI: the token endpoint must use https"),
    ({"PSO_OAUTH_TOKEN_URI": "https://orders:pw@idp.example/token"},
     "PSO_OAUTH_TOKEN_URI: credentials in the URL are not allowed (use the client id and the client secret)"),
    ({"PSO_OAUTH_TOKEN_URI": "https://idp.example/token#x"}, "PSO_OAUTH_TOKEN_URI: a fragment is not allowed"),
    ({"PSO_OAUTH_TOKEN_URI": "/token"}, "PSO_OAUTH_TOKEN_URI: must be an absolute http(s) URL"),
    ({"PSO_OAUTH_TOKEN_URI": "https://10.1.2.3/token"}, "PSO_OAUTH_TOKEN_URI: the host is a private"),
    ({"PSO_OAUTH_TOKEN_URI": "https://169.254.169.254/token"}, "PSO_OAUTH_TOKEN_URI: the host is a private"),
    ({"PSO_OAUTH_TOKEN_URI": "https://100.64.0.1/token"}, "PSO_OAUTH_TOKEN_URI: the host is a private"),
    ({"PSO_OAUTH_TOKEN_URI": "https://10.1.2.3/token", "PSO_OAUTH_PRIVATE_HOSTS": "10.1.2.3"}, "PSO_OAUTH_PRIVATE_HOSTS: \"10.1.2.3\" is not host:port"),
    ({"PSO_OAUTH_CLIENT_ID": ""}, "PSO_OAUTH_CLIENT_ID is required"),
    ({"PSO_OAUTH_CLIENT_ID": "x" * 257}, "PSO_OAUTH_CLIENT_ID must be 1 to 256 characters"),
    ({"PSO_OAUTH_CLIENT_SECRET": ""}, "PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required"),
    ({"PSO_OAUTH_CLIENT_SECRET_FILE": "/nowhere/secret"}, "are exclusive"),
    ({"PSO_OAUTH_AUTH_METHOD": "private_key_jwt"}, "PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post"),
    ({"PSO_OAUTH_TIMEOUT_MS": "50"}, "PSO_OAUTH_TIMEOUT_MS must be a whole number between 100 and 30000"),
    ({"PSO_OAUTH_TIMEOUT_MS": "1500.5"}, "PSO_OAUTH_TIMEOUT_MS must be a whole number"),
    ({"PSO_OAUTH_REFRESH_SKEW_SECONDS": "301"}, "PSO_OAUTH_REFRESH_SKEW_SECONDS must be a whole number between 0 and 300"),
    ({"PSO_OAUTH_CACHE_MAX_ENTRIES": "0"}, "PSO_OAUTH_CACHE_MAX_ENTRIES must be a whole number between 1 and 100000"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH": "mtls"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH must be none, client-credentials or token-exchange"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE": 'a "b"'}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE must be space-separated scope tokens"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE": "a  b"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE must be space-separated scope tokens"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE": "a\x01b"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE must be 1 to 256 characters"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE": "a" * 257}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE must be 1 to 256 characters"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE": "/relative"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE must be an absolute URI"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE": "https://users/#frag"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE must not contain a fragment"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH": "none", "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE": "a"},
     "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE has no effect without PSO_UPSTREAM_USERS_SERVICE_AUTH"),
    ({"PSO_UPSTREAM_USERS_SERVICE_AUTH": "", "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE": "a"},
     "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE has no effect without PSO_UPSTREAM_USERS_SERVICE_AUTH"),
    ({"PSO_OAUTH_TOKEN_URI": ""},
     "PSO_UPSTREAM_USERS_SERVICE_AUTH=client-credentials: users-service uses service credentials but PSO_OAUTH_TOKEN_URI is not configured"),
    ({"PSO_UPSTREAM_USERS_SERVICE_TLS": "false"}, "PSO_UPSTREAM_USERS_SERVICE_AUTH=client-credentials needs TLS to users.internal"),
    ({"PSO_UPSTREAM_PAYMENTS_AUTH": "token-exchange"}, "PSO_UPSTREAM_PAYMENTS_AUTH applies to PSO_UPSTREAM_PAYMENTS, which is not configured"),
])
def test_refused_configuration(extra: dict[str, str], expected: str) -> None:
    found = problems({**BASE, **extra})
    assert any(expected in x for x in found), found
    assert all(SECRET not in x for x in found)


def test_private_endpoint_needs_https_and_an_approval() -> None:
    s = load_settings({**BASE, "PSO_OAUTH_TOKEN_URI": "https://10.1.2.3:8443/token", "PSO_OAUTH_PRIVATE_HOSTS": "10.1.2.3:8443"})
    assert s.oauth is not None and s.oauth.private_hosts == ("10.1.2.3:8443",)
    s = load_settings({**BASE, "PSO_OAUTH_TOKEN_URI": "https://[fd00::5]/token", "PSO_OAUTH_PRIVATE_HOSTS": "[fd00::5]:443"})
    assert s.oauth is not None
    assert any("https" in x for x in problems({**BASE, "PSO_OAUTH_TOKEN_URI": "http://10.1.2.3:8443/token", "PSO_OAUTH_PRIVATE_HOSTS": "10.1.2.3:8443"}))


def test_plain_http_upstream_with_credentials_only_on_loopback() -> None:
    s = load_settings({**BASE, "PSO_UPSTREAM_USERS_SERVICE": "127.0.0.1:8081", "PSO_UPSTREAM_USERS_SERVICE_TLS": "false"})
    assert s.upstreams["users-service"].tls is False


def test_secret_file(tmp_path: Path) -> None:
    f = tmp_path / "secret"
    f.write_text(f"  {SECRET}\n", encoding="utf-8")
    e = {k: v for k, v in BASE.items() if k != "PSO_OAUTH_CLIENT_SECRET"}
    s = load_settings({**e, "PSO_OAUTH_CLIENT_SECRET_FILE": str(f)})
    assert s.oauth is not None and s.oauth.client_secret == SECRET  # trimmed
    empty = tmp_path / "empty"
    empty.write_text(" \n", encoding="utf-8")
    big = tmp_path / "big"
    big.write_bytes(b"x" * 4097)
    for path, why in ((empty, "is empty"), (big, "larger than 4 KiB"), (tmp_path / "missing", "does not exist"), (tmp_path, "is not a regular file")):
        found = problems({**e, "PSO_OAUTH_CLIENT_SECRET_FILE": str(path)})
        assert any(x.startswith("PSO_OAUTH_CLIENT_SECRET_FILE") and why in x for x in found), found


def test_ca_file(tmp_path: Path) -> None:
    key = tmp_path / "with-key.pem"
    key.write_text("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")
    none = tmp_path / "none.pem"
    none.write_text("hello\n")
    bad = tmp_path / "bad.pem"
    bad.write_text("-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n")
    for path, why in ((key, "contains a private key"), (none, "holds no PEM certificate"), (bad, "is not a valid PEM certificate bundle"),
                      (tmp_path / "missing.pem", "does not exist")):
        found = problems({**BASE, "PSO_OAUTH_CA_FILE": str(path)})
        assert any(x.startswith("PSO_OAUTH_CA_FILE") and why in x for x in found), found


def test_every_problem_is_collected_without_the_secret() -> None:
    found = problems({**BASE, "PSO_OAUTH_TOKEN_URI": f"http://user:{SECRET}@idp.example/t", "PSO_OAUTH_AUTH_METHOD": "x", "PSO_OAUTH_TIMEOUT_MS": "0",
                      "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE": '"'})
    assert len([x for x in found if "OAUTH" in x or "AUTH_SCOPE" in x]) >= 4
    assert all(SECRET not in x for x in found)
