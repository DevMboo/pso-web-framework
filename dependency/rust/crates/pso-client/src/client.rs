//! [`ServiceClient`]: calls to the services declared with `PSO_UPSTREAM_<NAME>`, by name.
//!
//! ```ignore
//! let product: Product = ctx.services.get("inventory", "/products/1").caller(&req).send().await?.json()?;
//! ```
//!
//! - Only declared services are called; the path is relative to the service (it starts with `/`, it is sent after `_PREFIX`); a
//!   redirect is an answer like any other (not followed).
//! - The request carries `Accept: application/json`, the correlation id of the request being handled ([`Call::caller`]), the
//!   `traceparent` of the call's own client span (a child of the request's span; the retries of one call share it) with the caller's
//!   `tracestate`, and a bearer token only when one is given ([`Call::bearer`]) or the service's credentials (`_AUTH`,
//!   [`crate::tokens`]) supply it.
//! - The client span is named after the method, with `http.request.method`, `server.address` (the service name), `url.path` (no
//!   query) and `http.response.status_code`; a call that ends in an [`UpstreamError`] is an error span with `error.type` set to its
//!   kind. It is recorded only when the service exports traces ([`ServiceClient::with_tracer`]).
//! - An answer of `400` or more is an [`UpstreamError`] of its kind; an answer larger than 2 MiB is `upstream_response_too_large`.
//!   Connecting has 2 s and every read 5 s; retries ([`crate::resilience`]) stay within attempts × 7 s.
//! - Connections are kept for later calls (at most 8 per service, 15 s); a call that may not be retried only reuses one that has been
//!   idle under 2 s, so a connection the server has just closed is not where its only attempt goes.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime};

use pso_core::config::{Settings, UpstreamAuth, UpstreamSettings};
use pso_core::log::Logger;
use pso_core::trace::{SpanKind, Tracer};
use pso_http::Request;
use pso_json::{FromJson, Limits, Number, ToJson, Value};

use crate::connect::{ConnectFailure, Destination, Endpoint, IDLE_LIMIT};
use crate::error::{UpstreamError, UpstreamKind};
use crate::resilience::{
    CircuitBreaker, CircuitSnapshot, CircuitState, Permit, TRANSIENT_STATUS, backoff, parse_retry_after, retry_eligible,
};
use crate::tokens::ServiceTokens;
use crate::transport::{ExchangeFailure, exchange};
use crate::wire::{Head, encode_request};

/// The largest answer body read.
pub const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const READ_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a connection may have been idle to carry a call that is not retried.
const FRESH_IDLE: Duration = Duration::from_secs(2);
/// Headers the client writes itself: setting them would change how the request is framed or break the trace.
const RESERVED_HEADERS: [&str; 9] =
    ["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "traceparent", "tracestate"];
const LOGGER: &str = "pso.client";

/// An answer of the service (below `400`).
#[derive(Clone, Debug)]
pub struct Response {
    service: String,
    head: Head,
    body: Vec<u8>,
}

impl Response {
    /// The status.
    pub fn status(&self) -> u16 {
        self.head.status
    }

    /// A header (the first, by case-insensitive name).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.head.get(&name.to_ascii_lowercase())
    }

    /// The body.
    pub fn body(&self) -> &[u8] {
        &self.body
    }

    /// The body as a JSON value; `Null` when the answer has no body (a `204`).
    ///
    /// # Errors
    /// `bad_gateway` when the body is not JSON.
    pub fn value(&self) -> Result<Value, UpstreamError> {
        if self.body.is_empty() { Ok(Value::Null) } else { self.json() }
    }

    /// The body as `T`.
    ///
    /// # Errors
    /// `bad_gateway` when the body is not JSON of that shape (the service's answer cannot be used).
    pub fn json<T: FromJson>(&self) -> Result<T, UpstreamError> {
        let invalid = |what: &str| {
            UpstreamError::new(UpstreamKind::BadGateway, &self.service)
                .status(self.head.status)
                .detail(format!("the answer of {} is not {what}", self.service))
        };
        let value = pso_json::parse_bytes(&self.body, Limits::default()).map_err(|_| invalid("JSON"))?;
        T::from_json(&value).map_err(|_| invalid("of the expected shape"))
    }
}

