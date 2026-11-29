"""Canonical JSON: the exact bytes the TypeScript, Java, C# and PHP runtimes produce for the same value.

The rules are the ones of ECMAScript ``JSON.stringify`` (the reference implementation is TypeScript):

* no insignificant whitespace;
* strings escape only ``"``, ``\\`` and control characters below U+0020 (``\\b \\f \\n \\r \\t``, else ``\\u00xx``);
  everything else, including non-ASCII text, is written as UTF-8;
* numbers follow IEEE 754 double semantics and ``Number.prototype.toString`` formatting (``1.5``, ``100``, ``1e+21``, ``1e-7``);
  NaN and infinities are refused (JavaScript would silently write ``null``);
* object keys, where the caller asks for it, are sorted by UTF-16 code units (``Array.prototype.sort``).

Exact money values travel as strings (``"12.50"``) or integer minor units: a JSON number is a double in every runtime.
"""

from __future__ import annotations

import json
import math
from decimal import Decimal
from typing import Any

__all__ = ["dumps", "loads", "format_number", "utf16_key", "utf16_len"]

_ESC = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t"}


def utf16_key(s: str) -> list[int]:
    """Sort key equal to JavaScript's default string order (UTF-16 code units)."""
    b = s.encode("utf-16-be", "surrogatepass")
    return [int.from_bytes(b[i : i + 2], "big") for i in range(0, len(b), 2)]


def utf16_len(s: str) -> int:
    """``String.prototype.length``: astral characters count twice, as in TypeScript, Java and C#."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def _string(s: str) -> str:
    out = ['"']
    for ch in s:
        e = _ESC.get(ch)
        if e is not None:
            out.append(e)
        elif ord(ch) < 0x20 or 0xD800 <= ord(ch) <= 0xDFFF:
            out.append("\\u%04x" % ord(ch))
        else:
            out.append(ch)
    out.append('"')
    return "".join(out)


def format_number(v: int | float | Decimal) -> str:
    """``Number.prototype.toString`` of the double nearest to ``v``."""
    if isinstance(v, bool):
        raise TypeError("a boolean is not a number")
    if isinstance(v, int) and abs(v) <= 2**53:
        return str(v)  # exact in a double: the digits are the integer's own
    f = float(v)
    if math.isnan(f) or math.isinf(f):
        raise ValueError("NaN and infinite numbers cannot be represented in JSON")
    if f == 0:
        return "0"
    # repr gives the shortest digits that round-trip, which is what ECMAScript's Number::toString uses too
    sign_bit, digit_tuple, exponent = Decimal(repr(f)).as_tuple()
    sign = "-" if sign_bit else ""
    digits = "".join(map(str, digit_tuple)).lstrip("0")
    stripped = digits.rstrip("0")
    exponent = int(exponent) + (len(digits) - len(stripped))
    digits = stripped
    k = len(digits)
    n = k + exponent  # ECMAScript: value = digits * 10^(n - k)
    if k <= n <= 21:
        s = digits + "0" * (n - k)
    elif 0 < n <= 21:
        s = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        s = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        s = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + s


def _write(v: Any, sort_keys: bool, out: list[str]) -> None:
    if v is None:
        out.append("null")
    elif v is True:
        out.append("true")
    elif v is False:
        out.append("false")
    elif isinstance(v, str):
        out.append(_string(v))
    elif isinstance(v, (int, float, Decimal)):
        out.append(format_number(v))
    elif isinstance(v, dict):
        items = list(v.items())
        for k, _ in items:
            if not isinstance(k, str):
                raise TypeError("JSON object keys must be strings")
        if sort_keys:
            items.sort(key=lambda kv: utf16_key(kv[0]))
        out.append("{")
        first = True
        for k, x in items:
            if not first:
                out.append(",")
            first = False
            out.append(_string(k))
            out.append(":")
            _write(x, sort_keys, out)
        out.append("}")
    elif isinstance(v, (list, tuple)):
        out.append("[")
        for i, x in enumerate(v):
            if i:
                out.append(",")
            _write(x, sort_keys, out)
        out.append("]")
    else:
        raise TypeError(f"{type(v).__name__} is not JSON data (convert UUIDs, dates and decimals to strings first)")


def dumps(v: Any, *, sort_keys: bool = False) -> str:
    out: list[str] = []
    _write(v, sort_keys, out)
    return "".join(out)


def _no_proto(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    # the TypeScript parser drops "__proto__" members; doing the same keeps every runtime's view of a message identical
    return {k: v for k, v in pairs if k != "__proto__"}


def loads(raw: str | bytes) -> Any:
    """Plain JSON data only: no object hooks beyond dropping ``__proto__``, numbers as int / float (double)."""
    def bad_constant(name: str) -> Any:
        raise ValueError(f"{name} is not valid JSON")
    return json.loads(raw, object_pairs_hook=_no_proto, parse_constant=bad_constant)
