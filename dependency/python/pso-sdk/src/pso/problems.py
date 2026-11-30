"""The PSO error standard (RFC 9457 Problem Details), identical in every runtime.

Body members, in this order: type, title, status, detail, instance, code, correlationId, errors, error (the deprecated legacy code).
The catalog below is the PSO problem catalog shared by every runtime; the conformance tests compare them.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable
from urllib.parse import quote

CONTENT_TYPE = "application/problem+json"


@dataclass(frozen=True)
class Kind:
    legacy: str
    status: int
    code: str
    slug: str
    title: str
    detail: str


KINDS: tuple[Kind, ...] = (
    Kind("bad_request", 400, "PSO_HTTP_BAD_REQUEST", "http-bad-request", "Bad request", "The request could not be understood."),
    Kind("validation_failed", 400, "PSO_VALIDATION_FAILED", "validation-failed", "Validation failed", "The request is not valid; see the errors member."),
    Kind("invalid_json", 400, "PSO_HTTP_INVALID_JSON", "http-invalid-json", "Malformed JSON body", "The request body is not valid JSON."),
    Kind("malformed_multipart", 400, "PSO_HTTP_MALFORMED_MULTIPART", "http-malformed-multipart", "Malformed multipart body", "The multipart/form-data body is malformed."),
    Kind("request_aborted", 400, "PSO_HTTP_REQUEST_ABORTED", "http-request-aborted", "Request aborted", "The client closed the request before it was complete."),
    Kind("unauthorized", 401, "PSO_AUTH_UNAUTHORIZED", "auth-unauthorized", "Authentication required", "Valid credentials are required to access this resource."),
    Kind("forbidden", 403, "PSO_AUTH_FORBIDDEN", "auth-forbidden", "Access denied", "The authenticated caller is not allowed to perform this operation."),
    Kind("not_found", 404, "PSO_HTTP_NOT_FOUND", "http-not-found", "Resource not found", "No resource matches the request."),
    Kind("conflict", 409, "PSO_HTTP_CONFLICT", "http-conflict", "Conflict", "The request conflicts with the current state of the resource."),
    Kind("upstream_not_found", 404, "PSO_UPSTREAM_NOT_FOUND", "upstream-not-found", "Resource not found", "A resource this request depends on does not exist in an upstream service."),
    Kind("upstream_conflict", 409, "PSO_UPSTREAM_CONFLICT", "upstream-conflict", "Conflict", "An upstream service refused the operation because it conflicts with the current state of a resource."),
    Kind("payload_too_large", 413, "PSO_HTTP_PAYLOAD_TOO_LARGE", "http-payload-too-large", "Request body too large", "The request body exceeds the configured limit."),
    Kind("file_too_large", 413, "PSO_FILE_TOO_LARGE", "file-too-large", "File too large", "An uploaded file exceeds the allowed size."),
    Kind("method_not_allowed", 405, "PSO_HTTP_METHOD_NOT_ALLOWED", "http-method-not-allowed", "Method not allowed", "The HTTP method is not supported for this resource."),
    Kind("multipart_not_enabled", 415, "PSO_HTTP_MULTIPART_DISABLED", "http-multipart-disabled", "Multipart not enabled", "Multipart requests are not enabled for this service."),
    Kind("unsupported_media_type", 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE", "http-unsupported-media-type", "Unsupported media type", "The request content type is not supported; use application/json."),
    Kind("header_fields_too_large", 431, "PSO_HTTP_HEADERS_TOO_LARGE", "http-headers-too-large", "Request headers too large", "The request headers exceed the configured limit."),
    Kind("too_many_requests", 429, "PSO_RATE_LIMITED", "rate-limited", "Too many requests", "The rate limit was exceeded; retry after the interval given in Retry-After."),
    Kind("internal_error", 500, "PSO_INTERNAL_ERROR", "internal-error", "Internal error", "The server could not complete the request."),
    Kind("upstream_policy", 500, "PSO_UPSTREAM_POLICY", "upstream-policy", "Upstream call refused by policy", "The outbound call was refused by the destination policy; nothing was sent."),
    Kind("bad_gateway", 502, "PSO_UPSTREAM_BAD_GATEWAY", "upstream-bad-gateway", "Bad gateway", "An upstream service returned an invalid response."),
    Kind("upstream_rejected", 502, "PSO_UPSTREAM_REJECTED", "upstream-rejected", "Upstream rejected the request", "An upstream service refused a request this service made to complete the operation."),
    Kind("upstream_tls", 502, "PSO_UPSTREAM_TLS", "upstream-tls", "Upstream TLS failure", "The TLS connection to an upstream service could not be established or verified."),
    Kind("upstream_response_too_large", 502, "PSO_UPSTREAM_RESPONSE_TOO_LARGE", "upstream-response-too-large", "Upstream response too large", "An upstream service returned a response larger than the configured limit."),
    Kind("unknown_service", 502, "PSO_UPSTREAM_UNKNOWN_SERVICE", "upstream-unknown-service", "Upstream not configured", "The route refers to an upstream service that is not configured."),
    Kind("upstream_unavailable", 503, "PSO_UPSTREAM_UNAVAILABLE", "upstream-unavailable", "Upstream unavailable", "An upstream service could not be reached."),
    Kind("storage_unavailable", 503, "PSO_STORAGE_UNAVAILABLE", "storage-unavailable", "Storage unavailable", "The file storage backend could not complete the operation."),
    Kind("server_busy", 503, "PSO_SERVER_BUSY", "server-busy", "Server busy", "The server is at its concurrency limit; retry shortly."),
    Kind("rate_limit_unavailable", 503, "PSO_RATE_LIMIT_UNAVAILABLE", "rate-limit-unavailable", "Rate limiting unavailable", "The shared rate limit backend is unavailable and the policy is to refuse requests."),
    Kind("upstream_timeout", 504, "PSO_UPSTREAM_TIMEOUT", "upstream-timeout", "Upstream timeout", "An upstream service did not answer in time."),
)
BY_LEGACY: dict[str, Kind] = {k.legacy: k for k in KINDS}
# the kind a framework status maps to when nothing more specific is known (the first kind of each status)
BY_STATUS: dict[int, Kind] = {}
for _k in KINDS:
    BY_STATUS.setdefault(_k.status, _k)


@dataclass(frozen=True)
class FieldProblem:
    message: str
    field: str | None = None


def instance_of(path: str | None) -> str | None:
    """The request path without its query string, as a safe URI reference (at most 512 characters)."""
    if not path:
        return None
    p = path.split("?", 1)[0][:512]
    return quote(p, safe="/:@!$&'()*+,;=-._~%")


def problem_body(kind: str, *, correlation_id: str, instance: str | None = None, errors: Iterable[FieldProblem] | None = None,
                 detail: str | None = None, status_if_unknown: int = 500) -> dict[str, Any]:
    """The ordered problem body (a plain dict, serialized the same way by every runtime)."""
    k = BY_LEGACY.get(kind)
    body: dict[str, Any] = {}
    if k is not None:
        body.update(type=f"urn:pso:problem:{k.slug}", title=k.title, status=k.status, detail=detail if detail is not None else k.detail)
    else:
        body.update(type=f"urn:pso:problem:http-{status_if_unknown}", title=f"HTTP {status_if_unknown}", status=status_if_unknown, detail=detail if detail is not None else kind)
    inst = instance_of(instance)
    if inst is not None:
        body["instance"] = inst
    body["code"] = k.code if k is not None else f"PSO_HTTP_ERROR_{status_if_unknown}"
    body["correlationId"] = correlation_id
    errs = [e for e in (errors or [])]
    if errs:
        body["errors"] = [({"field": e.field} if e.field is not None else {}) | {"message": e.message} for e in errs]
    body["error"] = k.legacy if k is not None else kind
    return body


def kind_for_status(status: int) -> str:
    """The legacy kind of a plain HTTP status raised by a framework (404 -> not_found, 405 -> method_not_allowed, ...)."""
    k = BY_STATUS.get(status)
    return k.legacy if k is not None else ("internal_error" if status >= 500 else "bad_request")


class ProblemException(Exception):
    """Raise it anywhere in application code: the PSO integration answers with the problem body of ``kind``.

    ``detail`` is shown to the caller, so it must not contain internal information. ``conflict`` and ``not_found`` are the kinds an
    application raises most often.
    """

    def __init__(self, kind: str, detail: str | None = None, *, errors: Iterable[FieldProblem] | None = None, status: int | None = None) -> None:
        super().__init__(detail or kind)
        self.kind = kind
        self.detail = detail
        self.errors = list(errors or [])
        k = BY_LEGACY.get(kind)
        self.status = status if status is not None else (k.status if k else 500)
