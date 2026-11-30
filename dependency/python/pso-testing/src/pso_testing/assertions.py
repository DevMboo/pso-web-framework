"""PSO assertions for pytest. They complement plain ``assert`` (which keeps working, and whose comparisons the PSO plugin enriches):
each failure is an ``AssertionError`` that also carries the structured comparison PSO reports show (the ``PSO-DIFF:`` line)."""

from __future__ import annotations

import contextlib
import json
from collections.abc import Iterable, Iterator, Mapping
from typing import Any

import pytest

from .diff import diff_values, encode, show


class PsoAssertionError(AssertionError):
    def __init__(self, message: str, *, expected: Any = None, actual: Any = None, differences: list[dict[str, str]] | None = None, code: str | None = None,
                 has_expected: bool = True) -> None:
        self.differences = differences or []
        lines = [f"  {d['path']}: expected {d.get('expected', '(absent)')}, actual {d.get('actual', '(absent)')}" for d in self.differences[:8]]
        more = [f"  ... {len(self.differences) - 8} more"] if len(self.differences) > 8 else []
        if not self.differences and has_expected:
            lines = [f"  Expected: {show(expected, 300)}", f"  Actual:   {show(actual, 300)}"]
        marker = encode({"message": message, "expected": show(expected, 2000) if has_expected else None, "actual": show(actual, 2000) if has_expected else None,
                         "differences": self.differences or None, "code": code})
        super().__init__("\n".join([message, *lines, *more, marker]))


def assert_equals(actual: Any, expected: Any, message: str = "the value is not the expected one") -> None:
    """Deep, strict structural equality; the failure lists every differing path ($.status, $.items[2].price, ...)."""
    diffs = diff_values(expected, actual)
    if diffs:
        raise PsoAssertionError(message, expected=expected, actual=actual, differences=diffs)


def assert_matches(actual: Any, expected: Mapping[str, Any], message: str = "the value does not match the expected shape") -> None:
    """``actual`` has at least the keys of ``expected`` with equal values (nested mappings compared the same way)."""
    def subset(e: Any, a: Any) -> Any:
        if isinstance(e, Mapping) and isinstance(a, Mapping):
            return {k: subset(e[k], a[k]) for k in e if k in a}
        return a
    view = subset(expected, actual if isinstance(actual, Mapping) else vars(actual) if hasattr(actual, "__dict__") else actual)
    diffs = diff_values(dict(expected), view)
    if diffs:
        raise PsoAssertionError(message, expected=dict(expected), actual=actual if isinstance(actual, Mapping) else repr(actual), differences=diffs)


def assert_contains(collection: Iterable[Any] | str, item: Any, message: str = "the collection does not contain the expected item") -> None:
    if isinstance(collection, str):
        if isinstance(item, str) and item in collection:
            return
    else:
        items = list(collection)
        if any(not diff_values(item, x) for x in items):
            return
        collection = items[:50]
    raise PsoAssertionError(message, expected=item, actual=collection)


@contextlib.contextmanager
def assert_raises(error: type[BaseException], *, match: str | None = None, message: str | None = None) -> Iterator[dict[str, BaseException]]:
    """``with assert_raises(InsufficientStock) as caught: ...``; ``caught["error"]`` is the exception."""
    caught: dict[str, BaseException] = {}
    try:
        yield caught
    except error as e:
        if match is not None and match not in str(e):
            raise PsoAssertionError(message or f"{error.__name__} was raised with another message", expected=f"{error.__name__} containing {match!r}", actual=f"{type(e).__name__}: {e}") from e
        caught["error"] = e
        return
    except BaseException as e:  # noqa: BLE001 - the wrong exception is the failure being reported
        raise PsoAssertionError(message or f"expected {error.__name__}, another exception was raised", expected=error.__name__, actual=f"{type(e).__name__}: {e}") from e
    raise PsoAssertionError(message or f"expected {error.__name__} to be raised", expected=error.__name__, actual="no exception was raised")


def assert_json(text: str | bytes, expected: Any, message: str = "the JSON document is not the expected one") -> None:
    try:
        parsed = json.loads(text)
    except ValueError as e:
        raise PsoAssertionError(f"{message}: not valid JSON ({e})", expected=expected, actual=str(text)[:500]) from e
    assert_equals(parsed, expected, message)


def _status(response: Any) -> int:
    return int(getattr(response, "status_code", getattr(response, "status", 0)))


def _json(response: Any) -> Any:
    j = getattr(response, "json", None)
    return j() if callable(j) else json.loads(getattr(response, "content", b"") or b"null")


def _header(response: Any, name: str) -> str | None:
    h = getattr(response, "headers", None)
    if h is not None and hasattr(h, "get"):
        v = h.get(name)
        if v is not None:
            return str(v)
    try:
        return response[name]  # Django HttpResponse
    except (KeyError, TypeError):
        return None


def assert_response(response: Any, *, status: int | None = None, content_type: str | None = None, json_body: Any = None, matches: Mapping[str, Any] | None = None) -> Any:
    """Status, content type and JSON body of an HTTP response (FastAPI TestClient, httpx, Django test client). Returns the body."""
    if status is not None and _status(response) != status:
        body: Any
        try:
            body = _json(response)
        except ValueError:
            body = None
        diffs = [{"path": "status", "kind": "changed", "expected": str(status), "actual": str(_status(response))}]
        if isinstance(body, Mapping) and "code" in body:
            diffs.append({"path": "$.code", "kind": "changed", "actual": json.dumps(body["code"])})
        raise PsoAssertionError(f"HTTP status {_status(response)}, expected {status}", expected=status, actual=_status(response), differences=diffs)
    if content_type is not None:
        got = _header(response, "content-type") or ""
        if not got.lower().startswith(content_type.lower()):
            raise PsoAssertionError(f"content type is {got or '(missing)'}", expected=content_type, actual=got or "(missing)")
    if json_body is None and matches is None:
        return None
    body = _json(response)
    if json_body is not None:
        assert_equals(body, json_body, "the response body is not the expected one")
    if matches is not None:
        assert_matches(body, matches, "the response body does not match")
    return body


def assert_problem(response: Any, *, status: int, code: str | None = None, title: str | None = None) -> dict[str, Any]:
    """An RFC 9457 problem as every PSO runtime writes it: the status, application/problem+json, type, title and a matching status member."""
    assert_response(response, status=status, content_type="application/problem+json")
    p = _json(response)
    diffs: list[dict[str, str]] = []
    if not isinstance(p.get("type"), str):
        diffs.append({"path": "$.type", "kind": "missing", "expected": "a type URI"})
    if not isinstance(p.get("title"), str):
        diffs.append({"path": "$.title", "kind": "missing", "expected": "a title"})
    if p.get("status") != status:
        diffs.append({"path": "$.status", "kind": "changed", "expected": str(status), "actual": json.dumps(p.get("status"))})
    if code is not None and p.get("code") != code:
        diffs.append({"path": "$.code", "kind": "changed", "expected": json.dumps(code), "actual": json.dumps(p.get("code"))})
    if title is not None and p.get("title") != title:
        diffs.append({"path": "$.title", "kind": "changed", "expected": json.dumps(title), "actual": json.dumps(p.get("title"))})
    if diffs:
        raise PsoAssertionError("the response is not the expected RFC 9457 problem", expected={"status": status, "code": code}, actual=p, differences=diffs)
    return dict(p)


def pending(reason: str = "the test scenario is not written yet") -> None:
    """Marks a generated or unfinished test INCOMPLETE: reported as incomplete by pso test, never as passed."""
    pytest.skip(f"incomplete: {reason}")
