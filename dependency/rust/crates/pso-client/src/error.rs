//! Why a call to another service failed, as a kind of the shared problem catalog: a handler that returns it with `?` answers with the
//! problem every runtime answers with (`upstream_unavailable` is `503`, `upstream_not_found` is `404`, ...).

use std::fmt;

use pso_core::Problem;

/// What went wrong, named as the problem catalog names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UpstreamKind {
    /// No answer: the service could not be reached, the connection broke, its circuit is open, or no service token was obtained.
    Unavailable,
    /// No answer in time (or the service answered `504`).
    Timeout,
    /// The TLS connection could not be established or verified.
    Tls,
    /// The service answered `404`.
    NotFound,
    /// The service answered `409`.
    Conflict,
    /// The service refused the request (another `4xx`).
    Rejected,
    /// The service answered with a server error, or with something that is not a valid answer.
    BadGateway,
    /// The answer was larger than the limit.
    ResponseTooLarge,
    /// The call breaks a rule of the client (a path that is not relative, a header PSO sets itself, the credentials policy).
    Policy,
    /// The service is not configured (`PSO_UPSTREAM_<NAME>`).
    UnknownService,
}

impl UpstreamKind {
    /// The legacy code of the problem catalog (`upstream_unavailable`), the `kind` of the other runtimes.
    pub fn code(self) -> &'static str {
        match self {
            UpstreamKind::Unavailable => "upstream_unavailable",
            UpstreamKind::Timeout => "upstream_timeout",
            UpstreamKind::Tls => "upstream_tls",
            UpstreamKind::NotFound => "upstream_not_found",
            UpstreamKind::Conflict => "upstream_conflict",
            UpstreamKind::Rejected => "upstream_rejected",
            UpstreamKind::BadGateway => "bad_gateway",
            UpstreamKind::ResponseTooLarge => "upstream_response_too_large",
            UpstreamKind::Policy => "upstream_policy",
            UpstreamKind::UnknownService => "unknown_service",
        }
    }

    /// The kind of an answer with an error status (`None` below 400).
    pub fn of_status(status: u16) -> Option<UpstreamKind> {
        Some(match status {
            0..400 => return None,
            404 => UpstreamKind::NotFound,
            409 => UpstreamKind::Conflict,
            503 => UpstreamKind::Unavailable,
            504 => UpstreamKind::Timeout,
            400..500 => UpstreamKind::Rejected,
            _ => UpstreamKind::BadGateway,
        })
    }
}

/// A failed call. Its message names the service and the kind, never a token, a body or a header value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpstreamError {
    /// What went wrong.
    pub kind: UpstreamKind,
    /// The service called.
    pub service: String,
    /// The status of the answer, when there was one.
    pub status: Option<u16>,
    /// A short explanation for the logs.
    pub detail: Option<String>,
    /// Whether the call failed at once because the service's circuit is open (nothing was sent).
    pub circuit_open: bool,
    /// With an open circuit: the seconds until a call is tried again.
    pub retry_after: Option<u64>,
}

impl UpstreamError {
    /// A failure of `kind` calling `service`.
    pub fn new(kind: UpstreamKind, service: &str) -> UpstreamError {
        UpstreamError { kind, service: service.to_owned(), status: None, detail: None, circuit_open: false, retry_after: None }
    }

    /// With an explanation.
    #[must_use]
    pub fn detail(mut self, detail: impl Into<String>) -> UpstreamError {
        self.detail = Some(detail.into());
        self
    }

    /// With the status of the answer.
    #[must_use]
    pub fn status(mut self, status: u16) -> UpstreamError {
        self.status = Some(status);
        self
    }
}

impl fmt::Display for UpstreamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.detail {
            Some(detail) => f.write_str(detail),
            None => write!(f, "{} ({})", self.kind.code(), self.service),
        }
    }
}

impl std::error::Error for UpstreamError {}

impl From<UpstreamError> for Problem {
    /// The problem of the catalog for the kind; the detail stays the catalog's (an upstream's own explanation is not passed on).
    fn from(e: UpstreamError) -> Problem {
        Problem::named(e.kind.code())
    }
}