struct Upstream {
    settings: UpstreamSettings,
    endpoint: Endpoint,
    breaker: Option<CircuitBreaker>,
    retries: AtomicU64,
}

struct Inner {
    upstreams: BTreeMap<String, Upstream>,
    tokens: Option<ServiceTokens>,
    logger: Arc<Logger>,
    correlation_header: String,
}

/// The client of the declared services; cheap to clone (one pool and one breaker per service, shared).
#[derive(Clone)]
pub struct ServiceClient {
    inner: Arc<Inner>,
    tracer: Tracer,
}

impl std::fmt::Debug for ServiceClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServiceClient").field("services", &self.inner.upstreams.keys().collect::<Vec<_>>()).finish_non_exhaustive()
    }
}

/// The outcome of one attempt.
struct Outcome {
    result: Result<Response, UpstreamError>,
    /// Counted by the circuit breaker as a failure.
    failure: bool,
    /// May be retried.
    transient: bool,
    retry_after: Option<String>,
}

impl Outcome {
    fn failed(error: UpstreamError, transient: bool) -> Outcome {
        Outcome { result: Err(error), failure: true, transient, retry_after: None }
    }
}

/// An attempt's leave from the breaker: given back unrecorded if the call is dropped mid-attempt (its probe slot is freed).
struct Leave<'a> {
    breaker: &'a CircuitBreaker,
    permit: Option<Permit>,
}

impl Leave<'_> {
    fn record(mut self, failure: bool) -> Option<CircuitState> {
        self.permit.take().and_then(|p| self.breaker.record(p, failure))
    }
}

impl Drop for Leave<'_> {
    fn drop(&mut self) {
        if let Some(p) = self.permit.take() {
            self.breaker.release(p);
        }
    }
}

impl ServiceClient {
    /// The client of `settings.upstreams` (and `settings.oauth` for service credentials); every TLS file is read now.
    ///
    /// # Errors
    /// A message naming the variable whose file cannot be used.
    pub fn new(settings: &Settings, logger: Arc<Logger>) -> Result<ServiceClient, String> {
        let tokens = settings.oauth.as_ref().map(ServiceTokens::new).transpose()?;
        let mut upstreams = BTreeMap::new();
        for (name, u) in &settings.upstreams {
            let setting = format!("PSO_UPSTREAM_{}", name.to_ascii_uppercase().replace('-', "_"));
            let identity = match (&u.cert_file, &u.key_file) {
                (Some(cert), Some(key)) => Some((cert.as_path(), key.as_path())),
                _ => None,
            };
            let endpoint = Endpoint::new(Destination {
                host: &u.host,
                port: u.port,
                tls: u.tls,
                ca_file: u.ca_file.as_deref(),
                client_identity: identity,
                setting: &setting,
                address_policy: None,
            })?;
            let breaker = u.resilience.circuit_breaker.then(|| CircuitBreaker::new(&u.resilience));
            upstreams.insert(name.clone(), Upstream { settings: u.clone(), endpoint, breaker, retries: AtomicU64::new(0) });
        }
        let inner = Inner { upstreams, tokens, logger, correlation_header: settings.correlation_header.clone() };
        Ok(ServiceClient { inner: Arc::new(inner), tracer: Tracer::off() })
    }

    /// The same client, its calls' spans made by `tracer`.
    #[must_use]
    pub fn with_tracer(self, tracer: Tracer) -> ServiceClient {
        ServiceClient { tracer, ..self }
    }

    /// The names of the declared services.
    pub fn services(&self) -> impl Iterator<Item = &str> {
        self.inner.upstreams.keys().map(String::as_str)
    }

