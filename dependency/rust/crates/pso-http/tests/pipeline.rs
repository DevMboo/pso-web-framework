//! The PSO pipeline, request by request (without sockets): order of the steps, deny by default, problems, headers, metrics and logs.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::io::Write;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::{Arc, Mutex};

use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_http::access::{Access, AuthFailure, Authenticator, BoxFuture, Principal};
use pso_http::app::{App, ReadinessCheck};
use pso_http::head::{HeadLimits, parse_head};
use pso_http::{Headers, Request, Response, Router};
use pso_json::Value;

/// `Bearer ok:<scope>,<scope>|<role>,<role>` is a valid token with those scopes and roles; anything else is invalid.
struct TestTokens;

impl Authenticator for TestTokens {
    fn authenticate<'a>(&'a self, headers: &'a Headers) -> BoxFuture<'a, Result<Principal, AuthFailure>> {
        let result = match headers.get("authorization") {
            None => Err(AuthFailure::Missing),
            Some(value) => match value.strip_prefix("Bearer ok:") {
                None => Err(AuthFailure::Invalid),
                Some(rest) => {
                    let (scopes, roles) = rest.split_once('|').unwrap_or((rest, ""));
                    let list = |s: &str| s.split(',').filter(|x| !x.is_empty()).map(str::to_owned).collect();
                    Ok(Principal {
                        subject: "user-1".to_owned(),
                        issuer: "https://issuer.test".to_owned(),
                        scopes: list(scopes),
                        roles: list(roles),
                        claims: Value::Null,
                    })
                }
            },
        };
        Box::pin(async move { result })
    }
}

struct Fixed(bool);

impl ReadinessCheck for Fixed {
    fn check(&self) -> BoxFuture<'_, (bool, String)> {
        let up = self.0;
        Box::pin(async move { (up, if up { "ok".to_owned() } else { "connection refused".to_owned() }) })
    }
}

#[derive(Clone, Default)]
struct Captured(Arc<Mutex<Vec<u8>>>);

