//! The PSO request pipeline, in a fixed order shared with the other runtimes:
//!
//! 1. correlation id and trace context: the request's server span, a child of the caller's `traceparent` (the health and metrics
//!    endpoints get ids but no recorded span);
//! 2. CORS preflight (answered before authentication: a preflight carries no token);
//! 3. the health and metrics endpoints (`/health/live`, `/health/ready`, `/metrics`: public, never limited, outside the prefix);
//! 4. draining: during shutdown new requests get `503 Server busy`;
//! 5. a declared body larger than the limit: `413`, before anything is read;
//! 6. rate limit per client: `429` with `Retry-After`;
//! 7. route and access: the route's rule is decided before the body is read (`401` with a challenge, `403`); a path that matches no
//!    route is `401` for an anonymous caller (who learns nothing about the routes) and `404` / `405` for an authenticated one;
//! 8. the body, within the limit;
//! 9. the handler, isolated: a panic becomes `500` and is logged, never a dropped connection;
//! 10. every answer gets the correlation id, the security headers and, for a listed origin, CORS; then the metrics and the access log.

use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use pso_core::Settings;
use pso_core::correlation::accept_correlation_id;
use pso_core::log::{LogContext, Logger};
use pso_core::metrics::Metrics;
use pso_core::problem::{CONTENT_TYPE, Problem};
use pso_core::time::Timestamp;
use pso_core::trace::{SpanKind, Tracer};
use pso_json::{Map, Value};

use crate::access::{Access, Authenticator, BoxFuture, Principal, RejectAll};
use crate::body::BodyError;
use crate::cors::Cors;
use crate::head::{Head, Method};
use crate::ratelimit::{Cidr, RatePolicy, TokenBuckets, client_address};
use crate::request::Request;
use crate::response::Response;
use crate::router::{Match, Router, Routes};

/// The headers every answer carries unless the handler set them.
pub const SECURITY_HEADERS: [(&str, &str); 4] =
    [("x-content-type-options", "nosniff"), ("referrer-policy", "no-referrer"), ("x-frame-options", "DENY"), ("cache-control", "no-store")];

/// The paths of the health and metrics endpoints.
pub const UNLIMITED: [&str; 3] = ["/health/live", "/health/ready", "/metrics"];

/// Where the pipeline reads the request body from (the connection, or a buffer in tests).
pub trait BodySource: Send {
    /// The whole body, at most `limit` bytes.
    fn read(&mut self, limit: u64) -> BoxFuture<'_, Result<Vec<u8>, BodyError>>;
}

impl BodySource for Vec<u8> {
    fn read(&mut self, limit: u64) -> BoxFuture<'_, Result<Vec<u8>, BodyError>> {
        let body = std::mem::take(self);
        Box::pin(async move { if u64::try_from(body.len()).unwrap_or(u64::MAX) > limit { Err(BodyError::TooLarge) } else { Ok(body) } })
    }
}

/// A readiness check: `(up, detail)`.
pub trait ReadinessCheck: Send + Sync {
    /// Runs the check.
    fn check(&self) -> BoxFuture<'_, (bool, String)>;
}

/// Series a component adds to `/metrics` (Dispatch, for one): complete lines of the Prometheus text format.
pub trait MetricsSource: Send + Sync {
    /// The lines, each ending with a line feed.
    fn render(&self) -> String;
}

/// A service: its state, its routes and the PSO pipeline around them.
pub struct App<S> {
    state: Arc<S>,
    routes: Routes<S>,
    settings: Arc<Settings>,
    logger: Arc<Logger>,
    metrics: Arc<Metrics>,
    authenticator: Arc<dyn Authenticator>,
    cors: Cors,
    buckets: TokenBuckets,
    policy: RatePolicy,
    trusted: Vec<Cidr>,
    checks: Vec<(String, Arc<dyn ReadinessCheck>)>,
    sources: Vec<Arc<dyn MetricsSource>>,
    tracer: Tracer,
    draining: AtomicBool,
}

