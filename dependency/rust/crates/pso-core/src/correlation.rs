//! Correlation ids and W3C trace context, with the rules shared by every runtime (`support/fixtures/contracts/conformance/http.json`).
//!
//! - An incoming correlation id of 8 to 64 characters from `[A-Za-z0-9._-]` is kept; anything else (or none) is replaced by a new UUID.
//! - An incoming valid `traceparent` is continued with a new span id; otherwise a new sampled trace starts.

use crate::ids::{RandomUnavailable, Uuid, random_hex};

/// The default header of the correlation id.
pub const CORRELATION_HEADER: &str = "X-Correlation-ID";

/// Whether `id` may be propagated as it is.
pub fn is_safe_correlation_id(id: &str) -> bool {
    (8..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

/// The correlation id of a request: the incoming one when it is safe, otherwise a new UUID.
///
/// # Errors
/// [`RandomUnavailable`] when a new id is needed and the random source fails.
pub fn accept_correlation_id(incoming: Option<&str>) -> Result<String, RandomUnavailable> {
    match incoming {
        Some(id) if is_safe_correlation_id(id) => Ok(id.to_owned()),
        _ => Uuid::new_v4().map(|u| u.to_string()),
    }
}

/// A parsed `traceparent` (version 00).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TraceParent {
    /// 32 lower-case hexadecimal digits, not all zero.
    pub trace_id: String,
    /// 16 lower-case hexadecimal digits, not all zero.
    pub span_id: String,
    /// The two-digit flags (`01` = sampled).
    pub flags: String,
}

impl TraceParent {
    /// Reads `version-traceid-spanid-flags`; version `ff`, all-zero ids and upper-case digits are refused, as the W3C rules say.
    pub fn parse(text: &str) -> Option<TraceParent> {
        let mut parts = text.split('-');
        let (version, trace, span, flags) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
        let hex = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        let zero = |s: &str| s.bytes().all(|b| b == b'0');
        let valid = parts.next().is_none()
            && hex(version, 2)
            && version != "ff"
            && hex(trace, 32)
            && !zero(trace)
            && hex(span, 16)
            && !zero(span)
            && hex(flags, 2);
        valid.then(|| TraceParent { trace_id: trace.to_owned(), span_id: span.to_owned(), flags: flags.to_owned() })
    }

    /// The header value.
    pub fn header(&self) -> String {
        format!("00-{}-{}-{}", self.trace_id, self.span_id, self.flags)
    }
}

/// The trace context of a request: the caller's trace with a new span id, or a new sampled trace.
///
/// # Errors
/// [`RandomUnavailable`] when the random source fails.
pub fn continue_trace(incoming: Option<&str>) -> Result<TraceParent, RandomUnavailable> {
    match incoming.and_then(TraceParent::parse) {
        Some(parent) => Ok(TraceParent { span_id: random_hex(8)?, ..parent }),
        None => Ok(TraceParent { trace_id: random_hex(16)?, span_id: random_hex(8)?, flags: "01".to_owned() }),
    }
}
