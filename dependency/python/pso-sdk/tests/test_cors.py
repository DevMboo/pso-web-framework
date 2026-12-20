from __future__ import annotations

from pso.cors import METHODS, Cors


def test_only_listed_origins_methods_and_headers_are_allowed() -> None:
    cors = Cors(("https://app.example",), "X-Correlation-ID")
    assert cors.enabled
    ok = cors.preflight("https://app.example", "patch", "authorization, content-type, x-correlation-id")
    assert ok["Access-Control-Allow-Origin"] == "https://app.example"
    assert ok["Access-Control-Allow-Methods"] == ", ".join(METHODS) == "GET, POST, PUT, PATCH, DELETE"
    assert ok["Access-Control-Allow-Headers"] == "Authorization, Content-Type, X-Correlation-ID"
    assert "Access-Control-Allow-Credentials" not in ok, "cookies are never allowed"
    assert cors.preflight("https://evil.example", "GET", None) == {}
    assert cors.preflight("https://app.example.evil.example", "GET", None) == {}, "exact match, not a prefix"
    assert cors.preflight("https://app.example", "TRACE", None) == {}
    assert cors.preflight("https://app.example", "GET", "X-Admin") == {}
    assert cors.actual("https://app.example") == {"Access-Control-Allow-Origin": "https://app.example", "Vary": "Origin"}
    assert cors.actual("https://evil.example") == {} and cors.actual(None) == {}


def test_no_list_allows_nothing() -> None:
    cors = Cors(())
    assert not cors.enabled
    assert cors.preflight("https://app.example", "GET", None) == {} and cors.actual("https://app.example") == {}


def test_a_preflight_is_an_options_request_with_an_origin_and_a_requested_method() -> None:
    assert Cors.is_preflight("OPTIONS", "https://a", "GET")
    assert not Cors.is_preflight("OPTIONS", None, "GET") and not Cors.is_preflight("OPTIONS", "https://a", None) and not Cors.is_preflight("GET", "https://a", "GET")