/// Builds an [`App`].
pub struct AppBuilder<S> {
    state: Arc<S>,
    settings: Arc<Settings>,
    router: Router<S>,
    logger: Option<Arc<Logger>>,
    metrics: Option<Arc<Metrics>>,
    authenticator: Arc<dyn Authenticator>,
    checks: Vec<(String, Arc<dyn ReadinessCheck>)>,
    sources: Vec<Arc<dyn MetricsSource>>,
    tracer: Tracer,
}

impl<S: Send + Sync + 'static> AppBuilder<S> {
    /// The routes.
    #[must_use]
    pub fn routes(mut self, router: Router<S>) -> AppBuilder<S> {
        self.router = self.router.merge(router);
        self
    }

    /// Token validation (without one, every token is refused).
    #[must_use]
    pub fn authenticator(mut self, authenticator: Arc<dyn Authenticator>) -> AppBuilder<S> {
        self.authenticator = authenticator;
        self
    }

    /// The logger (default: standard output with the configured level and format).
    #[must_use]
    pub fn logger(mut self, logger: Arc<Logger>) -> AppBuilder<S> {
        self.logger = Some(logger);
        self
    }

    /// The metrics (default: new ones).
    #[must_use]
    pub fn metrics(mut self, metrics: Arc<Metrics>) -> AppBuilder<S> {
        self.metrics = Some(metrics);
        self
    }

    /// A readiness check reported by `/health/ready`.
    #[must_use]
    pub fn check(mut self, name: &str, check: Arc<dyn ReadinessCheck>) -> AppBuilder<S> {
        self.checks.push((name.to_owned(), check));
        self.checks.sort_by(|a, b| a.0.cmp(&b.0));
        self
    }

    /// Series added to `/metrics`.
    #[must_use]
    pub fn metrics_source(mut self, source: Arc<dyn MetricsSource>) -> AppBuilder<S> {
        self.sources.push(source);
        self
    }

    /// The tracer of the server spans (default: spans that propagate but are not recorded).
    #[must_use]
    pub fn tracer(mut self, tracer: Tracer) -> AppBuilder<S> {
        self.tracer = tracer;
        self
    }

    /// Checks the routes and builds the service.
    ///
    /// # Errors
    /// Every problem of the route table.
    pub fn build(self) -> Result<App<S>, Vec<String>> {
        let s = &self.settings;
        let routes = self.router.build(&s.prefix)?;
        let mut problems = Vec::new();
        let trusted: Vec<Cidr> = s
            .rate_limit
            .trusted_proxies
            .iter()
            .filter_map(|t| {
                let parsed = Cidr::parse(t);
                if parsed.is_none() {
                    problems.push(format!("PSO_RATE_LIMIT_TRUSTED_PROXIES: \"{t}\" is not an address or CIDR range"));
                }
                parsed
            })
            .collect();
        if !problems.is_empty() {
            return Err(problems);
        }
        let logger = self.logger.unwrap_or_else(|| Arc::new(Logger::stdout(&s.service, s.log_level, s.log_format)));
        let metrics = self.metrics.unwrap_or_else(|| Arc::new(Metrics::new(&s.service)));
        let rl = &s.rate_limit;
        Ok(App {
            cors: Cors::new(&s.cors_origins, &s.correlation_header),
            policy: RatePolicy { limit: rl.limit, window_seconds: rl.window_seconds, burst: rl.burst },
            buckets: TokenBuckets::new(10_000),
            trusted,
            routes,
            state: self.state,
            settings: self.settings,
            logger,
            metrics,
            authenticator: self.authenticator,
            checks: self.checks,
            sources: self.sources,
            tracer: self.tracer,
            draining: AtomicBool::new(false),
        })
    }
}

/// What the pipeline decided, before the common headers are added.
struct Outcome {
    response: Response,
    route: Option<String>,
}

