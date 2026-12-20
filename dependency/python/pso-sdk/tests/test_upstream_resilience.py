"""Outbound retries and circuit breaker of pso.http against REAL local HTTP servers (no mocked transport)."""

from __future__ import annotations

import asyncio
import socket
import threading
import time
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from pso import resilience
from pso.errors import ConfigurationError
from pso.http import ServiceClient, SyncServiceClient, UpstreamError
from pso.resilience import CircuitBreaker, backoff_delay, parse_retry_after
from pso.settings import UpstreamResilience, load_settings


class Upstream:
    """A local server answering a scripted sequence of (status, headers); the last entry repeats. Counts requests."""

    def __init__(self, *script: tuple[int, dict[str, str]]) -> None:
        self.script = list(script) or [(200, {})]
        self.count = 0
        self.lock = threading.Lock()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def _answer(self) -> None:
                n = int(self.headers.get("content-length") or 0)
                if n:
                    self.rfile.read(n)
                with owner.lock:
                    i = owner.count
                    owner.count += 1
                    status, headers = owner.script[min(i, len(owner.script) - 1)]
                body = b'{"ok":true}'
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _answer

            def log_message(self, *a: object) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def answer(self, *script: tuple[int, dict[str, str]]) -> None:
        with self.lock:
            self.script = [*([(0, {})] * self.count), *script]  # from the next request on

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture(autouse=True)
def _fresh_breakers():
    resilience.reset()
    yield
    resilience.reset()


@pytest.fixture
def servers():
    made: list[Upstream] = []

    def make(*script: tuple[int, dict[str, str]]) -> Upstream:
        s = Upstream(*script)
        made.append(s)
        return s

    yield make
    for s in made:
        s.close()


def settings_for(port: int, name: str = "orders", **extra: str):
    key = name.upper().replace("-", "_")
    env = {"PSO_SERVICE_NAME": "caller", f"PSO_UPSTREAM_{key}": f"127.0.0.1:{port}", f"PSO_UPSTREAM_{key}_TLS": "false"}
    env.update({f"PSO_UPSTREAM_{key}_{k}": v for k, v in extra.items()})
    return load_settings(env)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def sync_call(settings, method: str = "GET", headers: dict[str, str] | None = None, name: str = "orders"):
    c = SyncServiceClient(settings)
    try:
        return c.request(name, method, "/x", json={"a": 1} if method in ("POST", "PATCH") else None, headers=headers)
    finally:
        c.close()


def async_call(settings, method: str = "GET", headers: dict[str, str] | None = None, name: str = "orders"):
    async def go():
        c = ServiceClient(settings)
        try:
            return await c.request(name, method, "/x", json={"a": 1} if method in ("POST", "PATCH") else None, headers=headers)
        finally:
            await c.aclose()
    return asyncio.run(go())


CALLS = pytest.mark.parametrize("call", [sync_call, async_call], ids=["sync", "async"])


# ---------------------------------------------------------------------------------------------------------------------- retries

@CALLS
def test_get_on_503_is_retried_up_to_max_attempts(servers, call):
    up = servers((503, {}))
    s = settings_for(up.port, RETRY_MAX_ATTEMPTS="3", RETRY_BACKOFF_MS="1")
    with pytest.raises(UpstreamError) as ei:
        call(s)
    assert up.count == 3
    assert ei.value.kind == "upstream_unavailable" and ei.value.status == 503 and not ei.value.circuit_open
    assert resilience.retry_counts() == {"orders": 2}


@CALLS
def test_default_is_two_attempts_and_success_after_a_502(servers, call):
    up = servers((502, {}), (200, {}))
    r = call(settings_for(up.port, RETRY_BACKOFF_MS="1"))
    assert r.status_code == 200 and up.count == 2


@CALLS
def test_non_transient_statuses_are_not_retried(servers, call):
    for status, kind in ((500, "bad_gateway"), (404, "upstream_not_found"), (409, "upstream_conflict")):
        up = servers((status, {}))
        with pytest.raises(UpstreamError) as ei:
            call(settings_for(up.port, RETRY_MAX_ATTEMPTS="5", RETRY_BACKOFF_MS="1"))
        assert ei.value.kind == kind and up.count == 1


@CALLS
def test_post_without_idempotency_key_is_not_retried(servers, call):
    up = servers((503, {}))
    with pytest.raises(UpstreamError):
        call(settings_for(up.port, RETRY_MAX_ATTEMPTS="3", RETRY_BACKOFF_MS="1", RETRY_NON_IDEMPOTENT="true"), "POST")
    assert up.count == 1


