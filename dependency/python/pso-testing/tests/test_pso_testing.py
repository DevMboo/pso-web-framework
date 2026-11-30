"""PSO Testing for Python, tested with real failures: what a failing assertion carries, and what the test doubles do."""

import base64
import json
import re

import pytest

from pso_testing import (PsoAssertionError, TestIssuer, assert_contains, assert_equals, assert_matches, assert_problem, assert_raises, assert_response,
                         diff_values, redact)


def payload_of(e: AssertionError) -> dict:
    m = re.search(r"PSO-DIFF:\s*([A-Za-z0-9_-]+)", str(e))
    assert m, str(e)
    return json.loads(base64.urlsafe_b64decode(m.group(1) + "=" * (-len(m.group(1)) % 4)))


def test_assert_equals_reports_every_differing_path_with_types() -> None:
    with pytest.raises(PsoAssertionError) as caught:
        assert_equals({"status": "INACTIVE", "stock": 80, "tags": ["a"]}, {"status": "ACTIVE", "stock": 100, "tags": ["a", "b"]})
    p = payload_of(caught.value)
    assert {d["path"]: (d.get("expected"), d.get("actual")) for d in p["differences"]} == {"$.status": ('"ACTIVE"', '"INACTIVE"'), "$.stock": ("100", "80"), "$.tags[1]": ('"b"', None)}


def test_a_type_change_is_reported_as_such_and_secrets_are_never_shown() -> None:
    diffs = diff_values({"price": "10.00", "password": "s3cret-A"}, {"price": 10, "password": "s3cret-B"})
    assert [d["kind"] for d in diffs] == ["type", "changed"]
    assert all("s3cret" not in json.dumps(d) for d in diffs)
    assert redact("Authorization: Bearer abcdefghijklmnop") == "Authorization: Bearer [redacted]"


def test_cycles_do_not_loop() -> None:
    a: dict = {"name": "x"}; a["self"] = a
    b: dict = {"name": "y"}; b["self"] = b
    assert [d["path"] for d in diff_values(a, b)] == ["$.name"]


def test_assert_raises_distinguishes_no_exception_from_the_wrong_one() -> None:
    with pytest.raises(PsoAssertionError, match="no exception was raised"):
        with assert_raises(KeyError):
            pass
    with pytest.raises(PsoAssertionError, match="another exception"):
        with assert_raises(KeyError):
            raise ValueError("boom")
    with assert_raises(KeyError) as caught:
        raise KeyError("sku")
    assert isinstance(caught["error"], KeyError)


def test_matches_and_contains() -> None:
    assert_matches({"id": 1, "name": "Desk", "extra": True}, {"name": "Desk"})
    with pytest.raises(PsoAssertionError):
        assert_matches({"id": 1, "name": "Chair"}, {"name": "Desk"})
    assert_contains([{"sku": "A"}, {"sku": "B"}], {"sku": "B"})
    with pytest.raises(PsoAssertionError):
        assert_contains([1, 2], 3)


class _Resp:
    def __init__(self, status: int, body: dict, ctype: str) -> None:
        self.status_code, self._b, self.headers = status, body, {"content-type": ctype}

    def json(self) -> dict:
        return self._b


def test_problem_assertions_check_rfc_9457_members() -> None:
    ok = _Resp(404, {"type": "about:blank", "title": "Not Found", "status": 404, "code": "PSO_NOT_FOUND"}, "application/problem+json")
    assert assert_problem(ok, status=404, code="PSO_NOT_FOUND")["title"] == "Not Found"
    with pytest.raises(PsoAssertionError) as caught:
        assert_problem(_Resp(404, {"title": "Not Found", "status": 400}, "application/problem+json"), status=404)
    assert {d["path"] for d in payload_of(caught.value)["differences"]} == {"$.type", "$.status"}
    with pytest.raises(PsoAssertionError, match="HTTP status 500, expected 201"):
        assert_response(_Resp(500, {}, "application/json"), status=201)


def test_the_issuer_signs_es256_tokens_with_its_own_key() -> None:
    import jwt
    issuer = TestIssuer(issuer="https://idp.test", audience="pso-api")
    token = issuer.token("ana", scopes=["products:read"], roles=["admin"])
    key = jwt.PyJWK(issuer.jwks["keys"][0])
    claims = jwt.decode(token, key.key, algorithms=["ES256"], audience="pso-api", issuer="https://idp.test")
    assert (claims["sub"], claims["scope"], claims["roles"]) == ("ana", "products:read", ["admin"])
    assert issuer.headers("ana")["Authorization"].startswith("Bearer ")


def test_the_issuer_refuses_a_production_process(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PSO_ENV", "production")
    with pytest.raises(RuntimeError, match="refuses to run in a production process"):
        TestIssuer()