impl<S: Send + Sync + 'static> App<S> {
    /// A builder for a service with `state` and `settings`.
    pub fn builder(state: Arc<S>, settings: Arc<Settings>) -> AppBuilder<S> {
        AppBuilder {
            state,
            settings,
            router: Router::new(),
            logger: None,
            metrics: None,
            authenticator: Arc::new(RejectAll),
            checks: Vec::new(),
            sources: Vec::new(),
            tracer: Tracer::off(),
        }
    }

    /// The settings.
    pub fn settings(&self) -> &Settings {
        &self.settings
    }

    /// The logger.
    pub fn logger(&self) -> &Arc<Logger> {
        &self.logger
    }

    /// The routes, most specific first (for route listings).
    pub fn routes(&self) -> &Routes<S> {
        &self.routes
    }

    /// Starts draining: new requests are answered `503` while those in flight finish.
    pub fn drain(&self) {
        self.draining.store(true, Ordering::SeqCst);
    }

    /// Whether the service is draining.
    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::SeqCst)
    }

    /// Answers one request.
    pub async fn respond(&self, head: &Head, remote: SocketAddr, body: &mut dyn BodySource) -> Response {
        let started = Instant::now();
        let correlation_id =
            accept_correlation_id(head.headers.get(&self.settings.correlation_header)).unwrap_or_else(|_| new_correlation_id());
        let (path, query) = head.target.split_once('?').unwrap_or((head.target.as_str(), ""));
        let method = head.method.as_str();
        // the health and metrics endpoints are not traced (polled every few seconds, they would drown the traces)
        let tracer = if UNLIMITED.contains(&path) { &Tracer::off() } else { &self.tracer };
        let mut span = tracer.start(method, SpanKind::Server, head.headers.get("traceparent"), head.headers.get("tracestate"));
        span.set("http.request.method", method);
        span.set("url.path", path);
        let origin = head.headers.get("origin");
        let traceparent = span.traceparent();
        let context = Ctx {
            correlation_id: &correlation_id,
            trace_id: span.trace_id(),
            span_id: span.span_id(),
            traceparent: &traceparent,
            trace_state: span.trace_state(),
            path,
            query,
            remote,
        };
        let Outcome { mut response, route } = self.decide(head, &context, body).await;

        let headers = &mut response.headers;
        headers.remove("server");
        headers.set(&self.settings.correlation_header, correlation_id.as_str());
        for (name, value) in SECURITY_HEADERS {
            headers.set_default(name, value);
        }
        if !Cors::is_preflight(head.method.as_str(), origin, head.headers.get("access-control-request-method")) {
            for (name, value) in self.cors.actual(origin) {
                headers.set(name, value);
            }
        }

        let elapsed = started.elapsed();
        let status = response.status.to_string();
        if let Some(template) = &route {
            span.set("http.route", template.as_str());
            span.rename(format!("{method} {template}"));
        }
        span.set("http.response.status_code", response.status);
        if response.status >= 500 {
            span.fail(&status);
        }
        let template = route.unwrap_or_else(|| if response.status == 404 { "(unmatched)".to_owned() } else { path.to_owned() });
        self.metrics.inc("pso_http_requests_total", 1.0, &[("method", method), ("route", &template), ("status", &status)]);
        self.metrics.observe("pso_http_request_duration_seconds", elapsed.as_secs_f64(), &[("method", method), ("route", &template)]);
        if !UNLIMITED.contains(&path) {
            let log = LogContext { correlation_id: Some(&correlation_id), trace_id: Some(span.trace_id()), span_id: Some(span.span_id()) };
            let duration_ms = (elapsed.as_secs_f64() * 10_000.0).round() / 10.0;
            self.logger.log(
                pso_core::config::LogLevel::Info,
                "pso.access",
                "request",
                Some(&log),
                &[
                    ("method", Value::from(method)),
                    ("path", Value::from(path)),
                    ("status", Value::from(i64::from(response.status))),
                    ("durationMs", pso_json::ToJson::to_json(&duration_ms)),
                ],
            );
        }
        response
    }

    async fn decide(&self, head: &Head, ctx: &Ctx<'_>, body: &mut dyn BodySource) -> Outcome {
        if let Some(outcome) = self.screen(head, ctx).await {
            return outcome;
        }
        self.dispatch(head, ctx, body).await
    }

    /// The steps before routing: preflight, health, draining, declared size, rate limit.
    async fn screen(&self, head: &Head, ctx: &Ctx<'_>) -> Option<Outcome> {
        let h = &head.headers;
        let origin = h.get("origin");
        if Cors::is_preflight(head.method.as_str(), origin, h.get("access-control-request-method")) {
            let mut response = Response::no_content();
            let allowed = self.cors.preflight(
                origin,
                h.get("access-control-request-method").unwrap_or_default(),
                h.get("access-control-request-headers"),
            );
            for (name, value) in allowed {
                response.headers.set(name, value);
            }
            return Some(Outcome { response, route: None });
        }
        if UNLIMITED.contains(&ctx.path) && matches!(head.method, Method::Get | Method::Head) {
            return Some(Outcome { response: self.health(ctx.path).await, route: Some(ctx.path.to_owned()) });
        }
        if self.is_draining() {
            let response = problem_response(&Problem::named("server_busy"), ctx).header("retry-after", "1").header("connection", "close");
            return Some(Outcome { response, route: None });
        }
        if let crate::head::Framing::Length(n) = head.framing
            && n > u64::try_from(self.settings.max_body_bytes).unwrap_or(u64::MAX)
        {
            return Some(Outcome {
                response: problem_response(&Problem::named("payload_too_large"), ctx).header("connection", "close"),
                route: None,
            });
        }
        if self.settings.rate_limit.enabled {
            let forwarded: Vec<&str> = h.get_all("x-forwarded-for").collect();
            let client = client_address(ctx.remote.ip(), &forwarded, &self.trusted);
            let decision = self.buckets.check(&format!("ip:{client}"), self.policy);
            if !decision.allowed {
                let response = problem_response(&Problem::named("too_many_requests"), ctx)
                    .header("retry-after", &decision.retry_after.max(1).to_string())
                    .header("ratelimit-limit", &decision.limit.to_string());
                return Some(Outcome { response, route: None });
            }
        }
        None
    }

    /// Routing, access, body and handler.
    async fn dispatch(&self, head: &Head, ctx: &Ctx<'_>, body: &mut dyn BodySource) -> Outcome {
        let h = &head.headers;
        let (route, params) = match self.routes.find(&head.method, ctx.path) {
            Match::Found(route, params) => (route, params),
            Match::BadParameter => return Outcome { response: problem_response(&Problem::bad_request(), ctx), route: None },
            unmatched => {
                // deny by default: an anonymous caller learns nothing about the routes
                if let Err(failure) = self.authenticator.authenticate(h).await {
                    let response = problem_response(&Problem::unauthorized(), ctx).header("www-authenticate", failure.challenge());
                    return Outcome { response, route: None };
                }
                let response = match unmatched {
                    Match::MethodNotAllowed(allow) => {
                        problem_response(&Problem::named("method_not_allowed"), ctx).header("allow", &allow.join(", "))
                    }
                    _ => problem_response(&Problem::not_found(), ctx),
                };
                return Outcome { response, route: None };
            }
        };
        let template = Some(route.template().to_owned());
        let principal: Option<Principal> = match route.access() {
            Access::Public => None,
            Access::Authenticated(requirement) => match self.authenticator.authenticate(h).await {
                Err(failure) => {
                    let response = problem_response(&Problem::unauthorized(), ctx).header("www-authenticate", failure.challenge());
                    return Outcome { response, route: template };
                }
                Ok(p) if !requirement.allows(&p) => {
                    return Outcome { response: problem_response(&Problem::forbidden(), ctx), route: template };
                }
                Ok(p) => Some(p),
            },
        };
        let limit = u64::try_from(self.settings.max_body_bytes).unwrap_or(u64::MAX);
        let bytes = match body.read(limit).await {
            Ok(bytes) => bytes,
            Err(BodyError::TooLarge) => {
                return Outcome {
                    response: problem_response(&Problem::named("payload_too_large"), ctx).header("connection", "close"),
                    route: template,
                };
            }
            Err(BodyError::Malformed(_)) => {
                return Outcome { response: problem_response(&Problem::bad_request(), ctx).header("connection", "close"), route: template };
            }
        };
        let request = Request {
            method: head.method.clone(),
            path: ctx.path.to_owned(),
            query: ctx.query.to_owned(),
            headers: head.headers.clone(),
            body: bytes,
            remote: ctx.remote,
            params,
            route: template.clone(),
            correlation_id: ctx.correlation_id.to_owned(),
            trace_id: ctx.trace_id.to_owned(),
            traceparent: ctx.traceparent.to_owned(),
            span_id: ctx.span_id.to_owned(),
            trace_state: ctx.trace_state.map(str::to_owned),
            principal,
        };
        let handler = route.handler();
        let state = Arc::clone(&self.state);
        let response = match tokio::spawn(async move { handler.call(state, request).await }).await {
            Ok(Ok(response)) => response,
            Ok(Err(problem)) => problem_response(&problem, ctx),
            Err(join) => {
                let log = LogContext { correlation_id: Some(ctx.correlation_id), trace_id: Some(ctx.trace_id), span_id: Some(ctx.span_id) };
                let what = if join.is_panic() { "the handler panicked" } else { "the handler was cancelled" };
                self.logger.log(
                    pso_core::config::LogLevel::Error,
                    "pso.problems",
                    what,
                    Some(&log),
                    &[("route", Value::from(route.template()))],
                );
                problem_response(&Problem::internal(), ctx)
            }
        };
        Outcome { response, route: template }
    }

    async fn health(&self, path: &str) -> Response {
        match path {
            "/health/live" => Response::ok(&pso_json::object! { "status" => "UP" }),
            "/health/ready" => {
                let mut ok = !self.is_draining();
                let mut checks = Map::new();
                for (name, check) in &self.checks {
                    let (up, detail) = tokio::time::timeout(Duration::from_secs(3), check.check())
                        .await
                        .unwrap_or_else(|_| (false, "timed out after 3 s".to_owned()));
                    ok &= up;
                    checks.insert(name.as_str(), pso_json::object! { "status" => if up { "UP" } else { "DOWN" }, "detail" => detail });
                }
                let body = pso_json::object! { "status" => if ok { "UP" } else { "DOWN" }, "checks" => checks };
                Response::json(if ok { 200 } else { 503 }, &body)
            }
            _ => {
                let mut text = self.metrics.render(&[]);
                for source in &self.sources {
                    text.push_str(&source.render());
                }
                Response::bytes(200, "text/plain; version=0.0.4", text.into_bytes())
            }
        }
    }
}

struct Ctx<'a> {
    correlation_id: &'a str,
    trace_id: &'a str,
    span_id: &'a str,
    traceparent: &'a str,
    trace_state: Option<&'a str>,
    path: &'a str,
    query: &'a str,
    remote: SocketAddr,
}

/// A new correlation id: a UUID, or the time when the random source fails (unique enough for one log line, and always safe).
pub(crate) fn new_correlation_id() -> String {
    pso_core::ids::Uuid::new_v4().map_or_else(|_| format!("t{:015}", Timestamp::now().unix_millis()), |id| id.to_string())
}

fn problem_response(problem: &Problem, ctx: &Ctx<'_>) -> Response {
    let body = problem.body(ctx.correlation_id, Some(ctx.path)).to_json_string().into_bytes();
    Response::bytes(problem.status(), CONTENT_TYPE, body)
}
