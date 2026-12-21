//! The PSO cross-origin policy (`PSO_CORS_ALLOWED_ORIGINS`), the same in every runtime.
//!
//! No origin is allowed unless listed; a listed origin is echoed back (never `*`), with the methods GET, POST, PUT, PATCH, DELETE and the
//! headers Authorization, Content-Type and the correlation header; credentials are never allowed. A preflight is answered before
//! authentication; a refused one gets no CORS headers, and the browser blocks the real request.

/// The methods a cross-origin request may use.
pub const METHODS: [&str; 5] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

/// The policy.
#[derive(Clone, Debug, Default)]
pub struct Cors {
    origins: Vec<String>,
    headers: Vec<String>,
}

impl Cors {
    /// The policy for these origins.
    pub fn new(origins: &[String], correlation_header: &str) -> Cors {
        let mut headers = vec!["Authorization".to_owned(), "Content-Type".to_owned()];
        if !headers.iter().any(|h| h.eq_ignore_ascii_case(correlation_header)) {
            headers.push(correlation_header.to_owned());
        }
        Cors { origins: origins.to_vec(), headers }
    }

    /// Whether a request is a preflight: OPTIONS with an Origin and Access-Control-Request-Method.
    pub fn is_preflight(method: &str, origin: Option<&str>, request_method: Option<&str>) -> bool {
        method.eq_ignore_ascii_case("OPTIONS") && origin.is_some_and(|o| !o.is_empty()) && request_method.is_some_and(|m| !m.is_empty())
    }

    fn allows(&self, origin: Option<&str>) -> bool {
        origin.is_some_and(|o| self.origins.iter().any(|allowed| allowed == o))
    }

    /// The headers of the answer to a preflight (204): empty when the origin, the method or a requested header is not allowed.
    pub fn preflight(&self, origin: Option<&str>, request_method: &str, request_headers: Option<&str>) -> Vec<(&'static str, String)> {
        let Some(origin) = origin.filter(|_| self.allows(origin)) else { return Vec::new() };
        if !METHODS.iter().any(|m| m.eq_ignore_ascii_case(request_method)) {
            return Vec::new();
        }
        let requested = request_headers.unwrap_or_default().split(',').map(str::trim).filter(|h| !h.is_empty());
        for header in requested {
            if !self.headers.iter().any(|h| h.eq_ignore_ascii_case(header)) {
                return Vec::new();
            }
        }
        vec![
            ("Access-Control-Allow-Origin", origin.to_owned()),
            ("Access-Control-Allow-Methods", METHODS.join(", ")),
            ("Access-Control-Allow-Headers", self.headers.join(", ")),
            ("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers".to_owned()),
        ]
    }

    /// The headers of an actual cross-origin response: the origin is echoed only when it is listed.
    pub fn actual(&self, origin: Option<&str>) -> Vec<(&'static str, String)> {
        match origin {
            Some(o) if self.allows(origin) => vec![("Access-Control-Allow-Origin", o.to_owned()), ("Vary", "Origin".to_owned())],
            _ => Vec::new(),
        }
    }
}
