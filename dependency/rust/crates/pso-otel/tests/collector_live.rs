//! Spans exported to a real collector and read back (Jaeger all-in-one: OTLP/HTTP in, its query API out), in both encodings.
//!
//! The Jaeger test runs only with `PSO_TEST_OTLP_ENDPOINT` (`http://127.0.0.1:54318`) and `PSO_TEST_JAEGER_QUERY` (`http://127.0.0.1:56686`), for
//! example with `docker run -d -p 127.0.0.1:54318:4318 -p 127.0.0.1:56686:16686 jaegertracing/all-in-one:1.62.0`.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;
use std::time::Duration;

use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_core::trace::SpanKind;
use pso_json::Value;
use pso_otel::Telemetry;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

/// `GET path` on the query API (`Connection: close`), the body parsed.
async fn query(base: &str, path: &str) -> Option<Value> {
    let authority = base.strip_prefix("http://")?;
    let mut stream = TcpStream::connect(authority).await.ok()?;
    let request = format!("GET {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.ok()?;
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.ok()?;
    let end = answer.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&answer[..end]).into_owned();
    if !head.starts_with("HTTP/1.1 200") {
        return None;
    }
    let mut body = answer[end + 4..].to_vec();
    if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        body = dechunk(&body);
    }
    pso_json::parse_bytes(&body, pso_json::Limits::default()).ok()
}

fn dechunk(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(line_end) = body.windows(2).position(|w| w == b"\r\n") {
        let size = usize::from_str_radix(String::from_utf8_lossy(&body[..line_end]).trim(), 16).unwrap_or(0);
        if size == 0 {
            break;
        }
        out.extend_from_slice(&body[line_end + 2..line_end + 2 + size]);
        body = &body[line_end + 2 + size + 2..];
    }
    out
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn tag<'a>(span: &'a Value, key: &str) -> Option<&'a Value> {
    span.get("tags")?.as_array()?.iter().find(|t| text(t, "key") == key).and_then(|t| t.get("value"))
}

