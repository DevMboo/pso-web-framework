//! The PSO error standard: RFC 9457 Problem Details, identical in every runtime.
//!
//! Members are written in this order: `type, title, status, detail, instance, code, correlationId, errors, error` (the last one is the
//! deprecated legacy code). The catalog is the one in `support/fixtures/contracts/problem/catalog.json`; a test compares them.

use std::fmt::{self, Write as _};

use pso_json::{Map, Value};

/// The media type of a problem body.
pub const CONTENT_TYPE: &str = "application/problem+json";

/// One kind of problem in the shared catalog.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Kind {
    /// The deprecated code still written in the `error` member.
    pub legacy: &'static str,
    /// The HTTP status.
    pub status: u16,
    /// The stable PSO code (`PSO_HTTP_NOT_FOUND`).
    pub code: &'static str,
    /// The last part of the type URI (`urn:pso:problem:<slug>`).
    pub slug: &'static str,
    /// The short, constant summary.
    pub title: &'static str,
    /// The default explanation, used when the application gives none.
    pub detail: &'static str,
}

/// Every kind, in catalog order.
pub const KINDS: &[Kind] = &[
    Kind {
        legacy: "bad_request",
        status: 400,
        code: "PSO_HTTP_BAD_REQUEST",
        slug: "http-bad-request",
        title: "Bad request",
        detail: "The request could not be understood.",
    },
    Kind {
        legacy: "validation_failed",
        status: 400,
        code: "PSO_VALIDATION_FAILED",
        slug: "validation-failed",
        title: "Validation failed",
        detail: "The request is not valid; see the errors member.",
    },
    Kind {
        legacy: "invalid_json",
        status: 400,
        code: "PSO_HTTP_INVALID_JSON",
        slug: "http-invalid-json",
        title: "Malformed JSON body",
        detail: "The request body is not valid JSON.",
    },
    Kind {
        legacy: "malformed_multipart",
        status: 400,
        code: "PSO_HTTP_MALFORMED_MULTIPART",
        slug: "http-malformed-multipart",
        title: "Malformed multipart body",
        detail: "The multipart/form-data body is malformed.",
    },
    Kind {
        legacy: "request_aborted",
        status: 400,
        code: "PSO_HTTP_REQUEST_ABORTED",
        slug: "http-request-aborted",
        title: "Request aborted",
        detail: "The client closed the request before it was complete.",
    },
    Kind {
        legacy: "unauthorized",
        status: 401,
        code: "PSO_AUTH_UNAUTHORIZED",
        slug: "auth-unauthorized",
        title: "Authentication required",
        detail: "Valid credentials are required to access this resource.",
    },
    Kind {
        legacy: "forbidden",
        status: 403,
        code: "PSO_AUTH_FORBIDDEN",
        slug: "auth-forbidden",
        title: "Access denied",
        detail: "The authenticated caller is not allowed to perform this operation.",
    },
    Kind {
        legacy: "not_found",
        status: 404,
        code: "PSO_HTTP_NOT_FOUND",
        slug: "http-not-found",
        title: "Resource not found",
        detail: "No resource matches the request.",
    },
    Kind {
        legacy: "conflict",
        status: 409,
        code: "PSO_HTTP_CONFLICT",
        slug: "http-conflict",
        title: "Conflict",
        detail: "The request conflicts with the current state of the resource.",
    },
    Kind {
        legacy: "upstream_not_found",
        status: 404,
        code: "PSO_UPSTREAM_NOT_FOUND",
        slug: "upstream-not-found",
        title: "Resource not found",
        detail: "A resource this request depends on does not exist in an upstream service.",
    },
    Kind {
        legacy: "upstream_conflict",
        status: 409,
        code: "PSO_UPSTREAM_CONFLICT",
        slug: "upstream-conflict",
        title: "Conflict",
        detail: "An upstream service refused the operation because it conflicts with the current state of a resource.",
    },
    Kind {
        legacy: "payload_too_large",
        status: 413,
        code: "PSO_HTTP_PAYLOAD_TOO_LARGE",
        slug: "http-payload-too-large",
        title: "Request body too large",
        detail: "The request body exceeds the configured limit.",
    },
    Kind {
        legacy: "file_too_large",
        status: 413,
        code: "PSO_FILE_TOO_LARGE",
        slug: "file-too-large",
        title: "File too large",
        detail: "An uploaded file exceeds the allowed size.",
    },
    Kind {
        legacy: "method_not_allowed",
        status: 405,
        code: "PSO_HTTP_METHOD_NOT_ALLOWED",
        slug: "http-method-not-allowed",
        title: "Method not allowed",
        detail: "The HTTP method is not supported for this resource.",
    },
    Kind {
        legacy: "multipart_not_enabled",
        status: 415,
        code: "PSO_HTTP_MULTIPART_DISABLED",
        slug: "http-multipart-disabled",
        title: "Multipart not enabled",
        detail: "Multipart requests are not enabled for this service.",
    },
    Kind {
        legacy: "unsupported_media_type",
        status: 415,
        code: "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE",
        slug: "http-unsupported-media-type",
        title: "Unsupported media type",
        detail: "The request content type is not supported; use application/json.",
    },
    Kind {
        legacy: "header_fields_too_large",
        status: 431,
        code: "PSO_HTTP_HEADERS_TOO_LARGE",
        slug: "http-headers-too-large",
        title: "Request headers too large",
        detail: "The request headers exceed the configured limit.",
    },
    Kind {
        legacy: "too_many_requests",
        status: 429,
        code: "PSO_RATE_LIMITED",
        slug: "rate-limited",
        title: "Too many requests",
        detail: "The rate limit was exceeded; retry after the interval given in Retry-After.",
    },
    Kind {
        legacy: "internal_error",
        status: 500,
        code: "PSO_INTERNAL_ERROR",
        slug: "internal-error",
        title: "Internal error",
        detail: "The server could not complete the request.",
    },
    Kind {
        legacy: "upstream_policy",
        status: 500,
        code: "PSO_UPSTREAM_POLICY",
        slug: "upstream-policy",
        title: "Upstream call refused by policy",
        detail: "The outbound call was refused by the destination policy; nothing was sent.",
    },
    Kind {
        legacy: "bad_gateway",
        status: 502,
        code: "PSO_UPSTREAM_BAD_GATEWAY",
        slug: "upstream-bad-gateway",
        title: "Bad gateway",
        detail: "An upstream service returned an invalid response.",
    },
    Kind {
        legacy: "upstream_rejected",
        status: 502,
        code: "PSO_UPSTREAM_REJECTED",
        slug: "upstream-rejected",
        title: "Upstream rejected the request",
        detail: "An upstream service refused a request this service made to complete the operation.",
    },
    Kind {
        legacy: "upstream_tls",
        status: 502,
        code: "PSO_UPSTREAM_TLS",
        slug: "upstream-tls",
        title: "Upstream TLS failure",
        detail: "The TLS connection to an upstream service could not be established or verified.",
    },
    Kind {
        legacy: "upstream_response_too_large",
        status: 502,
        code: "PSO_UPSTREAM_RESPONSE_TOO_LARGE",
        slug: "upstream-response-too-large",
        title: "Upstream response too large",
        detail: "An upstream service returned a response larger than the configured limit.",
    },
    Kind {
        legacy: "unknown_service",
        status: 502,
        code: "PSO_UPSTREAM_UNKNOWN_SERVICE",
        slug: "upstream-unknown-service",
        title: "Upstream not configured",
        detail: "The route refers to an upstream service that is not configured.",
    },
    Kind {
        legacy: "upstream_unavailable",
        status: 503,
        code: "PSO_UPSTREAM_UNAVAILABLE",
        slug: "upstream-unavailable",
        title: "Upstream unavailable",
        detail: "An upstream service could not be reached.",
    },
    Kind {
        legacy: "storage_unavailable",
        status: 503,
        code: "PSO_STORAGE_UNAVAILABLE",
        slug: "storage-unavailable",
        title: "Storage unavailable",
        detail: "The file storage backend could not complete the operation.",
    },
    Kind {
        legacy: "server_busy",
        status: 503,
        code: "PSO_SERVER_BUSY",
        slug: "server-busy",
        title: "Server busy",
        detail: "The server is at its concurrency limit; retry shortly.",
    },
    Kind {
        legacy: "rate_limit_unavailable",
        status: 503,
        code: "PSO_RATE_LIMIT_UNAVAILABLE",
        slug: "rate-limit-unavailable",
        title: "Rate limiting unavailable",
        detail: "The shared rate limit backend is unavailable and the policy is to refuse requests.",
    },
    Kind {
        legacy: "upstream_timeout",
        status: 504,
        code: "PSO_UPSTREAM_TIMEOUT",
        slug: "upstream-timeout",
        title: "Upstream timeout",
        detail: "An upstream service did not answer in time.",
    },
];