impl Write for Captured {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Captured {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

fn settings(extra: &[(&str, &str)]) -> Arc<Settings> {
    let mut env: BTreeMap<String, String> = [
        ("PSO_SERVICE_NAME", "orders"),
        ("PSO_SERVICE_PREFIX", "/api"),
        ("PSO_HTTP_MAX_BODY_BYTES", "64"),
        ("PSO_CORS_ALLOWED_ORIGINS", "https://app.example"),
    ]
    .iter()
    .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
    .collect();
    for (k, v) in extra {
        env.insert((*k).to_owned(), (*v).to_owned());
    }
    Arc::new(Settings::load(&env, Path::new("no-secrets-dir"), None).unwrap())
}

fn routes() -> Router<()> {
    Router::new()
        .get("/ping", Access::public(), |_: Arc<()>, _: Request| async { Ok(Response::ok(&pso_json::object! { "pong" => true })) })
        .get("/items/{id}", Access::scopes(&["items:read"]), |_: Arc<()>, r: Request| async move {
            let id: i64 = r.param_as("id")?;
            Ok(Response::ok(&pso_json::object! { "id" => id, "subject" => r.principal().map(|p| p.subject.clone()) }))
        })
        .post("/items", Access::scopes(&["items:write"]).and_roles(&["admin"]), |_: Arc<()>, r: Request| async move {
            let body: Value = r.json()?;
            Ok(Response::json(201, &body))
        })
        .get("/boom", Access::public(), |_: Arc<()>, _: Request| async {
            let failing: bool = std::hint::black_box(true);
            assert!(!failing, "the handler failed");
            Ok(Response::no_content())
        })
}

fn app(extra: &[(&str, &str)], log: &Captured) -> App<()> {
    let s = settings(extra);
    let logger = Arc::new(Logger::with_sink(&s.service, LogLevel::Info, LogFormat::Json, Box::new(log.clone())));
    App::builder(Arc::new(()), s)
        .routes(routes())
        .authenticator(Arc::new(TestTokens))
        .logger(logger)
        .check("database", Arc::new(Fixed(true)))
        .build()
        .unwrap()
}

async fn call(app: &App<()>, method: &str, target: &str, headers: &[(&str, &str)], body: &str) -> Response {
    let mut text = format!("{method} {target} HTTP/1.1\r\nHost: test\r\n");
    for (name, value) in headers {
        let _ = write!(text, "{name}: {value}\r\n");
    }
    if !body.is_empty() {
        let _ = write!(text, "Content-Length: {}\r\n", body.len());
    }
    text.push_str("\r\n");
    let (head, _) = parse_head(text.as_bytes(), &HeadLimits::default()).unwrap().unwrap();
    let remote: SocketAddr = "203.0.113.9:50000".parse().unwrap();
    app.respond(&head, remote, &mut body.as_bytes().to_vec()).await
}

fn json(response: &Response) -> Value {
    pso_json::parse_bytes(response.body(), pso_json::Limits::default()).unwrap()
}

fn member(v: &Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => String::new(),
    }
}

#[tokio::test]
async fn health_is_public_and_outside_the_prefix() {
    let app = app(&[], &Captured::default());
    let live = call(&app, "GET", "/health/live", &[], "").await;
    assert_eq!(live.status(), 200);
    assert_eq!(live.body(), br#"{"status":"UP"}"#);
    let ready = call(&app, "GET", "/health/ready", &[], "").await;
    assert_eq!(ready.status(), 200);
    assert_eq!(ready.body(), br#"{"status":"UP","checks":{"database":{"status":"UP","detail":"ok"}}}"#);
    let metrics = call(&app, "GET", "/metrics", &[], "").await;
    assert_eq!(metrics.headers().get("content-type"), Some("text/plain; version=0.0.4"));
}

#[tokio::test]
async fn readiness_is_down_when_a_check_fails_or_the_service_drains() {
    let s = settings(&[]);
    let app = App::builder(Arc::new(()), s)
        .routes(routes())
        .logger(Arc::new(Logger::with_sink("orders", LogLevel::Info, LogFormat::Json, Box::new(Captured::default()))))
        .check("queue", Arc::new(Fixed(false)))
        .check("database", Arc::new(Fixed(true)))
        .build()
        .unwrap();
    let ready = call(&app, "GET", "/health/ready", &[], "").await;
    assert_eq!(ready.status(), 503);
    assert_eq!(
        ready.body(),
        br#"{"status":"DOWN","checks":{"database":{"status":"UP","detail":"ok"},"queue":{"status":"DOWN","detail":"connection refused"}}}"#,
        "checks sorted by name"
    );
}

#[tokio::test]
async fn every_answer_carries_the_correlation_id_and_the_security_headers() {
    let app = app(&[], &Captured::default());
    let response = call(&app, "GET", "/api/ping", &[("X-Correlation-ID", "abcd1234")], "").await;
    assert_eq!(response.status(), 200);
    let h = response.headers();
    assert_eq!(h.get("x-correlation-id"), Some("abcd1234"));
    assert_eq!(h.get("x-content-type-options"), Some("nosniff"));
    assert_eq!(h.get("referrer-policy"), Some("no-referrer"));
    assert_eq!(h.get("x-frame-options"), Some("DENY"));
    assert_eq!(h.get("cache-control"), Some("no-store"));
    assert_eq!(h.get("server"), None);
    let replaced = call(&app, "GET", "/api/ping", &[("X-Correlation-ID", "bad id!")], "").await;
    let id = replaced.headers().get("x-correlation-id").unwrap();
    assert_ne!(id, "bad id!");
    assert!(id.parse::<pso_core::ids::Uuid>().is_ok(), "an unsafe id is replaced by a UUID");
}

#[tokio::test]
async fn the_correlation_cases_of_the_shared_contract_hold_end_to_end() {
    let mut dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    while !dir.join("support/fixtures/contracts").is_dir() {
        assert!(dir.pop());
    }
    let contract =
        pso_json::parse(&std::fs::read_to_string(dir.join("support/fixtures/contracts/conformance/http.json")).unwrap()).unwrap();
    let app = app(&[], &Captured::default());
    for case in contract.get("correlation").and_then(|c| c.get("cases")).and_then(Value::as_array).unwrap() {
        let incoming = member(case, "incoming");
        let response = call(&app, "GET", "/api/ping", &[("X-Correlation-ID", &incoming)], "").await;
        let echoed = response.headers().get("x-correlation-id").unwrap() == incoming;
        assert_eq!(echoed, case.get("propagated").and_then(Value::as_bool).unwrap(), "{}", member(case, "name"));
    }
}

#[tokio::test]
async fn access_is_decided_by_the_route_rule() {
    let app = app(&[], &Captured::default());
    let missing = call(&app, "GET", "/api/items/7", &[], "").await;
    assert_eq!(missing.status(), 401);
    assert_eq!(missing.headers().get("www-authenticate"), Some("Bearer"));
    assert_eq!(missing.headers().get("content-type"), Some("application/problem+json"));
    let invalid = call(&app, "GET", "/api/items/7", &[("Authorization", "Bearer forged")], "").await;
    assert_eq!(invalid.headers().get("www-authenticate"), Some("Bearer error=\"invalid_token\""));
    let forbidden = call(&app, "GET", "/api/items/7", &[("Authorization", "Bearer ok:items:write")], "").await;
    assert_eq!(forbidden.status(), 403);
    let ok = call(&app, "GET", "/api/items/7", &[("Authorization", "Bearer ok:items:read")], "").await;
    assert_eq!(ok.status(), 200);
    assert_eq!(ok.body(), br#"{"id":7,"subject":"user-1"}"#);
    let no_role = call(&app, "POST", "/api/items", &[("Authorization", "Bearer ok:items:write")], "{}").await;
    assert_eq!(no_role.status(), 403, "the scope is not enough when a role is required");
}

#[tokio::test]
async fn unmatched_routes_reveal_nothing_to_anonymous_callers() {
    let app = app(&[], &Captured::default());
    assert_eq!(call(&app, "GET", "/api/secret-admin", &[], "").await.status(), 401);
    assert_eq!(call(&app, "DELETE", "/api/items/7", &[], "").await.status(), 401);
    let token = [("Authorization", "Bearer ok:")];
    assert_eq!(call(&app, "GET", "/api/secret-admin", &token, "").await.status(), 404);
    let wrong_method = call(&app, "DELETE", "/api/items/7", &token, "").await;
    assert_eq!(wrong_method.status(), 405);
    assert_eq!(wrong_method.headers().get("allow"), Some("GET, HEAD"));
}

#[tokio::test]
async fn problems_have_the_shared_shape() {
    let app = app(&[], &Captured::default());
    let response =
        call(&app, "GET", "/api/items/x?debug=1", &[("Authorization", "Bearer ok:items:read"), ("X-Correlation-ID", "abcd1234")], "").await;
    assert_eq!(response.status(), 400);
    let body = json(&response);
    let keys: Vec<&str> = body.as_object().unwrap().keys().collect();
    assert_eq!(&keys[..5], ["type", "title", "status", "detail", "instance"]);
    assert_eq!(member(&body, "instance"), "/api/items/x", "the query is not echoed");
    assert_eq!(member(&body, "correlationId"), "abcd1234");
}

#[tokio::test]
async fn bodies_are_limited_and_validated() {
    let app = app(&[], &Captured::default());
    let auth = ("Authorization", "Bearer ok:items:write|admin");
    let created = call(&app, "POST", "/api/items", &[auth, ("Content-Type", "application/json")], r#"{"name":"a"}"#).await;
    assert_eq!(created.status(), 201);
    let large = call(&app, "POST", "/api/items", &[auth, ("Content-Type", "application/json")], &"x".repeat(65)).await;
    assert_eq!(large.status(), 413);
    assert_eq!(large.headers().get("connection"), Some("close"), "the unread body must not be taken for a request");
    let broken = call(&app, "POST", "/api/items", &[auth, ("Content-Type", "application/json")], "{").await;
    assert_eq!(broken.status(), 400);
    assert_eq!(member(&json(&broken), "error"), "invalid_json");
    let anonymous_large = call(&app, "POST", "/api/items", &[], &"x".repeat(65)).await;
    assert_eq!(anonymous_large.status(), 413, "a declared size beyond the limit is refused before authentication");
}

#[tokio::test]
async fn a_panic_in_a_handler_is_a_logged_500() {
    let log = Captured::default();
    let app = app(&[], &log);
    let response = call(&app, "GET", "/api/boom", &[], "").await;
    assert_eq!(response.status(), 500);
    assert_eq!(member(&json(&response), "error"), "internal_error");
    assert!(!String::from_utf8_lossy(response.body()).contains("the handler failed"), "the panic message is never sent");
    assert!(log.text().contains("the handler panicked"));
}

#[tokio::test]
async fn the_rate_limit_spares_health() {
    let app =
        app(&[("PSO_RATE_LIMIT_ENABLED", "true"), ("PSO_RATE_LIMIT_LIMIT", "6"), ("PSO_RATE_LIMIT_BURST", "2")], &Captured::default());
    assert_eq!(call(&app, "GET", "/api/ping", &[], "").await.status(), 200);
    assert_eq!(call(&app, "GET", "/api/ping", &[], "").await.status(), 200);
    let limited = call(&app, "GET", "/api/ping", &[], "").await;
    assert_eq!(limited.status(), 429);
    assert_eq!(limited.headers().get("retry-after"), Some("10"));
    assert_eq!(limited.headers().get("ratelimit-limit"), Some("6"));
    assert_eq!(call(&app, "GET", "/health/live", &[], "").await.status(), 200);
}

#[tokio::test]
async fn cors_answers_preflights_before_authentication() {
    let app = app(&[], &Captured::default());
    let origin = ("Origin", "https://app.example");
    let preflight = call(&app, "OPTIONS", "/api/items/7", &[origin, ("Access-Control-Request-Method", "GET")], "").await;
    assert_eq!(preflight.status(), 204);
    assert_eq!(preflight.headers().get("access-control-allow-origin"), Some("https://app.example"));
    let actual = call(&app, "GET", "/api/ping", &[origin], "").await;
    assert_eq!(actual.headers().get("access-control-allow-origin"), Some("https://app.example"));
    assert_eq!(actual.headers().get("access-control-allow-credentials"), None);
    let other = call(&app, "GET", "/api/ping", &[("Origin", "https://evil.example")], "").await;
    assert_eq!(other.headers().get("access-control-allow-origin"), None);
}

#[tokio::test]
async fn draining_refuses_new_requests_but_not_liveness() {
    let app = app(&[], &Captured::default());
    app.drain();
    let busy = call(&app, "GET", "/api/ping", &[], "").await;
    assert_eq!(busy.status(), 503);
    assert_eq!(busy.headers().get("retry-after"), Some("1"));
    assert_eq!(member(&json(&busy), "error"), "server_busy");
    assert_eq!(call(&app, "GET", "/health/live", &[], "").await.status(), 200);
    assert_eq!(call(&app, "GET", "/health/ready", &[], "").await.status(), 503);
}

#[tokio::test]
async fn metrics_and_access_logs_use_the_route_template() {
    let log = Captured::default();
    let app = app(&[], &log);
    call(&app, "GET", "/api/items/7", &[("Authorization", "Bearer ok:items:read"), ("X-Correlation-ID", "abcd1234")], "").await;
    call(&app, "GET", "/api/nothing", &[("Authorization", "Bearer ok:")], "").await;
    call(&app, "GET", "/health/live", &[], "").await;
    let metrics = String::from_utf8(call(&app, "GET", "/metrics", &[], "").await.body().to_vec()).unwrap();
    assert!(
        metrics.contains(r#"pso_http_requests_total{service="orders",method="GET",route="/api/items/{id}",status="200"} 1"#),
        "{metrics}"
    );
    assert!(metrics.contains(r#"route="(unmatched)",status="404""#), "{metrics}");
    let lines: Vec<Value> = log.text().lines().map(|l| pso_json::parse(l).unwrap()).collect();
    let access: Vec<&Value> = lines.iter().filter(|l| member(l, "message") == "request").collect();
    assert_eq!(access.len(), 2, "health is not logged");
    assert_eq!(member(access[0], "correlationId"), "abcd1234");
    assert_eq!(member(access[0], "path"), "/api/items/7");
    assert_eq!(member(access[0], "status"), "200");
    assert_eq!(member(access[0], "logger"), "pso.access");
}

#[test]
fn a_bad_route_table_is_refused_at_start_up() {
    let duplicate = Router::new().get("/a/{id}", Access::public(), |_: Arc<()>, _: Request| async { Ok(Response::no_content()) }).get(
        "/a/{name}",
        Access::public(),
        |_: Arc<()>, _: Request| async { Ok(Response::no_content()) },
    );
    let problems = App::builder(Arc::new(()), settings(&[])).routes(duplicate).build().err().unwrap();
    assert_eq!(problems.len(), 1, "{problems:?}");
    let proxies = App::builder(Arc::new(()), settings(&[("PSO_RATE_LIMIT_TRUSTED_PROXIES", "10.0.0.0/99")])).build();
    assert!(proxies.is_err());
}

#[tokio::test]
async fn each_request_is_a_server_span_and_its_handler_sees_it() {
    use pso_core::trace::{AttributeValue, Queue, SpanKind, Tracer};
    let log = Captured::default();
    let s = settings(&[]);
    let logger = Arc::new(Logger::with_sink(&s.service, LogLevel::Info, LogFormat::Json, Box::new(log.clone())));
    let spans = Arc::new(Queue::new(16));
    let seen = Arc::new(Mutex::new(String::new()));
    let seen_by_handler = Arc::clone(&seen);
    let router = routes().get("/trace", Access::public(), move |_: Arc<()>, r: Request| {
        let seen = Arc::clone(&seen_by_handler);
        async move {
            *seen.lock().unwrap() = format!("{} {}", r.traceparent(), r.trace_state().unwrap_or("-"));
            Ok(Response::no_content())
        }
    });
    let app = App::builder(Arc::new(()), s)
        .routes(router)
        .authenticator(Arc::new(TestTokens))
        .logger(logger)
        .tracer(Tracer::recording(Arc::clone(&spans)))
        .build()
        .unwrap();
    let parent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    call(&app, "GET", "/api/trace?secret=1", &[("traceparent", parent), ("tracestate", "vendor=1")], "").await;
    call(&app, "GET", "/api/boom", &[], "").await;
    call(&app, "GET", "/health/ready", &[("traceparent", parent)], "").await;
    call(&app, "GET", "/metrics", &[], "").await;
    call(&app, "GET", "/api/ping", &[("traceparent", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00")], "").await;
    call(&app, "GET", "/api/nothing", &[("Authorization", "Bearer ok:")], "").await;

    let recorded = spans.drain(10);
    assert_eq!(recorded.len(), 3, "health, metrics and an unsampled trace are not recorded: {recorded:?}");
    let traced = &recorded[0];
    assert_eq!((traced.name.as_str(), traced.kind, traced.error), ("GET /api/trace", SpanKind::Server, false));
    assert_eq!(traced.trace_id, "0af7651916cd43dd8448eb211c80319c");
    assert_eq!(traced.parent_span_id.as_deref(), Some("b7ad6b7169203331"));
    assert_eq!(traced.trace_state.as_deref(), Some("vendor=1"));
    let attributes: Vec<(&str, &AttributeValue)> = traced.attributes.iter().map(|(k, v)| (k.as_str(), v)).collect();
    assert_eq!(
        attributes,
        [
            ("http.request.method", &AttributeValue::from("GET")),
            ("url.path", &AttributeValue::from("/api/trace")),
            ("http.route", &AttributeValue::from("/api/trace")),
            ("http.response.status_code", &AttributeValue::Int(204)),
        ],
        "never the query string"
    );
    assert_eq!(
        *seen.lock().unwrap(),
        format!("00-0af7651916cd43dd8448eb211c80319c-{}-01 vendor=1", traced.span_id),
        "the handler's traceparent is its server span"
    );
    let boom = &recorded[1];
    assert_eq!(boom.name, "GET /api/boom");
    assert!(boom.error);
    assert!(boom.attributes.contains(&("error.type".to_owned(), AttributeValue::from("500"))));
    let unmatched = &recorded[2];
    assert_eq!(unmatched.name, "GET", "a path that matched no route keeps the method as its name");

    let lines: Vec<Value> = log.text().lines().map(|l| pso_json::parse(l).unwrap()).collect();
    let first = lines.iter().find(|l| member(l, "message") == "request").unwrap();
    assert_eq!(member(first, "traceId"), traced.trace_id);
    assert_eq!(member(first, "spanId"), traced.span_id, "the access log line carries the server span");
}