#[tokio::test]
async fn spans_arrive_at_a_real_collector_with_their_tree_in_both_encodings() {
    let (Some(endpoint), Some(jaeger)) = (env("PSO_TEST_OTLP_ENDPOINT"), env("PSO_TEST_JAEGER_QUERY")) else { return };
    for protocol in ["http/protobuf", "http/json"] {
        let service = format!("pso-rust-live-{}", protocol.trim_start_matches("http/"));
        let mut vars = std::collections::BTreeMap::new();
        for (k, v) in [
            ("PSO_SERVICE_NAME", "billing"),
            ("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint.as_str()),
            ("OTEL_EXPORTER_OTLP_PROTOCOL", protocol),
            ("OTEL_SERVICE_NAME", service.as_str()),
        ] {
            vars.insert(k.to_owned(), v.to_owned());
        }
        let settings = Settings::load(&vars, std::path::Path::new("no-secrets"), None).unwrap();
        let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(std::io::sink())));
        let telemetry = Telemetry::start(&settings.telemetry, &logger).unwrap();
        let tracer = telemetry.tracer();

        let mut server = tracer.start("GET /invoices/{id}", SpanKind::Server, None, None);
        server.set("http.request.method", "GET");
        server.set("http.response.status_code", 502_u16);
        server.fail("502");
        let mut client = tracer.start("GET", SpanKind::Client, Some(&server.traceparent()), None);
        client.set("server.address", "ledger");
        client.fail("upstream_unavailable");
        let mut producer = tracer.start("invoices publish", SpanKind::Producer, Some(&server.traceparent()), None);
        producer.set("messaging.system", "pso-dispatch");
        producer.set("pso.dispatch.attempt", 1_u32);
        let (trace_id, server_id) = (server.trace_id().to_owned(), server.span_id().to_owned());
        drop((client, producer, server));
        telemetry.shutdown().await;

        let mut spans = Vec::new();
        for _ in 0..50 {
            if let Some(doc) = query(&jaeger, &format!("/api/traces/{trace_id}")).await {
                let found = doc.get("data").and_then(Value::as_array).and_then(|d| d.first()).and_then(|t| t.get("spans"));
                spans = found.and_then(Value::as_array).map_or_default(<[Value]>::to_vec);
                if spans.len() == 3 {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        assert_eq!(spans.len(), 3, "{protocol}: the three spans reached the collector");
        let by_name = |name: &str| spans.iter().find(|s| text(s, "operationName") == name).unwrap();
        let server = by_name("GET /invoices/{id}");
        assert_eq!(text(server, "spanID"), server_id);
        assert_eq!(tag(server, "span.kind").and_then(Value::as_str), Some("server"));
        assert_eq!(tag(server, "otel.status_code").and_then(Value::as_str), Some("ERROR"));
        assert_eq!(tag(server, "http.response.status_code").and_then(Value::as_i64), Some(502));
        for (name, kind) in [("GET", "client"), ("invoices publish", "producer")] {
            let child = by_name(name);
            assert_eq!(tag(child, "span.kind").and_then(Value::as_str), Some(kind), "{protocol} {name}");
            let parent = child.get("references").and_then(Value::as_array).and_then(|r| r.first()).unwrap();
            assert_eq!((text(parent, "refType"), text(parent, "spanID")), ("CHILD_OF", server_id.as_str()), "{protocol} {name}");
        }
        assert_eq!(tag(by_name("GET"), "error.type").and_then(Value::as_str), Some("upstream_unavailable"));
        assert_eq!(tag(by_name("invoices publish"), "pso.dispatch.attempt").and_then(Value::as_i64), Some(1));
        let services: Vec<&str> = spans
            .iter()
            .filter_map(|s| s.get("processID").and_then(Value::as_str))
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        assert_eq!(services.len(), 1);
    }
}

/// The OpenTelemetry Collector accepts both signals in both encodings (`PSO_TEST_OTLP_COLLECTOR`: an `otel/opentelemetry-collector`
/// with an OTLP/HTTP receiver; its `debug` exporter prints what arrived). A refused request is logged by the exporter, so no
/// `export failed` line means every request was answered `2xx`.
#[tokio::test]
async fn log_records_and_spans_are_accepted_by_the_opentelemetry_collector() {
    let Some(endpoint) = env("PSO_TEST_OTLP_COLLECTOR") else { return };
    for protocol in ["http/protobuf", "http/json"] {
        let mut vars = std::collections::BTreeMap::new();
        for (k, v) in [
            ("PSO_SERVICE_NAME", "billing"),
            ("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint.as_str()),
            ("OTEL_EXPORTER_OTLP_PROTOCOL", protocol),
            ("PSO_OTEL_LOGS", "true"),
        ] {
            vars.insert(k.to_owned(), v.to_owned());
        }
        let settings = Settings::load(&vars, std::path::Path::new("no-secrets"), None).unwrap();
        let printed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let logger = Arc::new(Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(Lines(Arc::clone(&printed)))));
        let telemetry = Telemetry::start(&settings.telemetry, &logger).unwrap();
        let span = telemetry.tracer().start("GET /invoices", SpanKind::Server, None, None);
        let context = pso_core::log::LogContext {
            correlation_id: Some("corr-live-1"),
            trace_id: Some(span.trace_id()),
            span_id: Some(span.span_id()),
        };
        logger.log(
            LogLevel::Warn,
            "app.invoices",
            &format!("live record {protocol} password=hunter2"),
            Some(&context),
            &[("invoice", Value::from("inv-7"))],
        );
        span.end();
        telemetry.shutdown().await;
        let text = String::from_utf8(printed.lock().unwrap().clone()).unwrap();
        assert!(!text.contains("export failed"), "{protocol}: {text}");
    }
}

struct Lines(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for Lines {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