impl Kind {
    /// The kind with this legacy code (`not_found`).
    pub fn by_legacy(legacy: &str) -> Option<&'static Kind> {
        KINDS.iter().find(|k| k.legacy == legacy)
    }

    /// The kind a plain HTTP status maps to when nothing more specific is known: the first kind of that status, otherwise
    /// `internal_error` for 5xx and `bad_request` for the rest.
    pub fn for_status(status: u16) -> &'static Kind {
        KINDS.iter().find(|k| k.status == status).unwrap_or_else(|| if status >= 500 { &KINDS[INTERNAL] } else { &KINDS[BAD_REQUEST] })
    }

    /// The type URI (`urn:pso:problem:http-not-found`).
    pub fn type_uri(&self) -> String {
        format!("urn:pso:problem:{}", self.slug)
    }
}

const BAD_REQUEST: usize = 0;
const INTERNAL: usize = 18;

/// A problem about one field of the request, listed in the `errors` member.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FieldProblem {
    /// The path of the field (`items[2].price`), when the problem is about one.
    pub field: Option<String>,
    /// What is wrong, safe to show to the caller.
    pub message: String,
}

impl FieldProblem {
    /// A problem about `field`.
    pub fn new(field: impl Into<String>, message: impl Into<String>) -> FieldProblem {
        FieldProblem { field: Some(field.into()), message: message.into() }
    }
}

