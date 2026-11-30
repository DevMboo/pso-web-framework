"""Expected-versus-actual comparison and redaction, with the same semantics and output as the other PSO testing libraries.

The structured result travels in the failure message as one line: ``PSO-DIFF: <base64url of {"v":1,"expected","actual","differences"}>``.
`pso test` reads it to show the differing paths; any other runner simply shows the human-readable lines above it.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Mapping, Sequence
from typing import Any

SENSITIVE_KEY = re.compile(r"pass(word|wd)?|secret|token|api[-_]?key|authori[sz]ation|cookie|private[-_]?key|credential|client[-_]?secret|signing[-_]?key", re.I)
_RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[redacted private key]"),
    (re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}"), r"\1 [redacted]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b"), "[redacted jwt]"),
    (re.compile(r"(\"?(?:password|passwd|secret|token|access_token|refresh_token|id_token|client_secret|api[-_]?key|authorization)\"?\s*[:=]\s*\"?)(?!(?:Bearer|Basic) )[^\"&,\s}]{1,512}", re.I), r"\1[redacted]"),
    (re.compile(r"([a-z][a-z0-9+.-]*://[^:/\s@]+:)[^@\s/]+@", re.I), r"\1[redacted]@"),
]
MARKER = "PSO-DIFF:"


def redact(text: str) -> str:
    for rule, by in _RULES:
        text = rule.sub(by, text)
    return text


def show(v: Any, limit: int = 200) -> str:
    """A short, typed rendering of a value (strings quoted, containers as JSON), redacted and bounded."""
    if isinstance(v, str):
        s = json.dumps(v, ensure_ascii=False)
    elif v is None or isinstance(v, (bool, int, float)):
        s = json.dumps(v)
    else:
        try:
            s = json.dumps(v, ensure_ascii=False, default=lambda o: repr(o), sort_keys=False)
        except (TypeError, ValueError):
            s = repr(v)
    s = redact(s)
    return f"{s[:limit]}... ({len(s)} characters)" if len(s) > limit else s


def _kind(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float)):
        return "number"
    if isinstance(v, str):
        return "string"
    if isinstance(v, Mapping):
        return "object"
    if isinstance(v, Sequence):
        return "array"
    return type(v).__name__


def _path(base: str, k: Any) -> str:
    return f"{base}.{k}" if isinstance(k, str) and re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_$]*", k) else f"{base}[{json.dumps(k) if isinstance(k, str) else k}]"


def diff_values(expected: Any, actual: Any, *, limit: int = 50, max_depth: int = 32) -> list[dict[str, str]]:
    """Differences by JSON path: changed leaves, missing / unexpected keys, type changes. Bounded; safe with cycles."""
    out: list[dict[str, str]] = []
    active: set[tuple[int, int]] = set()

    def walk(e: Any, a: Any, path: str, depth: int, sensitive: bool) -> None:
        if len(out) >= limit:
            return
        val = (lambda x: "[redacted]") if sensitive else show
        if e is a or (type(e) is type(a) and not isinstance(e, (Mapping, list, tuple)) and e == a):
            return
        ke, ka = _kind(e), _kind(a)
        if ke != ka:
            out.append({"path": path, "kind": "type", "expected": f"{val(e)} ({ke})", "actual": f"{val(a)} ({ka})"})
            return
        if ke not in ("object", "array"):
            if e != a:
                out.append({"path": path, "kind": "changed", "expected": val(e), "actual": val(a)})
            return
        pair = (id(e), id(a))
        if pair in active:
            return
        if depth >= max_depth:
            out.append({"path": path, "kind": "changed", "expected": "[nested deeper than the comparison limit]", "actual": "[nested deeper than the comparison limit]"})
            return
        active.add(pair)
        try:
            if ke == "array":
                for i in range(max(len(e), len(a))):
                    p = f"{path}[{i}]"
                    if i >= len(a):
                        out.append({"path": p, "kind": "missing", "expected": val(e[i])})
                    elif i >= len(e):
                        out.append({"path": p, "kind": "unexpected", "actual": val(a[i])})
                    else:
                        walk(e[i], a[i], p, depth + 1, sensitive)
                return
            for k in list(dict.fromkeys([*e.keys(), *a.keys()])):
                p, sens = _path(path, k), sensitive or bool(SENSITIVE_KEY.search(str(k)))
                v2 = (lambda x: "[redacted]") if sens else show
                if k not in a:
                    out.append({"path": p, "kind": "missing", "expected": v2(e[k])})
                elif k not in e:
                    out.append({"path": p, "kind": "unexpected", "actual": v2(a[k])})
                else:
                    walk(e[k], a[k], p, depth + 1, sens)
        finally:
            active.discard(pair)

    walk(expected, actual, "$", 0, False)
    return out


def encode(payload: Mapping[str, Any]) -> str:
    body = {"v": 1, **{k: v for k, v in payload.items() if v is not None}}
    return f"{MARKER} {base64.urlsafe_b64encode(json.dumps(body, ensure_ascii=False).encode()).decode().rstrip('=')}"
