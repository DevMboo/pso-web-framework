//! The exporter against a local HTTP server standing in for a collector: paths, encodings, headers, failures and shutdown.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::io::Write;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_core::trace::SpanKind;
use pso_json::Value;
use pso_otel::Telemetry;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

/// One request the collector received: its head and body.
type Received = Arc<Mutex<Vec<(String, Vec<u8>)>>>;

struct Collector {
    port: u16,
    received: Received,
    status: Arc<AtomicU16>,
}

async fn collector() -> Collector {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let received: Received = Arc::default();
    let status = Arc::new(AtomicU16::new(200));
    let (r, s) = (Arc::clone(&received), Arc::clone(&status));
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else { return };
            let (r, s) = (Arc::clone(&r), Arc::clone(&s));
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 8192];
                loop {
                    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                        continue;
                    };
                    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
                    let length: usize = head
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap()))
                        .unwrap_or(0);
                    while buf.len() < end + 4 + length {
                        match stream.read(&mut chunk).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => buf.extend_from_slice(&chunk[..n]),
                        }
                    }
                    let body = buf[end + 4..end + 4 + length].to_vec();
                    buf.drain(..end + 4 + length);
                    r.lock().unwrap().push((head, body));
                    let answer = format!("HTTP/1.1 {} X\r\nContent-Length: 0\r\n\r\n", s.load(Ordering::SeqCst));
                    if stream.write_all(answer.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    Collector { port, received, status }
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
    fn lines(&self) -> Vec<Value> {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap().lines().map(|l| pso_json::parse(l).unwrap()).collect()
    }
}

fn settings(pairs: &[(&str, &str)]) -> Settings {
    let mut env: std::collections::BTreeMap<String, String> = pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    env.insert("PSO_SERVICE_NAME".to_owned(), "billing".to_owned());
    Settings::load(&env, std::path::Path::new("no-secrets"), None).unwrap()
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|l| l.split_once(':').filter(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.trim()))
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[tokio::test]
async fn spans_and_log_lines_go_to_the_collector_in_protobuf() {
    let c = collector().await;
    let endpoint = format!("http://127.0.0.1:{}/otlp/", c.port);
    let s = settings(&[
        ("OTEL_EXPORTER_OTLP_ENDPOINT", &endpoint),
        ("OTEL_EXPORTER_OTLP_HEADERS", "api-key=s3cr%3Dt,x-tenant=a"),
        ("OTEL_SERVICE_NAME", "billing-eu"),
        ("PSO_OTEL_LOGS", "true"),
    ]);
    let log = Captured::default();
    let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(log.clone())));
    let telemetry = Telemetry::start(&s.telemetry, &logger).unwrap();
    let tracer = telemetry.tracer();
    assert!(tracer.is_recording());
    let mut span = tracer.start("GET /invoices/{id}", SpanKind::Server, None, None);
    span.set("http.response.status_code", 200_u16);
    let trace_id = span.trace_id().to_owned();
    span.end();
    logger.info("app.invoices", "invoice sent token=abc", &[]);
    telemetry.flush().await;

    let received = c.received.lock().unwrap().clone();
    let sent_traces = received.iter().find(|(h, _)| h.starts_with("POST /otlp/v1/traces HTTP/1.1")).expect("a traces request");
    assert_eq!(header(&sent_traces.0, "content-type"), Some("application/x-protobuf"));
    assert_eq!(header(&sent_traces.0, "api-key"), Some("s3cr=t"), "header values are percent-decoded");
    assert_eq!(header(&sent_traces.0, "x-tenant"), Some("a"));
    assert!(contains(&sent_traces.1, b"billing-eu"), "OTEL_SERVICE_NAME is the resource's service.name");
    assert!(contains(&sent_traces.1, b"GET /invoices/{id}"));
    let id: Vec<u8> = (0..16).map(|i| u8::from_str_radix(&trace_id[i * 2..i * 2 + 2], 16).unwrap()).collect();
    assert!(contains(&sent_traces.1, &id), "the trace id is sent as 16 bytes");
    let logs = received.iter().find(|(h, _)| h.starts_with("POST /otlp/v1/logs HTTP/1.1")).expect("a logs request");
    assert!(contains(&logs.1, b"invoice sent token=[REDACTED]"));
    assert!(!contains(&logs.1, b"trace export enabled"), "the exporter's own lines are not exported");
    let printed = log.lines();
    assert_eq!(printed[0].get("message").and_then(Value::as_str), Some("trace export enabled"));
    assert!(!format!("{printed:?}").contains("s3cr"), "the headers are never logged");
    telemetry.shutdown().await;
}

#[tokio::test]
async fn http_json_is_the_otlp_json_mapping() {
    let c = collector().await;
    let endpoint = format!("http://127.0.0.1:{}", c.port);
    let s = settings(&[("OTEL_EXPORTER_OTLP_ENDPOINT", &endpoint), ("OTEL_EXPORTER_OTLP_PROTOCOL", "http/json")]);
    let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(std::io::sink())));
    let telemetry = Telemetry::start(&s.telemetry, &logger).unwrap();
    let span = telemetry.tracer().start("orders publish", SpanKind::Producer, None, None);
    let (trace_id, span_id) = (span.trace_id().to_owned(), span.span_id().to_owned());
    span.end();
    telemetry.shutdown().await;

    let received = c.received.lock().unwrap().clone();
    assert_eq!(received.len(), 1, "no log export without PSO_OTEL_LOGS");
    let (head, body) = &received[0];
    assert!(head.starts_with("POST /v1/traces HTTP/1.1"));
    assert_eq!(header(head, "content-type"), Some("application/json"));
    let doc = pso_json::parse_bytes(body, pso_json::Limits::default()).unwrap();
    let first = |v: &Value, k: &str| v.get(k).and_then(Value::as_array).and_then(|a| a.first()).cloned().unwrap();
    let scope_spans = first(&first(&doc, "resourceSpans"), "scopeSpans");
    let span = first(&scope_spans, "spans");
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
    assert_eq!(text(&span, "traceId"), Some(trace_id));
    assert_eq!(text(&span, "spanId"), Some(span_id));
    assert_eq!(span.get("kind").and_then(Value::as_i64), Some(4));
    assert_eq!(scope_spans.get("scope").and_then(|s| s.get("name")).and_then(Value::as_str), Some("pso"));
}