    /// A call of `method` to `path` of `service`.
    pub fn request(&self, service: &str, method: &str, path: &str) -> Call<'_> {
        Call {
            client: self,
            service: service.to_owned(),
            method: method.to_ascii_uppercase(),
            path: path.to_owned(),
            query: Vec::new(),
            headers: Vec::new(),
            body: None,
            correlation_id: None,
            traceparent: None,
            trace_state: None,
            bearer: None,
        }
    }

    /// A `GET`.
    pub fn get(&self, service: &str, path: &str) -> Call<'_> {
        self.request(service, "GET", path)
    }

    /// A `POST`.
    pub fn post(&self, service: &str, path: &str) -> Call<'_> {
        self.request(service, "POST", path)
    }

    /// A `PUT`.
    pub fn put(&self, service: &str, path: &str) -> Call<'_> {
        self.request(service, "PUT", path)
    }

    /// A `PATCH`.
    pub fn patch(&self, service: &str, path: &str) -> Call<'_> {
        self.request(service, "PATCH", path)
    }

    /// A `DELETE`.
    pub fn delete(&self, service: &str, path: &str) -> Call<'_> {
        self.request(service, "DELETE", path)
    }

    /// The circuit of every service with a breaker: its state, failures in a row and openings.
    pub fn circuit_states(&self) -> BTreeMap<String, CircuitSnapshot> {
        self.inner.upstreams.iter().filter_map(|(name, u)| Some((name.clone(), u.breaker.as_ref()?.snapshot()))).collect()
    }

    /// The retries started per service since the client was made.
    pub fn retry_counts(&self) -> BTreeMap<String, u64> {
        self.inner.upstreams.iter().map(|(name, u)| (name.clone(), u.retries.load(Ordering::Relaxed))).collect()
    }

    /// The token client, when `PSO_OAUTH_*` is configured.
    pub fn service_tokens(&self) -> Option<&ServiceTokens> {
        self.inner.tokens.as_ref()
    }

    fn log_circuit(&self, service: &str, state: CircuitState) {
        let message = format!("circuit of upstream {service} {}", if state == CircuitState::HalfOpen { "half-open" } else { state.name() });
        let fields = [("upstream", Value::from(service)), ("circuit", Value::from(state.name()))];
        if state == CircuitState::Open {
            self.inner.logger.warn(LOGGER, &message, &fields);
        } else {
            self.inner.logger.info(LOGGER, &message, &fields);
        }
    }
}

/// Who a call is made for: the request or event being handled (its correlation id and trace travel with the call) and, for a
/// service that expects it, the token to send. The typed clients of `pso make:client` take one.
#[derive(Clone, Copy, Debug, Default)]
pub struct Caller<'a> {
    correlation_id: Option<&'a str>,
    traceparent: Option<&'a str>,
    trace_state: Option<&'a str>,
    bearer: Option<&'a str>,
}

impl<'a> Caller<'a> {
    /// A call made while handling `request`: its span is a child of the request's.
    pub fn request(request: &'a Request) -> Caller<'a> {
        let some = |s: &'a str| (!s.is_empty()).then_some(s);
        Caller {
            correlation_id: some(request.correlation_id()),
            traceparent: some(request.traceparent()),
            trace_state: request.trace_state(),
            bearer: None,
        }
    }

    /// A call made while handling something else that carries a trace (a Dispatch consumer: `ConsumeContext` gives these values).
    pub fn traced(correlation_id: &'a str, traceparent: &'a str, trace_state: Option<&'a str>) -> Caller<'a> {
        let some = |s: &'a str| (!s.is_empty()).then_some(s);
        Caller { correlation_id: some(correlation_id), traceparent: some(traceparent), trace_state, bearer: None }
    }

    /// A call made outside a request (a scheduled task): its span starts a new trace.
    pub fn background() -> Caller<'a> {
        Caller::default()
    }

    /// Also sends `token` (see [`Call::bearer`]).
    #[must_use]
    pub fn bearer(self, token: &'a str) -> Caller<'a> {
        Caller { bearer: Some(token), ..self }
    }
}

/// A value for one path segment: percent-encoded, so that `/`, `?` or `#` in it cannot change the path.
pub fn path_segment(value: &impl std::fmt::Display) -> String {
    query_encode(&value.to_string())
}

/// One call, built and then sent with [`Call::send`].
#[derive(Debug)]
#[must_use = "a call does nothing until it is sent"]
pub struct Call<'a> {
    client: &'a ServiceClient,
    service: String,
    method: String,
    path: String,
    query: Vec<(String, String)>,
    headers: Vec<(String, String)>,
    body: Option<(Vec<u8>, String)>,
    correlation_id: Option<String>,
    traceparent: Option<String>,
    trace_state: Option<String>,
    bearer: Option<String>,
}

/// Percent-encodes a query component (unreserved characters kept).
fn query_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}

