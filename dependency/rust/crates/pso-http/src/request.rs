//! The request a handler receives, and the conversion of its parts (path parameters, query values, JSON body) into types. A value that
//! does not convert is answered with the PSO validation problem naming it, never with a panic or a default.

use std::net::SocketAddr;

use pso_core::log::LogContext;
use pso_core::{Decimal, FieldProblem, Problem, Timestamp, Uuid};
use pso_json::{FromJson, Limits};

use crate::access::Principal;
use crate::head::Method;
use crate::headers::Headers;

/// A request, with what the PSO pipeline established about it.
#[derive(Clone, Debug)]
pub struct Request {
    pub(crate) method: Method,
    pub(crate) path: String,
    pub(crate) query: String,
    pub(crate) headers: Headers,
    pub(crate) body: Vec<u8>,
    pub(crate) remote: SocketAddr,
    pub(crate) params: crate::router::Params,
    pub(crate) route: Option<String>,
    pub(crate) correlation_id: String,
    pub(crate) trace_id: String,
    pub(crate) traceparent: String,
    pub(crate) span_id: String,
    pub(crate) trace_state: Option<String>,
    pub(crate) principal: Option<Principal>,
}

impl Request {
    /// A request built outside a server (tests of handlers).
    pub fn new(method: Method, target: &str, headers: Headers, body: Vec<u8>) -> Request {
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        Request {
            method,
            path: path.to_owned(),
            query: query.to_owned(),
            headers,
            body,
            remote: SocketAddr::from(([127, 0, 0, 1], 0)),
            params: Vec::new(),
            route: None,
            correlation_id: String::new(),
            trace_id: String::new(),
            traceparent: String::new(),
            span_id: String::new(),
            trace_state: None,
            principal: None,
        }
    }

    /// Sets the correlation id and the trace context, as a server would (tests of handlers).
    #[must_use]
    pub fn with_trace(mut self, correlation_id: &str, traceparent: &str) -> Request {
        correlation_id.clone_into(&mut self.correlation_id);
        traceparent.clone_into(&mut self.traceparent);
        if let Some(trace) = pso_core::correlation::TraceParent::parse(traceparent) {
            self.trace_id = trace.trace_id;
            self.span_id = trace.span_id;
        }
        self
    }

