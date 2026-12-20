"""The shared language-neutral contracts (support/fixtures/contracts): the Python SDK must reach the verdict TypeScript and Java reach."""

from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

from pso import canonical
from pso.envelope import Envelope, envelope_problems, parse, serialize
from pso.errors import DispatchError
from pso.observability import accept_correlation_id, redact
from pso.problems import KINDS, problem_body
from pso.ratelimit import RatePolicy, TokenBuckets, client_address
from pso.schema import validate
from pso.security import AuthenticationFailed, JwksCache, JwtVerifier, Principal, allowed
from pso.settings import JwtSettings
from pso.events import EventDecl, declaration_problems
from pso.trust import DispatchTrust, producer_allowed, sign_message, verify_message

FIX = Path(__file__).resolve().parents[4] / "support" / "fixtures" / "contracts"


def load(rel: str) -> dict:
    return json.loads((FIX / rel).read_text(encoding="utf-8"))


ENVELOPES = load("dispatch/envelopes.json")


@pytest.mark.parametrize("case", ENVELOPES["valid"], ids=lambda c: c["name"])
def test_valid_envelopes_serialize_canonically(case: dict) -> None:
    assert envelope_problems(case["envelope"]) == []
    assert serialize(Envelope.from_wire(case["envelope"])).decode("utf-8") == case["canonical"]
    # and what we parse back serializes to the same bytes
    assert serialize(parse(case["canonical"])).decode("utf-8") == case["canonical"]


@pytest.mark.parametrize("case", ENVELOPES["invalid"], ids=lambda c: c["name"])
def test_invalid_envelopes_are_rejected(case: dict) -> None:
    assert envelope_problems(case["envelope"]) != []
    with pytest.raises(DispatchError):
        parse(json.dumps(case["envelope"]))


SIGNATURES = load("dispatch/signatures.json")


@pytest.mark.parametrize("case", SIGNATURES["cases"], ids=lambda c: c["name"])
def test_signatures_are_reproduced_exactly(case: dict) -> None:
    body = case["body"].encode("utf-8")
    assert sign_message(case["key"], case["channel"], body) == case["signature"]
    source = "fixture-service"  # verification looks the key up by the claimed source; the body need not be an envelope
    trust = DispatchTrust("required", None, {source: (case["key"],)})
    assert verify_message(trust, case["channel"], body, case["signature"], source) == "verified"
    assert verify_message(trust, case["channel"] + "x", body, case["signature"], source) == "invalid"
    assert verify_message(trust, case["channel"], body, None, source) == "unsigned"
    assert verify_message(trust, case["channel"], body, case["signature"], "other-service") == "unknown-source"


SCHEMA = load("dispatch/schema-cases.json")


@pytest.mark.parametrize("case", SCHEMA["cases"], ids=lambda c: json.dumps(c["value"])[:40])
def test_schema_cases(case: dict) -> None:
    assert (validate(SCHEMA["schema"], case["value"]) == []) is case["valid"]


JWT = load("jwt/cases.json")


@pytest.fixture(scope="module")
def verifier() -> JwtVerifier:
    cfg = JwtSettings(issuer=JWT["issuer"], audience=JWT["audience"], jwks_uri="https://idp.test/jwks", algorithms=tuple(JWT["algorithms"]))
    cache = JwksCache(cfg, fetch=lambda: JWT["jwks"])
    return JwtVerifier(cfg, cache)


@pytest.mark.parametrize("case", JWT["cases"], ids=lambda c: c["name"])
def test_jwt_cases(verifier: JwtVerifier, case: dict) -> None:
    if case["authenticated"]:
        p = verifier.verify(case["token"])
        assert p.subject
    else:
        with pytest.raises(AuthenticationFailed):
            verifier.verify(case["token"])


def test_unconfigured_verifier_rejects_everything() -> None:
    with pytest.raises(AuthenticationFailed):
        JwtVerifier(JwtSettings()).verify(JWT["cases"][0]["token"])


