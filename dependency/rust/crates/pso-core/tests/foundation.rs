//! Redaction, trace context, ids, time, decimals, metrics and logs.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::io::Write;
use std::sync::{Arc, Mutex};

use pso_core::config::{LogFormat, LogLevel};
use pso_core::correlation::{TraceParent, continue_trace};
use pso_core::log::{LogContext, Logger};
use pso_core::metrics::Metrics;
use pso_core::redact::redact;
use pso_core::{Decimal, Timestamp, Uuid};
use pso_json::{FromJson, ToJson, Value, parse};

#[test]
fn redacts_the_shared_rules() {
    let jwt = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXZhbHVl";
    assert_eq!(redact(&format!("token {jwt} end")), "token [REDACTED] end");
    assert_eq!(redact("Authorization: Bearer abcdefgh.ijk"), "Authorization: Bearer [REDACTED]");
    assert_eq!(redact("authorization: basic dXNlcjpwYXNz"), "authorization: basic [REDACTED]");
    assert_eq!(redact("Bearer short"), "Bearer short", "fewer than 8 characters is not a credential");
    assert_eq!(redact("connect postgres://app:s3cr%40t@db:5432/x"), "connect postgres://[REDACTED]@db:5432/x");
    assert_eq!(redact("login failed password=hunter2 for user"), "login failed password=[REDACTED] for user");
    assert_eq!(redact("a=1&API_KEY=k1;secret=s,Token=t"), "a=1&API_KEY=[REDACTED];secret=[REDACTED],Token=[REDACTED]");
    assert_eq!(redact("access_token=abc"), "access_token=abc", "as in the other runtimes: _token is not a word start");
    assert_eq!(redact("héllo wörld password=ü"), "héllo wörld password=[REDACTED]");
    assert_eq!(redact("nothing to hide"), "nothing to hide");
}