    /// Adds a path parameter (tests of handlers).
    #[must_use]
    pub fn with_param(mut self, name: &str, value: &str) -> Request {
        self.params.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Sets the caller (tests of handlers).
    #[must_use]
    pub fn with_principal(mut self, principal: Principal) -> Request {
        self.principal = Some(principal);
        self
    }

    /// The method.
    pub fn method(&self) -> &Method {
        &self.method
    }

    /// The path as received (percent-encoded), without the query.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// The route template that matched (`/products/{id}`).
    pub fn route(&self) -> Option<&str> {
        self.route.as_deref()
    }

    /// The header fields.
    pub fn headers(&self) -> &Headers {
        &self.headers
    }

    /// The first value of a header.
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name)
    }

    /// The raw body.
    pub fn body(&self) -> &[u8] {
        &self.body
    }

    /// The peer address of the connection.
    pub fn remote_addr(&self) -> SocketAddr {
        self.remote
    }

    /// The authenticated caller; `None` only on public routes.
    pub fn principal(&self) -> Option<&Principal> {
        self.principal.as_ref()
    }

    /// The correlation id of the request.
    pub fn correlation_id(&self) -> &str {
        &self.correlation_id
    }

    /// The W3C `traceparent` of this request's span (empty outside a server): what a call to another service carries, so that its
    /// span is a child of this one.
    pub fn traceparent(&self) -> &str {
        &self.traceparent
    }

    /// The W3C `tracestate` that came with the caller's trace, forwarded with it.
    pub fn trace_state(&self) -> Option<&str> {
        self.trace_state.as_deref()
    }

    /// The caller's bearer token (`Authorization: Bearer <token>`), to pass on explicitly to a service that expects it or to exchange
    /// with token exchange. `None` when the request has none.
    pub fn bearer_token(&self) -> Option<&str> {
        let (scheme, token) = self.headers.get("authorization")?.trim().split_once(' ')?;
        let token = token.trim();
        (scheme.eq_ignore_ascii_case("bearer") && !token.is_empty() && !token.contains(char::is_whitespace)).then_some(token)
    }

    /// The context to pass to log lines written while handling this request.
    pub fn log_context(&self) -> LogContext<'_> {
        fn some(s: &str) -> Option<&str> {
            (!s.is_empty()).then_some(s)
        }
        LogContext { correlation_id: some(&self.correlation_id), trace_id: some(&self.trace_id), span_id: some(&self.span_id) }
    }

    /// A path parameter, decoded.
    pub fn param(&self, name: &str) -> Option<&str> {
        self.params.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    /// A path parameter converted to `T`.
    ///
    /// # Errors
    /// The validation problem naming the parameter when it is absent or does not convert.
    pub fn param_as<T: Param>(&self, name: &str) -> Result<T, Problem> {
        let raw = self.param(name).ok_or_else(|| Problem::internal().detail("the route declares no such parameter"))?;
        T::parse_param(raw).map_err(|message| Problem::validation(vec![FieldProblem::new(name, message)]))
    }

    /// A query value, decoded (`+` is a space), the first when it is repeated.
    pub fn query(&self, name: &str) -> Option<String> {
        self.query_pairs().into_iter().find(|(n, _)| n == name).map(|(_, v)| v)
    }

    /// A query value converted to `T`; `None` when absent.
    ///
    /// # Errors
    /// The validation problem naming the value when it does not convert or is not valid UTF-8.
    pub fn query_as<T: Param>(&self, name: &str) -> Result<Option<T>, Problem> {
        let invalid = |message: String| Problem::validation(vec![FieldProblem::new(name, message)]);
        for pair in self.query.split('&').filter(|p| !p.is_empty()) {
            let (raw_name, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
            if decode_component(raw_name, true).as_deref() != Some(name) {
                continue;
            }
            let value = decode_component(raw_value, true).ok_or_else(|| invalid("is not valid percent-encoded UTF-8".to_owned()))?;
            return T::parse_param(&value).map(Some).map_err(invalid);
        }
        Ok(None)
    }

    /// Every query pair, decoded; pairs that do not decode are left out.
    pub fn query_pairs(&self) -> Vec<(String, String)> {
        self.query
            .split('&')
            .filter(|p| !p.is_empty())
            .filter_map(|pair| {
                let (n, v) = pair.split_once('=').unwrap_or((pair, ""));
                Some((decode_component(n, true)?, decode_component(v, true)?))
            })
            .collect()
    }

    /// The JSON body as `T`: `415` when the content type is not JSON, `400 Malformed JSON body` when it is not JSON, `400 Validation
    /// failed` (with the path of each wrong member) when it has the wrong shape.
    ///
    /// # Errors
    /// The problem to answer.
    pub fn json<T: FromJson>(&self) -> Result<T, Problem> {
        let json = self.header("content-type").is_some_and(|ct| {
            let media = ct.split(';').next().unwrap_or_default().trim();
            media.eq_ignore_ascii_case("application/json") || (media.len() > 5 && media[media.len() - 5..].eq_ignore_ascii_case("+json"))
        });
        if !json {
            return Err(Problem::named("unsupported_media_type"));
        }
        let value = pso_json::parse_bytes(&self.body, Limits::default()).map_err(|_| Problem::named("invalid_json"))?;
        T::from_json(&value).map_err(|e| {
            let field = e.path();
            let error =
                if field.is_empty() { FieldProblem { field: None, message: e.message() } } else { FieldProblem::new(field, e.message()) };
            Problem::validation(vec![error])
        })
    }
}

/// Percent-decodes a URI component; `plus_is_space` for query values. `None` when an escape is malformed or the result is not UTF-8.
pub fn decode_component(raw: &str, plus_is_space: bool) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                let hex = bytes.get(i + 1..i + 3)?;
                let text = std::str::from_utf8(hex).ok()?;
                out.push(u8::from_str_radix(text, 16).ok()?);
                i += 3;
            }
            b'+' if plus_is_space => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// A type a path parameter or query value converts to. The error is the message shown to the caller.
pub trait Param: Sized {
    /// Converts the decoded text.
    ///
    /// # Errors
    /// The message for the caller ("must be a whole number").
    fn parse_param(text: &str) -> Result<Self, String>;
}

impl Param for String {
    fn parse_param(text: &str) -> Result<String, String> {
        Ok(text.to_owned())
    }
}

impl Param for bool {
    fn parse_param(text: &str) -> Result<bool, String> {
        match text {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err("must be true or false".to_owned()),
        }
    }
}

macro_rules! integer_params {
    ($($t:ty),*) => {$(
        impl Param for $t {
            fn parse_param(text: &str) -> Result<$t, String> {
                let digits = text.strip_prefix('-').unwrap_or(text);
                if digits.is_empty() || digits.len() > 20 || !digits.bytes().all(|b| b.is_ascii_digit()) {
                    return Err("must be a whole number".to_owned());
                }
                text.parse().map_err(|_| format!("must be a whole number between {} and {}", <$t>::MIN, <$t>::MAX))
            }
        }
    )*};
}
integer_params!(i32, i64, u32, u64, usize);

impl Param for Uuid {
    fn parse_param(text: &str) -> Result<Uuid, String> {
        text.parse().map_err(|e: pso_core::ids::InvalidUuid| e.to_string())
    }
}

impl Param for Decimal {
    fn parse_param(text: &str) -> Result<Decimal, String> {
        text.parse().map_err(|e: pso_core::decimal::InvalidDecimal| e.to_string())
    }
}

impl Param for Timestamp {
    fn parse_param(text: &str) -> Result<Timestamp, String> {
        text.parse().map_err(|e: pso_core::time::InvalidTimestamp| e.to_string())
    }
}