fn valid_header_name(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn valid_header_value(value: &str) -> bool {
    value.bytes().all(|b| b == b'\t' || (b' '..=b'~').contains(&b) || b >= 0x80)
}

impl Call<'_> {
    /// Carries the correlation id and the trace of the request being handled.
    pub fn caller(self, request: &Request) -> Self {
        self.with(Caller::request(request))
    }

    /// Carries what [`Caller`] holds: the correlation id, the trace and the token.
    pub fn with(mut self, caller: Caller<'_>) -> Self {
        if let Some(id) = caller.correlation_id {
            self.correlation_id = Some(id.to_owned());
        }
        if let Some(tp) = caller.traceparent {
            self.traceparent = Some(tp.to_owned());
            self.trace_state = caller.trace_state.map(str::to_owned);
        }
        match caller.bearer {
            Some(token) => self.bearer(token),
            None => self,
        }
    }

    /// Sends `token` as the bearer: the caller's token for a service that expects it, or the subject of token exchange.
    pub fn bearer(mut self, token: &str) -> Self {
        self.bearer = Some(token.to_owned());
        self
    }

    /// Adds a query parameter (encoded here).
    pub fn query(mut self, name: &str, value: &str) -> Self {
        self.query.push((name.to_owned(), value.to_owned()));
        self
    }

    /// Adds a header (the client's own framing headers are refused when sent).
    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }

    /// The body: `value` as JSON.
    pub fn json<T: ToJson + ?Sized>(mut self, value: &T) -> Self {
        self.body = Some((pso_json::to_string(value).into_bytes(), "application/json".to_owned()));
        self
    }

    /// The body: `bytes` of `content_type`.
    pub fn body(mut self, bytes: Vec<u8>, content_type: &str) -> Self {
        self.body = Some((bytes, content_type.to_owned()));
        self
    }

    fn policy(&self, detail: impl Into<String>) -> UpstreamError {
        UpstreamError::new(UpstreamKind::Policy, &self.service).detail(detail)
    }

    fn has_header(&self, name: &str) -> bool {
        self.headers.iter().any(|(n, _)| n.eq_ignore_ascii_case(name))
    }

    /// Sends the call, with the retries and the circuit breaker of the service.
    ///
    /// # Errors
    /// [`UpstreamError`]: the service is not declared, the call breaks the client's policy, no answer was obtained, or the answer is an
    /// error.
    pub async fn send(self) -> Result<Response, UpstreamError> {
        let inner = &self.client.inner;
        let Some(up) = inner.upstreams.get(&self.service) else {
            let var = self.service.to_ascii_uppercase().replace('-', "_");
            return Err(UpstreamError::new(UpstreamKind::UnknownService, &self.service)
                .detail(format!("service \"{}\" is not configured (PSO_UPSTREAM_{var})", self.service)));
        };
        if !self.path.starts_with('/') || self.path.contains("://") {
            return Err(self.policy("the path must be relative to the service"));
        }
        if !self.path.bytes().all(|b| (b'!'..=b'~').contains(&b) && b != b'#') {
            return Err(self.policy("the path must be encoded (no spaces, control characters or fragment)"));
        }
        if !valid_header_name(&self.method) {
            return Err(self.policy("the method is not a valid HTTP method"));
        }
        for (name, value) in &self.headers {
            if !valid_header_name(name) || !valid_header_value(value) {
                return Err(self.policy(format!("the header {name:?} is not valid")));
            }
            if RESERVED_HEADERS.iter().any(|r| name.eq_ignore_ascii_case(r)) {
                return Err(self.policy(format!("the header {name} is set by the client")));
            }
        }
        if self.bearer.as_deref().is_some_and(|b| b.is_empty() || !b.bytes().all(|c| (b'!'..=b'~').contains(&c))) {
            return Err(self.policy("the bearer token is not valid"));
        }
        let bearer = self.bearer_for(up).await?;
        let mut span =
            self.client.tracer.start(self.method.as_str(), SpanKind::Client, self.traceparent.as_deref(), self.trace_state.as_deref());
        span.set("http.request.method", self.method.as_str());
        span.set("server.address", self.service.as_str());
        span.set("url.path", self.path.split('?').next().unwrap_or_default());
        let request = self.encode(up, bearer.as_deref(), &span.traceparent(), span.trace_state());
        let result = self.run(up, &request).await;
        match &result {
            Ok(response) => span.set("http.response.status_code", response.status()),
            Err(e) => {
                if let Some(status) = e.status {
                    span.set("http.response.status_code", status);
                }
                span.fail(e.kind.code());
            }
        }
        result
    }

    /// The token the call carries: the given one or, with `_AUTH`, the service token.
    async fn bearer_for(&self, up: &Upstream) -> Result<Option<String>, UpstreamError> {
        let s = &up.settings;
        if s.auth == UpstreamAuth::None {
            return Ok(self.bearer.clone());
        }
        let name = &self.service;
        let Some(tokens) = &self.client.inner.tokens else {
            return Err(self.policy(format!("{name} uses service credentials but PSO_OAUTH_TOKEN_URI is not configured")));
        };
        if self.has_header("authorization") {
            return Err(self.policy(format!("{name} uses service credentials: the Authorization header is set by them")));
        }
        match (s.auth, &self.bearer) {
            (UpstreamAuth::ClientCredentials, Some(_)) => {
                return Err(
                    self.policy(format!("{name} uses client-credentials: the caller's token is never sent to it (do not pass bearer)"))
                );
            }
            (UpstreamAuth::TokenExchange, None) => {
                return Err(self.policy(format!("{name} uses token-exchange: the caller's token (bearer) is required")));
            }
            _ => {}
        }
        match tokens.token_for(s, self.bearer.as_deref()).await {
            Ok(token) => Ok(Some(token)),
            Err(e) => {
                let mut fields = vec![("upstream", Value::from(name.as_str())), ("code", Value::from(e.code.as_str()))];
                if let Some(oauth) = &e.oauth_error {
                    fields.push(("oauthError", Value::from(oauth.as_str())));
                }
                self.client.inner.logger.warn(LOGGER, &format!("service token for upstream {name} unavailable"), &fields);
                Err(UpstreamError::new(UpstreamKind::Unavailable, name)
                    .detail(format!("the service token for {name} could not be obtained ({})", e.code)))
            }
        }
    }

    fn encode(&self, up: &Upstream, bearer: Option<&str>, traceparent: &str, trace_state: Option<&str>) -> Vec<u8> {
        let mut target = format!("{}{}", up.settings.prefix, self.path);
        for (i, (name, value)) in self.query.iter().enumerate() {
            let sep = if i == 0 && !self.path.contains('?') { '?' } else { '&' };
            target.push(sep);
            target.push_str(&query_encode(name));
            target.push('=');
            target.push_str(&query_encode(value));
        }
        let mut headers: Vec<(String, String)> = vec![("Accept".to_owned(), "application/json".to_owned())];
        if let Some(id) = &self.correlation_id {
            headers.push((self.client.inner.correlation_header.clone(), id.clone()));
        }
        headers.push(("traceparent".to_owned(), traceparent.to_owned()));
        if let Some(state) = trace_state {
            headers.push(("tracestate".to_owned(), state.to_owned()));
        }
        if let Some(token) = bearer {
            headers.push(("Authorization".to_owned(), format!("Bearer {token}")));
        }
        if let Some((_, content_type)) = &self.body {
            headers.push(("Content-Type".to_owned(), content_type.clone()));
        }
        for (name, _) in &self.headers {
            headers.retain(|(n, _)| !n.eq_ignore_ascii_case(name)); // the caller's value replaces the default
        }
        headers.extend(self.headers.iter().cloned());
        encode_request(&self.method, &target, &up.endpoint.authority(), &headers, self.body.as_ref().map(|(b, _)| b.as_slice()))
    }

    /// The retry loop and the circuit breaker.
    async fn run(&self, up: &Upstream, request: &[u8]) -> Result<Response, UpstreamError> {
        let cfg = &up.settings.resilience;
        let eligible = retry_eligible(&self.method, self.has_header("idempotency-key"), cfg);
        let attempts = if eligible { cfg.retry_max_attempts.max(1) } else { 1 };
        let deadline = Instant::now() + (CONNECT_TIMEOUT + READ_TIMEOUT) * attempts;
        let mut last: Option<Outcome> = None;
        for n in 1..=attempts {
            let leave = match &up.breaker {
                None => None,
                Some(breaker) => {
                    let (permit, changed) = breaker.acquire();
                    if let Some(state) = changed {
                        self.client.log_circuit(&self.service, state);
                    }
                    match permit {
                        Some(permit) => Some(Leave { breaker, permit: Some(permit) }),
                        None if last.is_some() => break, // the circuit opened during this call: the last failure is the answer
                        None => {
                            return Err(UpstreamError {
                                circuit_open: true,
                                retry_after: Some(breaker.retry_after_seconds()),
                                ..UpstreamError::new(UpstreamKind::Unavailable, &self.service)
                                    .detail(format!("the circuit of {} is open: the call was not sent", self.service))
                            });
                        }
                    }
                }
            };
            let outcome = self.attempt(up, request, eligible).await;
            if let Some(state) = leave.and_then(|l| l.record(outcome.failure)) {
                self.client.log_circuit(&self.service, state);
            }
            let wait = next_wait(n, attempts, &outcome, cfg, deadline);
            last = Some(outcome);
            let Some(wait) = wait else { break };
            up.retries.fetch_add(1, Ordering::Relaxed);
            self.client.inner.logger.log(
                pso_core::config::LogLevel::Debug,
                LOGGER,
                &format!("retrying upstream {} after attempt {n} in {:.3}s", self.service, wait.as_secs_f64()),
                None,
                &[
                    ("upstream", Value::from(self.service.as_str())),
                    ("attempt", Value::from(i64::from(n))),
                    ("waitSeconds", Number::from_f64((wait.as_secs_f64() * 1000.0).round() / 1000.0).map_or(Value::Null, Value::Number)),
                ],
            );
            tokio::time::sleep(wait).await;
        }
        match last {
            Some(outcome) => outcome.result,
            None => Err(UpstreamError::new(UpstreamKind::Unavailable, &self.service)),
        }
    }

    /// One attempt: on a kept connection when one may be used, else on a new one.
    async fn attempt(&self, up: &Upstream, request: &[u8], eligible: bool) -> Outcome {
        let head_request = self.method == "HEAD";
        if let Some(mut stream) = up.endpoint.take_live(if eligible { IDLE_LIMIT } else { FRESH_IDLE }).await {
            match exchange(&mut stream, request, head_request, MAX_RESPONSE_BYTES, READ_TIMEOUT).await {
                // the server closed the kept connection before reading: a new connection is tried, for a call that may be repeated
                Err(ExchangeFailure::Write | ExchangeFailure::Broken { silent: true, .. }) if eligible => up.endpoint.clear(),
                result => return self.outcome(up, stream, result),
            }
        }
        let stream = match up.endpoint.connect(CONNECT_TIMEOUT).await {
            Ok(stream) => stream,
            Err(failure) => {
                let (kind, transient) = match failure {
                    ConnectFailure::Timeout => (UpstreamKind::Timeout, true),
                    ConnectFailure::Tls => (UpstreamKind::Tls, false),
                    ConnectFailure::Dns | ConnectFailure::Unavailable | ConnectFailure::Blocked => (UpstreamKind::Unavailable, true),
                };
                return Outcome::failed(UpstreamError::new(kind, &self.service), transient);
            }
        };
        let mut stream = stream;
        let result = exchange(&mut stream, request, head_request, MAX_RESPONSE_BYTES, READ_TIMEOUT).await;
        self.outcome(up, stream, result)
    }

    fn outcome(
        &self,
        up: &Upstream,
        stream: pso_http::tls::ClientStream,
        result: Result<crate::transport::Answered, ExchangeFailure>,
    ) -> Outcome {
        let service = &self.service;
        let answer = match result {
            Ok(answer) => answer,
            Err(ExchangeFailure::TooLarge { status }) => {
                let failure = status.is_some_and(|s| s >= 500);
                let error = UpstreamError::new(UpstreamKind::ResponseTooLarge, service);
                let error = match status {
                    Some(s) => error.status(s),
                    None => error,
                };
                return Outcome { result: Err(error), failure, transient: false, retry_after: None };
            }
            Err(ExchangeFailure::Timeout { answered }) => {
                return Outcome::failed(UpstreamError::new(UpstreamKind::Timeout, service), !answered);
            }
            Err(f @ (ExchangeFailure::Write | ExchangeFailure::Broken { .. } | ExchangeFailure::Malformed { .. })) => {
                return Outcome::failed(UpstreamError::new(UpstreamKind::Unavailable, service), !f.answered());
            }
        };
        if answer.reusable {
            up.endpoint.put_idle(stream);
        }
        let status = answer.head.status;
        let Some(kind) = UpstreamKind::of_status(status) else {
            return Outcome {
                result: Ok(Response { service: service.clone(), head: answer.head, body: answer.body }),
                failure: false,
                transient: false,
                retry_after: None,
            };
        };
        let transient = TRANSIENT_STATUS.contains(&status);
        let retry_after = if transient { answer.head.get("retry-after").map(str::to_owned) } else { None };
        Outcome { result: Err(UpstreamError::new(kind, service).status(status)), failure: status >= 500, transient, retry_after }
    }
}

/// The wait before another attempt, or `None` when the call ends with `outcome`.
fn next_wait(
    attempts_made: u32,
    attempts: u32,
    outcome: &Outcome,
    cfg: &pso_core::config::Resilience,
    deadline: Instant,
) -> Option<Duration> {
    if outcome.result.is_ok() || !outcome.transient || attempts_made >= attempts {
        return None;
    }
    let wait =
        outcome.retry_after.as_deref().and_then(|v| parse_retry_after(v, SystemTime::now())).unwrap_or_else(|| backoff(attempts_made, cfg));
    (Instant::now() + wait <= deadline).then_some(wait)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_components_are_percent_encoded() {
        assert_eq!(query_encode("a b/é&=~"), "a%20b%2F%C3%A9%26%3D~");
    }

    #[test]
    fn header_names_and_values_are_checked() {
        assert!(valid_header_name("Idempotency-Key"));
        assert!(!valid_header_name("bad name"));
        assert!(!valid_header_name(""));
        assert!(valid_header_value("v\t1"));
        assert!(!valid_header_value("a\r\nInjected: 1"));
    }
}