#[test]
fn trace_context() {
    let parent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    let continued = continue_trace(Some(parent)).unwrap();
    assert_eq!(continued.trace_id, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_ne!(continued.span_id, "00f067aa0ba902b7");
    assert_eq!(continued.flags, "01");
    for bad in [
        "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
        "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra",
        "garbage",
    ] {
        assert!(TraceParent::parse(bad).is_none(), "{bad}");
    }
    let fresh = continue_trace(None).unwrap();
    assert_eq!((fresh.trace_id.len(), fresh.span_id.len(), fresh.flags.as_str()), (32, 16, "01"));
    assert!(TraceParent::parse(&fresh.header()).is_some());
}

#[test]
fn uuids() {
    let u = Uuid::new_v4().unwrap();
    let text = u.to_string();
    assert_eq!(text.len(), 36);
    assert_eq!(&text[14..15], "4", "version 4");
    assert!("89ab".contains(&text[19..20]), "RFC 4122 variant");
    assert_eq!(text.parse::<Uuid>().unwrap(), u);
    assert_eq!("3F2B8C1E-5D4A-4F6B-9A7C-1E2D3C4B5A69".parse::<Uuid>().unwrap().to_string(), "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69");
    for bad in ["", "3f2b8c1e5d4a4f6b9a7c1e2d3c4b5a69", "{3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69}", "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a6g"] {
        assert!(bad.parse::<Uuid>().is_err(), "{bad}");
    }
    assert_eq!(Uuid::from_json(&Value::from(text.as_str())).unwrap(), u);
    assert_eq!(Uuid::from_json(&Value::from("x")).unwrap_err().message(), "must be a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)");
}

#[test]
fn timestamps() {
    let t: Timestamp = "2026-12-21T09:15:00.250Z".parse().unwrap();
    assert_eq!(t.to_string(), "2026-12-21T09:15:00.250Z");
    assert_eq!("2026-12-21T06:15:00.250-03:00".parse::<Timestamp>().unwrap(), t);
    assert_eq!("2026-12-21t09:15:00.2509999z".parse::<Timestamp>().unwrap(), t, "lower-case separators; extra digits truncated");
    assert_eq!("1970-01-01T00:00:00Z".parse::<Timestamp>().unwrap().unix_millis(), 0);
    assert_eq!(Timestamp::from_unix_millis(-1).unwrap().to_string(), "1969-12-31T23:59:59.999Z");
    assert_eq!("2024-02-29T00:00:00Z".parse::<Timestamp>().unwrap().to_string(), "2024-02-29T00:00:00.000Z");
    assert_eq!("0001-01-01T00:00:00Z".parse::<Timestamp>().unwrap().to_string(), "0001-01-01T00:00:00.000Z");
    assert_eq!("9999-12-31T23:59:59.999Z".parse::<Timestamp>().unwrap().to_string(), "9999-12-31T23:59:59.999Z");
    for bad in [
        "2023-02-29T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-12-21T24:00:00Z",
        "2026-12-21T23:59:60Z",
        "2026-12-21 09:15:00Z",
        "2026-12-21T09:15:00",
        "2026-12-21T09:15:00.Z",
        "2026-12-21T09:15:00+0300",
        "0000-01-01T00:00:00Z",
    ] {
        assert!(bad.parse::<Timestamp>().is_err(), "{bad}");
    }
    let now = Timestamp::now();
    assert!(now.unix_millis() > 1_700_000_000_000);
    assert_eq!(Timestamp::from_json(&now.to_json()).unwrap(), now);
}

#[test]
fn decimals() {
    let d: Decimal = "12.5".parse().unwrap();
    assert_eq!(d.to_fixed(2).as_deref(), Some("12.50"));
    assert_eq!("12.555".parse::<Decimal>().unwrap().to_fixed(2), None, "never rounds silently");
    assert_eq!("-0.05".parse::<Decimal>().unwrap().to_string(), "-0.05");
    assert_eq!("0".parse::<Decimal>().unwrap().to_string(), "0");
    assert_eq!("1.50".parse::<Decimal>().unwrap(), "1.5".parse::<Decimal>().unwrap());
    assert!("2.01".parse::<Decimal>().unwrap() > "2.009".parse::<Decimal>().unwrap());
    assert!("-1".parse::<Decimal>().unwrap() < "0.5".parse::<Decimal>().unwrap());
    let big: Decimal = "9999999999999999999999999999".parse().unwrap();
    let tiny: Decimal = "0.0000000000000000000000000001".parse().unwrap();
    assert!(big > tiny, "extreme scales compare without overflow");
    for bad in ["", "1.", ".5", "+1", "1e3", "1,5", " 1", "12345678901234567890123456789", "--1"] {
        assert!(bad.parse::<Decimal>().is_err(), "{bad:?}");
    }
    assert_eq!(Decimal::from_json(&parse("12.5").unwrap()).unwrap(), d, "a JSON number is accepted");
    assert_eq!(Decimal::from_json(&parse("\"12.50\"").unwrap()).unwrap().to_json(), Value::from("12.50"), "the scale is kept");
    assert!(Decimal::from_json(&parse("true").unwrap()).is_err());
}

#[test]
fn metrics_text() {
    let m = Metrics::new("billing");
    m.inc("pso_http_requests_total", 1.0, &[("status", "200"), ("method", "GET")]);
    m.inc("pso_http_requests_total", 2.0, &[("method", "GET"), ("status", "200")]);
    m.observe("pso_http_request_duration_seconds", 0.25, &[("route", "/a\"b")]);
    let text = m.render(&[("pso_db_pool_size", 10.0)]);
    assert!(text.starts_with("pso_process_uptime_seconds{service=\"billing\"} "));
    assert!(text.contains("pso_http_requests_total{service=\"billing\",method=\"GET\",status=\"200\"} 3\n"));
    assert!(text.contains("pso_http_request_duration_seconds_count{service=\"billing\",route=\"/a\\\"b\"} 1\n"));
    assert!(text.contains("pso_http_request_duration_seconds_sum{service=\"billing\",route=\"/a\\\"b\"} 0.250000\n"));
    assert!(text.ends_with("pso_db_pool_size{service=\"billing\"} 10\n"));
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

#[test]
fn json_log_lines() {
    let captured = Captured::default();
    let logger = Logger::with_sink("billing", LogLevel::Info, LogFormat::Json, Box::new(captured.clone()));
    let context = LogContext {
        correlation_id: Some("abcd1234"),
        trace_id: Some("4bf92f3577b34da6a3ce929d0e0e4736"),
        span_id: Some("00f067aa0ba902b7"),
    };
    logger.log(
        LogLevel::Warn,
        "app.orders",
        "login failed password=hunter2",
        Some(&context),
        &[("orderId", Value::from("o-1")), ("service", Value::from("spoofed")), ("auth", Value::from("Bearer abcdefghij"))],
    );
    logger.log(LogLevel::Debug, "app.orders", "not written", None, &[]);
    let text = String::from_utf8(captured.0.lock().unwrap().clone()).unwrap();
    let lines: Vec<&str> = text.lines().collect();
    assert_eq!(lines.len(), 1, "debug is below the level");
    let line = parse(lines[0]).unwrap();
    let keys: Vec<&str> = line.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["ts", "level", "logger", "message", "service", "correlationId", "traceId", "spanId", "orderId", "auth"]);
    assert_eq!(line.get("message").and_then(Value::as_str), Some("login failed password=[REDACTED]"));
    assert_eq!(line.get("service").and_then(Value::as_str), Some("billing"), "a field never replaces a standard member");
    assert_eq!(line.get("auth").and_then(Value::as_str), Some("Bearer [REDACTED]"));
    assert_eq!(line.get("level").and_then(Value::as_str), Some("warn"));
}

#[test]
fn exported_log_records_are_the_redacted_lines() {
    use pso_core::trace::{AttributeValue, Queue};
    let captured = Captured::default();
    let logger = Logger::with_sink("billing", LogLevel::Info, LogFormat::Text, Box::new(captured.clone()));
    let queue = std::sync::Arc::new(Queue::new(8));
    logger.export_to(std::sync::Arc::clone(&queue));
    let context = LogContext { correlation_id: Some("abcd1234"), trace_id: Some("4bf92f3577b34da6a3ce929d0e0e4736"), span_id: None };
    logger.log(
        LogLevel::Error,
        "app.orders",
        "token=abc123 refused",
        Some(&context),
        &[
            ("count", Value::from(3_i64)),
            ("ok", Value::Bool(false)),
            ("items", Value::Array(vec![Value::from("Bearer abcdefghij")])),
            ("none", Value::Null),
        ],
    );
    logger.log(LogLevel::Debug, "app.orders", "below the level", None, &[]);
    logger.warn(pso_core::log::EXPORTER_LOGGER, "trace export failed", &[]);
    let records = queue.drain(10);
    assert_eq!(records.len(), 1, "a line below the level and the exporter's own lines are not exported");
    let r = &records[0];
    assert_eq!((r.severity_number, r.severity_text), (17, "ERROR"));
    assert_eq!(r.body, "token=[REDACTED] refused");
    assert_eq!(r.trace_id.as_deref(), Some("4bf92f3577b34da6a3ce929d0e0e4736"));
    assert_eq!(r.span_id, None);
    let keys: Vec<&str> = r.attributes.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(keys, ["logger", "service", "correlationId", "traceId", "count", "ok", "items"]);
    assert_eq!(r.attributes[4].1, AttributeValue::Int(3));
    assert_eq!(r.attributes[5].1, AttributeValue::Bool(false));
    assert_eq!(r.attributes[6].1, AttributeValue::Text("[\"Bearer [REDACTED]\"]".to_owned()));
}