@CALLS
def test_post_with_key_is_retried_only_with_the_flag(servers, call):
    up = servers((503, {}))
    with pytest.raises(UpstreamError):
        call(settings_for(up.port, RETRY_MAX_ATTEMPTS="3", RETRY_BACKOFF_MS="1"), "POST", {"Idempotency-Key": "k-1"})
    assert up.count == 1  # behaviour change: the key alone is no longer enough
    up2 = servers((503, {}))
    with pytest.raises(UpstreamError):
        call(settings_for(up2.port, RETRY_MAX_ATTEMPTS="3", RETRY_BACKOFF_MS="1", RETRY_NON_IDEMPOTENT="true"), "PATCH", {"idempotency-key": "k-2"})
    assert up2.count == 3


@CALLS
def test_retry_after_seconds_is_honoured(servers, call):
    up = servers((503, {"Retry-After": "1"}), (200, {}))
    t0 = time.monotonic()
    r = call(settings_for(up.port, RETRY_BACKOFF_MS="1", RETRY_MAX_BACKOFF_MS="1"))
    assert r.status_code == 200 and up.count == 2
    assert time.monotonic() - t0 >= 1.0


@CALLS
def test_retry_after_http_date_is_honoured(servers, call):
    up = servers((503, {"Retry-After": formatdate(time.time() + 2, usegmt=True)}), (200, {}))
    t0 = time.monotonic()
    r = call(settings_for(up.port, RETRY_BACKOFF_MS="1", RETRY_MAX_BACKOFF_MS="1"))
    assert r.status_code == 200 and up.count == 2
    assert time.monotonic() - t0 >= 0.9  # an HTTP-date has a one-second resolution


@CALLS
def test_unparseable_retry_after_uses_the_backoff(servers, call):
    up = servers((503, {"Retry-After": "soon"}), (200, {}))
    t0 = time.monotonic()
    assert call(settings_for(up.port, RETRY_BACKOFF_MS="1", RETRY_MAX_BACKOFF_MS="1")).status_code == 200
    assert time.monotonic() - t0 < 1.0 and up.count == 2


@CALLS
def test_backoff_is_bounded(servers, call):
    up = servers((503, {}))
    t0 = time.monotonic()
    with pytest.raises(UpstreamError):
        call(settings_for(up.port, RETRY_MAX_ATTEMPTS="5", RETRY_BACKOFF_MS="50", RETRY_MAX_BACKOFF_MS="60"))
    assert up.count == 5
    assert time.monotonic() - t0 < (0.05 + 0.06 * 3) + 1.5  # sum of the caps + slack for 5 local round trips


@CALLS
def test_deadline_stops_retries(servers, call):
    up = servers((503, {"Retry-After": "100"}), (200, {}))
    t0 = time.monotonic()
    with pytest.raises(UpstreamError) as ei:
        call(settings_for(up.port, RETRY_MAX_ATTEMPTS="3"))
    assert ei.value.status == 503 and up.count == 1  # the wait would end after the call's deadline: last failure returned
    assert time.monotonic() - t0 < 5


@CALLS
def test_connection_refused_is_retried(call):
    s = settings_for(free_port(), RETRY_BACKOFF_MS="1")
    with pytest.raises(UpstreamError) as ei:
        call(s)
    # refused (Linux) or a connect timeout (Windows retries the SYN of a closed loopback port for ~2 s): both are retried
    assert ei.value.kind in ("upstream_unavailable", "upstream_timeout") and resilience.retry_counts() == {"orders": 1}


def test_backoff_delay_full_jitter_bounds():
    cfg = UpstreamResilience(retry_backoff_ms=100, retry_max_backoff_ms=250)
    for n, cap in ((1, 0.1), (2, 0.2), (3, 0.25), (5, 0.25)):
        assert all(0 <= backoff_delay(n, cfg) <= cap for _ in range(200))


def test_parse_retry_after():
    assert parse_retry_after("3") == 3.0
    assert parse_retry_after("garbage") is None and parse_retry_after("") is None and parse_retry_after("-1") is None
    assert 9 <= parse_retry_after(formatdate(time.time() + 10, usegmt=True)) <= 10  # type: ignore[operator]
    assert parse_retry_after(formatdate(time.time() - 100, usegmt=True)) == 0.0


# ---------------------------------------------------------------------------------------------------------------------- circuit breaker

BREAKER = {"CIRCUIT_BREAKER": "true", "CIRCUIT_FAILURE_THRESHOLD": "3", "CIRCUIT_OPEN_MS": "300", "RETRY_MAX_ATTEMPTS": "1"}