/// A problem an application returns from a handler: the PSO integration answers with its body. `detail` is shown to the caller, so it
/// must not contain internal information.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Problem {
    kind: &'static Kind,
    detail: Option<String>,
    errors: Vec<FieldProblem>,
}

impl Problem {
    /// A problem of a catalog kind.
    pub fn of(kind: &'static Kind) -> Problem {
        Problem { kind, detail: None, errors: Vec::new() }
    }

    /// `404 Resource not found`.
    pub fn not_found() -> Problem {
        Problem::named("not_found")
    }

    /// `409 Conflict`.
    pub fn conflict() -> Problem {
        Problem::named("conflict")
    }

    /// `400 Bad request`.
    pub fn bad_request() -> Problem {
        Problem::named("bad_request")
    }

    /// `400 Validation failed`, listing each field problem.
    pub fn validation(errors: Vec<FieldProblem>) -> Problem {
        Problem { errors, ..Problem::named("validation_failed") }
    }

    /// `401 Authentication required`.
    pub fn unauthorized() -> Problem {
        Problem::named("unauthorized")
    }

    /// `403 Access denied`.
    pub fn forbidden() -> Problem {
        Problem::named("forbidden")
    }

    /// `500 Internal error`. The cause is logged by the caller, never shown.
    pub fn internal() -> Problem {
        Problem::named("internal_error")
    }

    /// The problem of a legacy code; an unknown code is an internal error (a programming mistake, not a client one).
    pub fn named(legacy: &str) -> Problem {
        Problem::of(Kind::by_legacy(legacy).unwrap_or(&KINDS[INTERNAL]))
    }

    /// Replaces the default explanation.
    #[must_use]
    pub fn detail(mut self, detail: impl Into<String>) -> Problem {
        self.detail = Some(detail.into());
        self
    }

    /// Adds a field problem.
    #[must_use]
    pub fn error(mut self, error: FieldProblem) -> Problem {
        self.errors.push(error);
        self
    }

    /// The kind.
    pub fn kind(&self) -> &'static Kind {
        self.kind
    }

    /// The HTTP status.
    pub fn status(&self) -> u16 {
        self.kind.status
    }

    /// The body, with the members in PSO order. `instance` is the request path; its query string is dropped.
    pub fn body(&self, correlation_id: &str, instance: Option<&str>) -> Value {
        let k = self.kind;
        let mut body = Map::with_capacity(9);
        body.insert("type", Value::String(k.type_uri()));
        body.insert("title", Value::from(k.title));
        body.insert("status", Value::from(i64::from(k.status)));
        body.insert("detail", Value::String(self.detail.clone().unwrap_or_else(|| k.detail.to_owned())));
        if let Some(instance) = instance.and_then(instance_of) {
            body.insert("instance", Value::String(instance));
        }
        body.insert("code", Value::from(k.code));
        body.insert("correlationId", Value::from(correlation_id));
        if !self.errors.is_empty() {
            let errors = self
                .errors
                .iter()
                .map(|e| {
                    let mut m = Map::with_capacity(2);
                    if let Some(field) = &e.field {
                        m.insert("field", Value::from(field.as_str()));
                    }
                    m.insert("message", Value::from(e.message.as_str()));
                    Value::Object(m)
                })
                .collect();
            body.insert("errors", Value::Array(errors));
        }
        body.insert("error", Value::from(k.legacy));
        Value::Object(body)
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}: {}", self.kind.status, self.kind.title, self.detail.as_deref().unwrap_or(self.kind.detail))
    }
}

impl std::error::Error for Problem {}

/// The request path without its query string, as a safe URI reference of at most 512 characters; `None` when empty.
pub fn instance_of(path: &str) -> Option<String> {
    let path = path.split('?').next().unwrap_or_default();
    if path.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(path.len());
    for c in path.chars().take(512) {
        if c.is_ascii_alphanumeric() || "/:@!$&'()*+,;=-._~%".contains(c) {
            out.push(c);
        } else {
            let mut buf = [0u8; 4];
            for byte in c.encode_utf8(&mut buf).bytes() {
                let _ = write!(out, "%{byte:02X}");
            }
        }
    }
    Some(out)
}