def test_problem_catalog_matches_the_contract() -> None:
    cat = load("problem/catalog.json")
    assert [(k.legacy, k.status, k.code, k.slug, k.title, k.detail) for k in KINDS] == [(k["legacy"], k["status"], k["code"], k["slug"], k["title"], k["detail"]) for k in cat["kinds"]]
    b = problem_body("not_found", correlation_id="abcd1234", instance="/billing/x?q=1")
    assert list(b) == [m for m in cat["members"] if m in b]
    assert b["type"] == "urn:pso:problem:http-not-found" and b["instance"] == "/billing/x" and b["error"] == "not_found"


HTTP = load("conformance/http.json")


@pytest.mark.parametrize("case", HTTP["correlation"]["cases"], ids=lambda c: c["name"])
def test_correlation(case: dict) -> None:
    got = accept_correlation_id(case["incoming"])
    assert (got == case["incoming"]) is case["propagated"]


@pytest.mark.parametrize("case", HTTP["authorization"]["cases"], ids=lambda c: c["name"])
def test_authorization(case: dict) -> None:
    pr = Principal("u", "i", ("a",), frozenset(case["principal"]["scopes"]), frozenset(case["principal"]["roles"]), time.time() + 60)
    assert allowed(pr, case["requirement"]["scopes"], case["requirement"]["roles"]) is case["allowed"]


RATE = load("ratelimit/contract.json")


@pytest.mark.parametrize("case", RATE["bucket"], ids=lambda c: c["name"])
def test_token_bucket(case: dict) -> None:
    now = {"t": 0.0}
    b = TokenBuckets(clock=lambda: now["t"])
    p = RatePolicy(case["policy"]["limit"], case["policy"]["windowSeconds"], case["policy"]["burst"])
    for step in case["steps"]:
        now["t"] = float(step["t"])
        d = b.check(step["key"], p)
        assert d.allowed is step["allowed"], step
        if "remaining" in step:
            assert d.remaining == step["remaining"]
        if "retryAfter" in step:
            assert d.retry_after == step["retryAfter"]


@pytest.mark.parametrize("case", RATE["clientAddress"]["cases"], ids=lambda c: c["name"])
def test_client_address(case: dict) -> None:
    proxies = [] if case.get("trusted") is False else RATE["clientAddress"]["trustedProxies"]
    assert client_address(case["peer"], case["xff"], proxies) == case["expect"]


def test_redaction_rules() -> None:
    jwt = JWT["cases"][0]["token"]
    out = redact(f"token {jwt} Authorization: Bearer abcdefghijk postgres://u:pw@db/x password=hunter2 api_key=k1")
    assert jwt not in out and "abcdefghijk" not in out and "pw@" not in out and "hunter2" not in out and "k1" not in out


def test_canonical_strings_and_keys_follow_ecmascript() -> None:
    v = {"b": 1, "a": "x\u2028\"\\\n\x01é\U0001F600", "\U0001F600": 1, "￿": 2}
    # JSON.stringify of the same value with keys sorted by Array.prototype.sort (UTF-16 units: U+1F600 < U+FFFF)
    assert canonical.dumps(v, sort_keys=True) == '{"a":"x\u2028\\"\\\\\\n\\u0001é\U0001F600","b":1,"\U0001F600":1,"￿":2}'


PRODUCERS = load("dispatch/producers.json")


@pytest.mark.parametrize("case", PRODUCERS["cases"], ids=lambda c: c["name"])
def test_event_ownership(case: dict) -> None:
    decl = EventDecl("orders.placed", 1, "orders.events", publish=case["decl"].get("publish", True) is not False, from_=case["decl"].get("from"))
    assert producer_allowed(case["self"], decl, case["source"]) is case["allowed"]


@pytest.mark.parametrize("case", PRODUCERS["invalidDeclarations"], ids=lambda c: c["name"])
def test_invalid_publisher_declarations(case: dict) -> None:
    assert any("from " in p for p in declaration_problems([case["event"]]))
    assert declaration_problems([{"name": "orders.placed", "version": 1, "channel": "orders.events", "publish": False, "from": "orders"}]) == []