@CALLS
def test_breaker_opens_after_threshold_and_fails_fast(servers, call):
    up = servers((500, {}))
    s = settings_for(up.port, **BREAKER)
    for _ in range(3):
        with pytest.raises(UpstreamError) as ei:
            call(s)
        assert ei.value.kind == "bad_gateway"
    assert up.count == 3
    assert resilience.circuit_states()["orders"] == {"state": "open", "consecutiveFailures": 3, "opens": 1}
    for _ in range(5):
        with pytest.raises(UpstreamError) as ei:
            call(s)
        assert ei.value.kind == "upstream_unavailable" and ei.value.circuit_open and ei.value.retry_after == 1
    assert up.count == 3  # no network I/O while open


@CALLS
def test_breaker_half_opens_after_open_time_and_closes_on_success(servers, call):
    up = servers((500, {}))
    s = settings_for(up.port, **BREAKER)
    for _ in range(3):
        with pytest.raises(UpstreamError):
            call(s)
    up.answer((200, {}))
    time.sleep(0.35)
    assert resilience.circuit_states()["orders"]["state"] == "half_open"
    assert call(s).status_code == 200
    assert up.count == 4  # exactly one probe reached the server
    assert resilience.circuit_states()["orders"] == {"state": "closed", "consecutiveFailures": 0, "opens": 1}
    assert call(s).status_code == 200 and up.count == 5


@CALLS
def test_breaker_reopens_on_probe_failure(servers, call):
    up = servers((500, {}))
    s = settings_for(up.port, **BREAKER)
    for _ in range(3):
        with pytest.raises(UpstreamError):
            call(s)
    time.sleep(0.35)
    with pytest.raises(UpstreamError) as ei:
        call(s)
    assert ei.value.kind == "bad_gateway" and not ei.value.circuit_open and up.count == 4
    assert resilience.circuit_states()["orders"]["state"] == "open" and resilience.circuit_states()["orders"]["opens"] == 2
    with pytest.raises(UpstreamError) as ei:
        call(s)
    assert ei.value.circuit_open and up.count == 4  # a fresh open period


@CALLS
def test_4xx_is_a_success_for_the_breaker(servers, call):
    up = servers((500, {}), (500, {}), (404, {}), (500, {}), (500, {}), (500, {}))
    s = settings_for(up.port, **BREAKER)
    for _ in range(5):
        with pytest.raises(UpstreamError):
            call(s)
    assert resilience.circuit_states()["orders"]["state"] == "closed"  # 2 failures, a 404 reset the count, 2 failures
    with pytest.raises(UpstreamError):
        call(s)
    assert resilience.circuit_states()["orders"]["state"] == "open"


@CALLS
def test_every_attempt_is_recorded_and_the_retry_loop_stops_when_the_circuit_opens(servers, call):
    up = servers((503, {}))
    s = settings_for(up.port, CIRCUIT_BREAKER="true", CIRCUIT_FAILURE_THRESHOLD="2", RETRY_MAX_ATTEMPTS="5", RETRY_BACKOFF_MS="1")
    with pytest.raises(UpstreamError) as ei:
        call(s)
    assert up.count == 2 and ei.value.status == 503 and not ei.value.circuit_open
    with pytest.raises(UpstreamError) as ei:
        call(s)
    assert ei.value.circuit_open and up.count == 2


def test_one_breaker_per_upstream_shared_by_sync_and_async_clients(servers):
    up = servers((500, {}))
    other = servers((200, {}))
    s = load_settings({"PSO_SERVICE_NAME": "caller", "PSO_UPSTREAM_ORDERS": f"127.0.0.1:{up.port}", "PSO_UPSTREAM_ORDERS_TLS": "false",
                       **{f"PSO_UPSTREAM_ORDERS_{k}": v for k, v in BREAKER.items()},
                       "PSO_UPSTREAM_STOCK": f"127.0.0.1:{other.port}", "PSO_UPSTREAM_STOCK_TLS": "false", "PSO_UPSTREAM_STOCK_CIRCUIT_BREAKER": "true"})
    for _ in range(3):
        with pytest.raises(UpstreamError):
            sync_call(s)
    with pytest.raises(UpstreamError) as ei:
        async_call(s)
    assert ei.value.circuit_open and up.count == 3
    assert async_call(s, name="stock").status_code == 200  # another upstream is not affected
    c = SyncServiceClient(s)
    assert c.circuit_states()["orders"]["state"] == "open" and c.circuit_states()["stock"]["state"] == "closed"


def test_breaker_disabled_by_default(servers):
    up = servers((500, {}))
    s = settings_for(up.port, RETRY_MAX_ATTEMPTS="1")
    for _ in range(8):
        with pytest.raises(UpstreamError):
            sync_call(s)
    assert up.count == 8 and resilience.circuit_states() == {}