#[tokio::test]
async fn a_failing_collector_costs_the_batch_and_is_logged_once() {
    let c = collector().await;
    c.status.store(503, Ordering::SeqCst);
    let endpoint = format!("http://127.0.0.1:{}", c.port);
    let s = settings(&[("OTEL_EXPORTER_OTLP_ENDPOINT", &endpoint)]);
    let log = Captured::default();
    let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(log.clone())));
    let telemetry = Telemetry::start(&s.telemetry, &logger).unwrap();
    for _ in 0..2 {
        telemetry.tracer().start("GET", SpanKind::Server, None, None).end();
        telemetry.flush().await;
    }
    c.status.store(200, Ordering::SeqCst);
    telemetry.tracer().start("GET", SpanKind::Server, None, None).end();
    telemetry.flush().await;
    telemetry.shutdown().await;

    let messages: Vec<String> = log.lines().iter().filter_map(|l| l.get("message").and_then(Value::as_str).map(str::to_owned)).collect();
    assert_eq!(messages, ["trace export enabled", "trace export failed; the batch is dropped", "trace export recovered"]);
    let failed = &log.lines()[1];
    assert_eq!(failed.get("code").and_then(Value::as_str), Some("status_503"));
    assert_eq!(failed.get("level").and_then(Value::as_str), Some("warn"));
    assert_eq!(c.received.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn an_unreachable_collector_never_blocks_and_shutdown_sends_what_is_queued() {
    // a port nobody listens on: the batch is dropped within the limit
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let s = settings(&[("OTEL_EXPORTER_OTLP_ENDPOINT", &format!("http://127.0.0.1:{port}"))]);
    let log = Captured::default();
    let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(log.clone())));
    let telemetry = Telemetry::start(&s.telemetry, &logger).unwrap();
    telemetry.tracer().start("GET", SpanKind::Server, None, None).end();
    let started = std::time::Instant::now();
    telemetry.shutdown().await;
    assert!(started.elapsed() < std::time::Duration::from_secs(6));
    let code = log.lines().iter().find_map(|l| l.get("code").and_then(Value::as_str).map(str::to_owned));
    assert!(matches!(code.as_deref(), Some("unavailable" | "timeout")), "{code:?}");

    let c = collector().await;
    let s = settings(&[("OTEL_EXPORTER_OTLP_ENDPOINT", &format!("http://127.0.0.1:{}", c.port))]);
    let telemetry = Telemetry::start(&s.telemetry, &logger).unwrap();
    for _ in 0..3 {
        telemetry.tracer().start("GET", SpanKind::Server, None, None).end();
    }
    telemetry.shutdown().await;
    assert_eq!(c.received.lock().unwrap().len(), 1, "the three spans queued at shutdown went in one request");
}

#[test]
fn without_an_endpoint_nothing_is_exported_and_bad_settings_are_refused() {
    let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(std::io::sink())));
    let telemetry = Telemetry::start(&settings(&[]).telemetry, &logger).unwrap();
    assert!(!telemetry.is_exporting());
    assert!(!telemetry.tracer().is_recording());

    let mut env = std::collections::BTreeMap::new();
    for (k, v) in [
        ("PSO_SERVICE_NAME", "billing"),
        ("PSO_ENV", "production"),
        ("PSO_JWT_ISSUER", "https://id.example"),
        ("PSO_JWT_AUDIENCE", "billing"),
        ("PSO_JWT_JWKS_URI", "https://id.example/jwks"),
        ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318"),
        ("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"),
        ("OTEL_EXPORTER_OTLP_HEADERS", "nope"),
        ("PSO_OTEL_LOGS", "yes"),
    ] {
        env.insert(k.to_owned(), v.to_owned());
    }
    let problems = Settings::load(&env, std::path::Path::new("no-secrets"), None).unwrap_err().problems;
    assert_eq!(
        problems,
        [
            "OTEL_EXPORTER_OTLP_ENDPOINT must use https:// in production (a remote collector)",
            "OTEL_EXPORTER_OTLP_PROTOCOL must be \"http/protobuf\" or \"http/json\" (gRPC is not supported), not \"grpc\"",
            "OTEL_EXPORTER_OTLP_HEADERS must look like name=value,name2=value2",
            "PSO_OTEL_LOGS must be true or false",
        ]
    );
    env.insert("OTEL_EXPORTER_OTLP_ENDPOINT".to_owned(), "https://user:pw@collector:4318".to_owned());
    let problems = Settings::load(&env, std::path::Path::new("no-secrets"), None).unwrap_err().problems;
    assert_eq!(problems[0], "OTEL_EXPORTER_OTLP_ENDPOINT must not contain credentials; use OTEL_EXPORTER_OTLP_HEADERS");
}
