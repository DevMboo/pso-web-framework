//! The OTLP export requests (`ExportTraceServiceRequest`, `ExportLogsServiceRequest` of `opentelemetry/proto` 1.x), written in the
//! protobuf binary encoding (`http/protobuf`) or in the OTLP JSON mapping (`http/json`: camel-case names, ids in hexadecimal, enums as
//! numbers, 64-bit integers as strings).
//!
//! Only writing is needed, so the protobuf side is a small writer of the three wire types used (varint, 64-bit, length-delimited);
//! field numbers come from the `.proto` files and are named next to each one.

use pso_core::log::LogRecord;
use pso_core::trace::{AttributeValue, SpanData};
use pso_json::{Map, Value};

/// The `Resource` and `InstrumentationScope` every request carries.
#[derive(Clone, Debug, PartialEq)]
pub struct Resource {
    /// The resource attributes (`service.name`, `service.namespace`, `telemetry.sdk.*`).
    pub attributes: Vec<(String, AttributeValue)>,
}

/// The instrumentation scope of PSO's spans and log records.
const SCOPE: &str = "pso";
const VERSION: &str = env!("CARGO_PKG_VERSION");

impl Resource {
    /// The resource of a PSO service named `service_name`.
    pub fn of_service(service_name: &str) -> Resource {
        let text = |k: &str, v: &str| (k.to_owned(), AttributeValue::from(v));
        Resource {
            attributes: vec![
                text("service.name", service_name),
                text("service.namespace", "pso"),
                text("telemetry.sdk.name", "pso"),
                text("telemetry.sdk.language", "rust"),
                text("telemetry.sdk.version", VERSION),
            ],
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------- protobuf writer

#[derive(Default)]
struct Writer {
    buf: Vec<u8>,
}

impl Writer {
    fn varint(&mut self, mut value: u64) {
        while value >= 0x80 {
            self.buf.push(u8::try_from(value & 0x7f).unwrap_or(0) | 0x80);
            value >>= 7;
        }
        self.buf.push(u8::try_from(value).unwrap_or(0));
    }

    fn key(&mut self, field: u32, wire_type: u8) {
        self.varint(u64::from(field) << 3 | u64::from(wire_type));
    }

    fn uint(&mut self, field: u32, value: u64) {
        if value != 0 {
            self.key(field, 0);
            self.varint(value);
        }
    }

    fn fixed64(&mut self, field: u32, value: u64) {
        if value != 0 {
            self.key(field, 1);
            self.buf.extend_from_slice(&value.to_le_bytes());
        }
    }

    fn double(&mut self, field: u32, value: f64) {
        self.key(field, 1);
        self.buf.extend_from_slice(&value.to_bits().to_le_bytes());
    }

    fn bytes(&mut self, field: u32, value: &[u8]) {
        if !value.is_empty() {
            self.key(field, 2);
            self.varint(u64::try_from(value.len()).unwrap_or(u64::MAX));
            self.buf.extend_from_slice(value);
        }
    }

    fn string(&mut self, field: u32, value: &str) {
        self.bytes(field, value.as_bytes());
    }

    /// A nested message, written even when empty (a present but empty message is not the same as an absent one).
    fn message(&mut self, field: u32, write: impl FnOnce(&mut Writer)) {
        let mut inner = Writer::default();
        write(&mut inner);
        self.key(field, 2);
        self.varint(u64::try_from(inner.buf.len()).unwrap_or(u64::MAX));
        self.buf.extend_from_slice(&inner.buf);
    }
}

/// Hexadecimal ids to bytes (an id that is not hexadecimal is left out rather than sent wrong).
fn id_bytes(hex: &str) -> Vec<u8> {
    let digits: Option<Vec<u8>> = hex.bytes().map(|b| char::from(b).to_digit(16).and_then(|d| u8::try_from(d).ok())).collect();
    match digits {
        Some(d) if d.len() % 2 == 0 => d.chunks(2).map(|p| p[0] << 4 | p[1]).collect(),
        _ => Vec::new(),
    }
}

/// `AnyValue`: string 1, bool 2, int 3, double 4.
fn any_value(w: &mut Writer, value: &AttributeValue) {
    match value {
        AttributeValue::Text(s) => {
            w.key(1, 2);
            w.varint(u64::try_from(s.len()).unwrap_or(u64::MAX));
            w.buf.extend_from_slice(s.as_bytes());
        }
        AttributeValue::Bool(b) => {
            w.key(2, 0);
            w.varint(u64::from(*b));
        }
        AttributeValue::Int(i) => {
            w.key(3, 0);
            w.varint(u64::from_ne_bytes(i.to_ne_bytes())); // two's complement, as protobuf writes int64
        }
        AttributeValue::Double(d) => w.double(4, *d),
    }
}

/// `KeyValue`: key 1, value 2.
fn key_values(w: &mut Writer, field: u32, attributes: &[(String, AttributeValue)]) {
    for (key, value) in attributes {
        w.message(field, |kv| {
            kv.string(1, key);
            kv.message(2, |v| any_value(v, value));
        });
    }
}

/// `InstrumentationScope`: name 1, version 2.
fn scope(w: &mut Writer) {
    w.string(1, SCOPE);
    w.string(2, VERSION);
}

/// `ExportTraceServiceRequest` (`resource_spans` 1) of one resource and scope.
pub fn traces_protobuf(resource: &Resource, spans: &[SpanData]) -> Vec<u8> {
    let mut w = Writer::default();
    // ResourceSpans: resource 1, scope_spans 2
    w.message(1, |rs| {
        rs.message(1, |r| key_values(r, 1, &resource.attributes));
        // ScopeSpans: scope 1, spans 2
        rs.message(2, |ss| {
            ss.message(1, scope);
            for span in spans {
                ss.message(2, |s| span_protobuf(s, span));
            }
        });
    });
    w.buf
}

/// `Span` fields: `trace_id` 1, `span_id` 2, `trace_state` 3, `parent_span_id` 4, `name` 5, `kind` 6, start 7, end 8, attributes 9,
/// status 15.
fn span_protobuf(w: &mut Writer, span: &SpanData) {
    w.bytes(1, &id_bytes(&span.trace_id));
    w.bytes(2, &id_bytes(&span.span_id));
    w.string(3, span.trace_state.as_deref().unwrap_or_default());
    w.bytes(4, &id_bytes(span.parent_span_id.as_deref().unwrap_or_default()));
    w.string(5, &span.name);
    w.uint(6, u64::try_from(span.kind.otlp()).unwrap_or(0));
    w.fixed64(7, span.start_unix_nanos);
    w.fixed64(8, span.end_unix_nanos);
    key_values(w, 9, &span.attributes);
    if span.error {
        // Status: code 3 (STATUS_CODE_ERROR = 2)
        w.message(15, |s| s.uint(3, 2));
    }
}

/// `ExportLogsServiceRequest` (`resource_logs` 1) of one resource and scope.
pub fn logs_protobuf(resource: &Resource, records: &[LogRecord]) -> Vec<u8> {
    let mut w = Writer::default();
    // ResourceLogs: resource 1, scope_logs 2
    w.message(1, |rl| {
        rl.message(1, |r| key_values(r, 1, &resource.attributes));
        // ScopeLogs: scope 1, log_records 2
        rl.message(2, |sl| {
            sl.message(1, scope);
            for record in records {
                sl.message(2, |l| record_protobuf(l, record));
            }
        });
    });
    w.buf
}

/// `LogRecord` fields: time 1, `severity_number` 2, `severity_text` 3, body 5, attributes 6, `trace_id` 9, `span_id` 10,
/// observed time 11.
fn record_protobuf(w: &mut Writer, record: &LogRecord) {
    w.fixed64(1, record.time_unix_nanos);
    w.uint(2, u64::try_from(record.severity_number).unwrap_or(0));
    w.string(3, record.severity_text);
    w.message(5, |v| any_value(v, &AttributeValue::Text(record.body.clone())));
    key_values(w, 6, &record.attributes);
    w.bytes(9, &id_bytes(record.trace_id.as_deref().unwrap_or_default()));
    w.bytes(10, &id_bytes(record.span_id.as_deref().unwrap_or_default()));
    w.fixed64(11, record.time_unix_nanos);
}

// ---------------------------------------------------------------------------------------------------------------- OTLP JSON

fn json_any(value: &AttributeValue) -> Value {
    match value {
        AttributeValue::Text(s) => pso_json::object! { "stringValue" => s.as_str() },
        AttributeValue::Bool(b) => pso_json::object! { "boolValue" => *b },
        AttributeValue::Int(i) => pso_json::object! { "intValue" => i.to_string() },
        AttributeValue::Double(d) => {
            // a value JSON cannot hold (NaN, infinity) is sent as its text rather than breaking the request
            pso_json::Number::from_f64(*d).map_or_else(
                || pso_json::object! { "stringValue" => d.to_string() },
                |n| pso_json::object! { "doubleValue" => Value::Number(n) },
            )
        }
    }
}

fn json_attributes(attributes: &[(String, AttributeValue)]) -> Value {
    Value::Array(attributes.iter().map(|(k, v)| pso_json::object! { "key" => k.as_str(), "value" => json_any(v) }).collect())
}

fn json_scope() -> Value {
    pso_json::object! { "name" => SCOPE, "version" => VERSION }
}

/// `ExportTraceServiceRequest` in the OTLP JSON mapping.
pub fn traces_json(resource: &Resource, spans: &[SpanData]) -> Vec<u8> {
    let spans: Vec<Value> = spans.iter().map(span_json).collect();
    let scope_spans = pso_json::object! { "scope" => json_scope(), "spans" => Value::Array(spans) };
    let resource_spans = pso_json::object! {
        "resource" => pso_json::object! { "attributes" => json_attributes(&resource.attributes) },
        "scopeSpans" => Value::Array(vec![scope_spans]),
    };
    pso_json::object! { "resourceSpans" => Value::Array(vec![resource_spans]) }.to_json_string().into_bytes()
}

fn span_json(span: &SpanData) -> Value {
    let mut o = Map::new();
    o.insert("traceId", Value::from(span.trace_id.as_str()));
    o.insert("spanId", Value::from(span.span_id.as_str()));
    if let Some(state) = &span.trace_state {
        o.insert("traceState", Value::from(state.as_str()));
    }
    if let Some(parent) = &span.parent_span_id {
        o.insert("parentSpanId", Value::from(parent.as_str()));
    }
    o.insert("name", Value::from(span.name.as_str()));
    o.insert("kind", Value::from(i64::from(span.kind.otlp())));
    o.insert("startTimeUnixNano", Value::from(span.start_unix_nanos.to_string()));
    o.insert("endTimeUnixNano", Value::from(span.end_unix_nanos.to_string()));
    o.insert("attributes", json_attributes(&span.attributes));
    if span.error {
        o.insert("status", pso_json::object! { "code" => 2_i64 });
    }
    Value::Object(o)
}

/// `ExportLogsServiceRequest` in the OTLP JSON mapping.
pub fn logs_json(resource: &Resource, records: &[LogRecord]) -> Vec<u8> {
    let records: Vec<Value> = records.iter().map(record_json).collect();
    let scope_logs = pso_json::object! { "scope" => json_scope(), "logRecords" => Value::Array(records) };
    let resource_logs = pso_json::object! {
        "resource" => pso_json::object! { "attributes" => json_attributes(&resource.attributes) },
        "scopeLogs" => Value::Array(vec![scope_logs]),
    };
    pso_json::object! { "resourceLogs" => Value::Array(vec![resource_logs]) }.to_json_string().into_bytes()
}

fn record_json(record: &LogRecord) -> Value {
    let mut o = Map::new();
    o.insert("timeUnixNano", Value::from(record.time_unix_nanos.to_string()));
    o.insert("observedTimeUnixNano", Value::from(record.time_unix_nanos.to_string()));
    o.insert("severityNumber", Value::from(i64::from(record.severity_number)));
    o.insert("severityText", Value::from(record.severity_text));
    o.insert("body", pso_json::object! { "stringValue" => record.body.as_str() });
    o.insert("attributes", json_attributes(&record.attributes));
    if let Some(id) = &record.trace_id {
        o.insert("traceId", Value::from(id.as_str()));
    }
    if let Some(id) = &record.span_id {
        o.insert("spanId", Value::from(id.as_str()));
    }
    Value::Object(o)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pso_core::trace::SpanKind;

    fn span() -> SpanData {
        SpanData {
            trace_id: "0af7651916cd43dd8448eb211c80319c".to_owned(),
            span_id: "b7ad6b7169203331".to_owned(),
            parent_span_id: None,
            trace_state: None,
            name: "GET /x".to_owned(),
            kind: SpanKind::Server,
            start_unix_nanos: 1,
            end_unix_nanos: 2,
            attributes: vec![("n".to_owned(), AttributeValue::Int(-1))],
            error: true,
        }
    }

    #[test]
    fn varints_and_negative_integers() {
        let mut w = Writer::default();
        w.varint(300);
        assert_eq!(w.buf, [0xac, 0x02]);
        let mut w = Writer::default();
        any_value(&mut w, &AttributeValue::Int(-1));
        assert_eq!(w.buf, [0x18, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
    }

    #[test]
    fn a_span_in_protobuf() {
        let mut w = Writer::default();
        span_protobuf(&mut w, &span());
        let mut expected = vec![0x0a, 16];
        expected.extend(id_bytes("0af7651916cd43dd8448eb211c80319c"));
        expected.extend([0x12, 8]);
        expected.extend(id_bytes("b7ad6b7169203331"));
        expected.extend([0x2a, 6]);
        expected.extend(b"GET /x");
        expected.extend([0x30, 2]); // kind SERVER
        expected.extend([0x39, 1, 0, 0, 0, 0, 0, 0, 0]); // start
        expected.extend([0x41, 2, 0, 0, 0, 0, 0, 0, 0]); // end
        // attributes: KeyValue { key "n", value AnyValue { int_value -1 } }
        expected.extend([0x4a, 16, 0x0a, 1, b'n', 0x12, 11, 0x18, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]);
        expected.extend([0x7a, 2, 0x18, 2]); // status ERROR
        assert_eq!(w.buf, expected);
    }

    #[test]
    fn a_span_in_json() {
        let text = String::from_utf8(traces_json(&Resource::of_service("billing"), &[span()])).unwrap_or_default();
        assert!(
            text.starts_with(r#"{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"billing"}}"#)
        );
        assert!(text.contains(r#""spans":[{"traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"b7ad6b7169203331","name":"GET /x","kind":2,"startTimeUnixNano":"1","endTimeUnixNano":"2","attributes":[{"key":"n","value":{"intValue":"-1"}}],"status":{"code":2}}]"#), "{text}");
    }

    #[test]
    fn ids_that_are_not_hexadecimal_are_left_out() {
        assert_eq!(id_bytes("0a"), [0x0a]);
        assert_eq!(id_bytes("zz"), Vec::<u8>::new());
        assert_eq!(id_bytes("abc"), Vec::<u8>::new());
    }
}