def test_half_open_allows_only_the_configured_number_of_concurrent_probes():
    b = CircuitBreaker("svc", UpstreamResilience(circuit_breaker=True, circuit_failure_threshold=1, circuit_open_ms=100, circuit_half_open_probes=2))
    b.record(b.acquire(), failure=True)  # type: ignore[arg-type]
    assert b.acquire() is None
    time.sleep(0.12)
    p1, p2 = b.acquire(), b.acquire()
    assert p1 and p2 and b.acquire() is None  # a third concurrent call fails fast
    b.record(p1, failure=False)
    assert b.snapshot()["state"] == "half_open"
    b.record(p2, failure=False)
    assert b.snapshot()["state"] == "closed"


def test_cancelled_probe_frees_its_slot_without_recording():
    b = CircuitBreaker("svc", UpstreamResilience(circuit_breaker=True, circuit_failure_threshold=1, circuit_open_ms=100))
    b.record(b.acquire(), failure=True)  # type: ignore[arg-type]
    time.sleep(0.12)
    p = b.acquire()
    assert p is not None and b.acquire() is None
    b.release(p)
    assert b.snapshot()["state"] == "half_open" and b.acquire() is not None


# ---------------------------------------------------------------------------------------------------------------------- configuration

BASE = {"PSO_SERVICE_NAME": "caller", "PSO_UPSTREAM_ORDERS": "orders:8443"}


def test_suffixes_are_not_upstream_names_and_values_are_read():
    s = load_settings({**BASE, "PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS": "4", "PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS": "20",
                       "PSO_UPSTREAM_ORDERS_RETRY_MAX_BACKOFF_MS": "500", "PSO_UPSTREAM_ORDERS_RETRY_NON_IDEMPOTENT": "TRUE",
                       "PSO_UPSTREAM_ORDERS_CIRCUIT_BREAKER": "true", "PSO_UPSTREAM_ORDERS_CIRCUIT_FAILURE_THRESHOLD": "7",
                       "PSO_UPSTREAM_ORDERS_CIRCUIT_OPEN_MS": "1000", "PSO_UPSTREAM_ORDERS_CIRCUIT_HALF_OPEN_PROBES": "2"})
    assert list(s.upstreams) == ["orders"]
    assert s.upstreams["orders"].resilience == UpstreamResilience(4, 20, 500, True, True, 7, 1000, 2)


def test_defaults():
    assert load_settings(BASE).upstreams["orders"].resilience == UpstreamResilience(2, 100, 2000, False, False, 5, 30_000, 1)


@pytest.mark.parametrize("var,value", [
    ("RETRY_MAX_ATTEMPTS", "0"), ("RETRY_MAX_ATTEMPTS", "6"), ("RETRY_MAX_ATTEMPTS", "two"), ("RETRY_BACKOFF_MS", "0"),
    ("RETRY_BACKOFF_MS", "60001"), ("RETRY_MAX_BACKOFF_MS", "60001"), ("RETRY_NON_IDEMPOTENT", "yes"), ("CIRCUIT_BREAKER", "1"),
    ("CIRCUIT_FAILURE_THRESHOLD", "0"), ("CIRCUIT_FAILURE_THRESHOLD", "1001"), ("CIRCUIT_OPEN_MS", "99"), ("CIRCUIT_OPEN_MS", "3600001"),
    ("CIRCUIT_HALF_OPEN_PROBES", "0"), ("CIRCUIT_HALF_OPEN_PROBES", "101"), ("CIRCUIT_OPEN_MS", "1.5"),
])
def test_invalid_values_are_refused_at_start_up(var, value):
    with pytest.raises(ConfigurationError) as ei:
        load_settings({**BASE, f"PSO_UPSTREAM_ORDERS_{var}": value})
    assert any(f"PSO_UPSTREAM_ORDERS_{var}" in p for p in ei.value.problems), ei.value.problems


def test_max_backoff_below_backoff_is_refused():
    with pytest.raises(ConfigurationError) as ei:
        load_settings({**BASE, "PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS": "500", "PSO_UPSTREAM_ORDERS_RETRY_MAX_BACKOFF_MS": "100"})
    assert any("PSO_UPSTREAM_ORDERS_RETRY_MAX_BACKOFF_MS" in p for p in ei.value.problems)


def test_policy_variable_of_an_undeclared_upstream_is_refused():
    with pytest.raises(ConfigurationError) as ei:
        load_settings({"PSO_SERVICE_NAME": "caller", "PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS": "3"})
    assert any("PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS" in p and "not configured" in p for p in ei.value.problems)
