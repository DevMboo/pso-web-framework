"""The PSO cross-origin policy (PSO_CORS_ALLOWED_ORIGINS), the same in every runtime.

No origin is allowed unless listed; a listed origin is echoed back (never "*"), with the methods GET, POST, PUT, PATCH, DELETE and the
headers Authorization, Content-Type and the correlation header; credentials (cookies) are never allowed. A preflight is answered by
the framework integration before authentication, so a browser can ask; a refused one gets no CORS headers and the browser blocks the
real request.
"""

from __future__ import annotations

METHODS: tuple[str, ...] = ("GET", "POST", "PUT", "PATCH", "DELETE")


class Cors:
    def __init__(self, origins: tuple[str, ...] | list[str], correlation_header: str = "X-Correlation-ID") -> None:
        self.origins = tuple(origins)
        self.headers: tuple[str, ...] = tuple(dict.fromkeys(("Authorization", "Content-Type", correlation_header)))

    @property
    def enabled(self) -> bool:
        return bool(self.origins)

    @staticmethod
    def is_preflight(method: str, origin: str | None, request_method: str | None) -> bool:
        return method.upper() == "OPTIONS" and bool(origin) and bool(request_method)

    def allows(self, origin: str | None) -> bool:
        return origin is not None and origin in self.origins

    def preflight(self, origin: str | None, request_method: str, request_headers: str | None) -> dict[str, str]:
        """Headers for the answer to a preflight (204): empty when the origin, the method or a requested header is not allowed."""
        if not self.allows(origin) or request_method.upper() not in METHODS:
            return {}
        allowed = {h.lower() for h in self.headers}
        for h in (x.strip() for x in (request_headers or "").split(",")):
            if h and h.lower() not in allowed:
                return {}
        return {
            "Access-Control-Allow-Origin": str(origin),
            "Access-Control-Allow-Methods": ", ".join(METHODS),
            "Access-Control-Allow-Headers": ", ".join(self.headers),
            "Vary": "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
        }

    def actual(self, origin: str | None) -> dict[str, str]:
        """Headers for an actual cross-origin response: the origin is echoed only when it is listed."""
        return {"Access-Control-Allow-Origin": str(origin), "Vary": "Origin"} if self.allows(origin) else {}
