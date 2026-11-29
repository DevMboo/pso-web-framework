"""The payload schema language of PSO Dispatch: the closed JSON Schema subset the TypeScript and Java runtimes implement.

Keywords: type (string, number, integer, boolean, object, array, null, or a list), properties, required, additionalProperties
(boolean), enum, items, minimum, maximum, minLength, maxLength, minItems, maxItems, pattern (plus description and title). Anything
else is refused when the schema is loaded, so a contract can never silently rely on a keyword a runtime ignores. String lengths are
counted in UTF-16 code units, as in every other runtime.
"""

from __future__ import annotations

import re
from typing import Any, Literal

from .canonical import dumps, utf16_len

KEYWORDS = {"type", "properties", "required", "additionalProperties", "enum", "items", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "pattern", "description", "title"}
TYPES = {"string", "number", "integer", "boolean", "object", "array", "null"}
Compatibility = Literal["backward", "forward", "full", "none"]


def schema_problems(s: Any, path: str = "$") -> list[str]:
    if not isinstance(s, dict):
        return [f"{path}: a schema must be an object"]
    p = [f'{path}: unsupported keyword "{k}"' for k in s if k not in KEYWORDS]
    t = s.get("type")
    for x in ([] if t is None else t if isinstance(t, list) else [t]):
        if not isinstance(x, str) or x not in TYPES:
            p.append(f"{path}: unknown type {dumps(x)}")
    if "properties" in s:
        if not isinstance(s["properties"], dict):
            p.append(f"{path}.properties must be an object")
        else:
            for k, v in s["properties"].items():
                p.extend(schema_problems(v, f"{path}.{k}"))
    if "items" in s:
        p.extend(schema_problems(s["items"], f"{path}[]"))
    if "required" in s and (not isinstance(s["required"], list) or any(not isinstance(x, str) for x in s["required"])):
        p.append(f"{path}.required must be a list of names")
    if "pattern" in s:
        try:
            re.compile(str(s["pattern"]))
        except re.error:
            p.append(f"{path}.pattern is not a valid expression")
    return p


def type_of(v: Any) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, list):
        return "array"
    if isinstance(v, dict):
        return "object"
    if isinstance(v, int) or (isinstance(v, float) and v.is_integer()):
        return "integer"
    if isinstance(v, float):
        return "number"
    if isinstance(v, str):
        return "string"
    return type(v).__name__


def _same(a: Any, b: Any) -> bool:
    try:
        return dumps(a) == dumps(b)
    except (TypeError, ValueError):
        return False


def validate(s: dict[str, Any], value: Any, path: str = "$") -> list[str]:
    """The validation problems of ``value`` (empty when valid). Paths never include the offending values."""
    p: list[str] = []
    if "type" in s:
        ts = s["type"] if isinstance(s["type"], list) else [s["type"]]
        actual = type_of(value)
        if not any(t == actual or (t == "number" and actual == "integer") for t in ts):
            return [f"{path}: expected {'|'.join(ts)}, got {actual}"]
    if "enum" in s and not any(_same(x, value) for x in s["enum"]):
        p.append(f"{path}: not one of the allowed values")
    if isinstance(value, str):
        n = utf16_len(value)
        if "minLength" in s and n < s["minLength"]:
            p.append(f"{path}: shorter than {s['minLength']}")
        if "maxLength" in s and n > s["maxLength"]:
            p.append(f"{path}: longer than {s['maxLength']}")
        if "pattern" in s and not re.search(s["pattern"], value):
            p.append(f"{path}: does not match the required pattern")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in s and value < s["minimum"]:
            p.append(f"{path}: below {s['minimum']}")
        if "maximum" in s and value > s["maximum"]:
            p.append(f"{path}: above {s['maximum']}")
    if isinstance(value, list):
        if "minItems" in s and len(value) < s["minItems"]:
            p.append(f"{path}: fewer than {s['minItems']} items")
        if "maxItems" in s and len(value) > s["maxItems"]:
            p.append(f"{path}: more than {s['maxItems']} items")
        if "items" in s:
            for i, x in enumerate(value):
                p.extend(validate(s["items"], x, f"{path}[{i}]"))
    if isinstance(value, dict):
        for r in s.get("required", []):
            if r not in value:
                p.append(f"{path}.{r}: is required")
        props = s.get("properties", {})
        for k, v in value.items():
            if k in props:
                p.extend(validate(props[k], v, f"{path}.{k}"))
            elif s.get("additionalProperties") is False:
                p.append(f"{path}.{k}: is not allowed")
    return p


def _widen(t: Any) -> list[str]:
    return ["*"] if t is None else t if isinstance(t, list) else [t]


def _accepts(writer: list[str], reader: list[str]) -> bool:
    return "*" in reader or all(w in reader or (w == "integer" and "number" in reader) for w in writer)


def compatibility_problems(prev: dict[str, Any], nxt: dict[str, Any], mode: Compatibility) -> list[str]:
    """Structural compatibility of two schema versions (same rules as ``dispatch:lock`` in the CLI)."""
    if mode == "none":
        return []
    out: list[str] = []

    def check(writer: dict[str, Any], reader: dict[str, Any], label: str, path: str) -> None:
        if not _accepts(_widen(writer.get("type")), _widen(reader.get("type"))):
            out.append(f"{label}: {path} type {'|'.join(_widen(writer.get('type')))} is not accepted by {'|'.join(_widen(reader.get('type')))}")
        wr = set(writer.get("required", []))
        for r in reader.get("required", []):
            if r not in wr:
                out.append(f"{label}: {path}.{r} is required by the reader but not guaranteed by the writer")
        for k, ws in writer.get("properties", {}).items():
            rs = reader.get("properties", {}).get(k)
            if rs is not None:
                check(ws, rs, label, f"{path}.{k}")
            elif reader.get("additionalProperties") is False:
                out.append(f"{label}: {path}.{k} is written but the reader forbids unknown properties")
        if "enum" in writer and "enum" in reader and not all(any(_same(x, y) for y in reader["enum"]) for x in writer["enum"]):
            out.append(f"{label}: {path} enum has values the reader does not accept")
        if "items" in writer and "items" in reader:
            check(writer["items"], reader["items"], label, f"{path}[]")

    if mode in ("backward", "full"):
        check(prev, nxt, "backward", "$")
    if mode in ("forward", "full"):
        check(nxt, prev, "forward", "$")
    return out
