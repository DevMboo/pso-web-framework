//! Structured logs: one JSON object per line on standard output (`ts, level, logger, message, service, correlationId, traceId, spanId`
//! and the event's fields), or plain text for a terminal. Messages and string fields are redacted before they are written.
//!
//! With [`Logger::export_to`] (`PSO_OTEL_LOGS=true` and an OTLP endpoint) every line written is also put, as an OTLP log record, in a
//! bounded queue the exporter drains: the same redacted message and fields, the OpenTelemetry severity (`debug` 5, `info` 9, `warn`
//! 13, `error` 17) and the trace and span ids of the line. A line below the level is neither written nor exported, and the exporter's
//! own lines (`pso.otel`) are never exported (a failed export logged and exported again would loop).

use std::fmt::Write as _;
use std::io::Write;
use std::sync::{Arc, Mutex, OnceLock};

use pso_json::{Map, Value};

use crate::config::{LogFormat, LogLevel};
use crate::redact::redact;
use crate::time::Timestamp;
use crate::trace::{AttributeValue, Queue, unix_nanos};

/// The component whose lines are never exported: the exporter's own.
pub const EXPORTER_LOGGER: &str = "pso.otel";

/// The request a log line belongs to.
#[derive(Clone, Copy, Debug, Default)]
pub struct LogContext<'a> {
    /// The correlation id of the request.
    pub correlation_id: Option<&'a str>,
    /// The W3C trace id of the request.
    pub trace_id: Option<&'a str>,
    /// The span the line belongs to (the request's server span, a consumer span).
    pub span_id: Option<&'a str>,
}

/// One exported log line (an OTLP log record).
#[derive(Clone, Debug, PartialEq)]
pub struct LogRecord {
    /// When it was written, in nanoseconds since the Unix epoch.
    pub time_unix_nanos: u64,
    /// The OpenTelemetry severity number.
    pub severity_number: i32,
    /// The level name in upper case (`INFO`).
    pub severity_text: &'static str,
    /// The redacted message.
    pub body: String,
    /// The redacted members of the line other than `ts`, `level` and `message` (objects and arrays as their JSON text).
    pub attributes: Vec<(String, AttributeValue)>,
    /// The trace id of the line.
    pub trace_id: Option<String>,
    /// The span id of the line.
    pub span_id: Option<String>,
}

/// Writes log lines for one service. Lines are written whole, one at a time, so concurrent requests never interleave within a line.
pub struct Logger {
    service: String,
    level: LogLevel,
    format: LogFormat,
    sink: Mutex<Box<dyn Write + Send>>,
    export: OnceLock<Arc<Queue<LogRecord>>>,
}

impl std::fmt::Debug for Logger {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Logger")
            .field("service", &self.service)
            .field("level", &self.level)
            .field("format", &self.format)
            .finish_non_exhaustive()
    }
}

impl Logger {
    /// A logger writing to standard output.
    pub fn stdout(service: &str, level: LogLevel, format: LogFormat) -> Logger {
        Logger::with_sink(service, level, format, Box::new(std::io::stdout()))
    }

    /// A logger writing to `sink` (tests, files).
    pub fn with_sink(service: &str, level: LogLevel, format: LogFormat, sink: Box<dyn Write + Send>) -> Logger {
        Logger { service: service.to_owned(), level, format, sink: Mutex::new(sink), export: OnceLock::new() }
    }

    /// Also puts every line written in `queue`, as an OTLP log record (once; a second call changes nothing).
    pub fn export_to(&self, queue: Arc<Queue<LogRecord>>) {
        let _ = self.export.set(queue);
    }

    /// The service name of the lines.
    pub fn service(&self) -> &str {
        &self.service
    }

    /// Whether lines of `level` are written.
    pub fn enabled(&self, level: LogLevel) -> bool {
        level >= self.level
    }

    /// Writes one line. `logger` names the component (`pso.http`, `app.orders`); `fields` are added after the standard members, except
    /// those that would replace one.
    pub fn log(&self, level: LogLevel, logger: &str, message: &str, context: Option<&LogContext<'_>>, fields: &[(&str, Value)]) {
        if !self.enabled(level) {
            return;
        }
        let object = self.json_object(level, logger, message, context, fields);
        let mut line = match self.format {
            LogFormat::Json => Value::Object(object.clone()).to_json_string(),
            LogFormat::Text => text_line(level, logger, message, context, fields),
        };
        line.push('\n');
        {
            let mut sink = self.sink.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            // a log line that cannot be written has nowhere else to go; the request it describes is not failed for it
            let _ = sink.write_all(line.as_bytes()).and_then(|()| sink.flush());
        }
        if let Some(queue) = self.export.get()
            && logger != EXPORTER_LOGGER
        {
            queue.push(record(level, object, context));
        }
    }

    /// An `info` line.
    pub fn info(&self, logger: &str, message: &str, fields: &[(&str, Value)]) {
        self.log(LogLevel::Info, logger, message, None, fields);
    }

    /// A `warn` line.
    pub fn warn(&self, logger: &str, message: &str, fields: &[(&str, Value)]) {
        self.log(LogLevel::Warn, logger, message, None, fields);
    }

    /// An `error` line.
    pub fn error(&self, logger: &str, message: &str, fields: &[(&str, Value)]) {
        self.log(LogLevel::Error, logger, message, None, fields);
    }

    fn json_object(&self, level: LogLevel, logger: &str, message: &str, context: Option<&LogContext<'_>>, fields: &[(&str, Value)]) -> Map {
        let mut o = Map::with_capacity(8 + fields.len());
        o.insert("ts", Value::String(Timestamp::now().to_string()));
        o.insert("level", Value::from(level.name()));
        o.insert("logger", Value::from(logger));
        o.insert("message", Value::String(redact(message)));
        o.insert("service", Value::from(self.service.as_str()));
        if let Some(id) = context.and_then(|c| c.correlation_id) {
            o.insert("correlationId", Value::from(id));
        }
        if let Some(id) = context.and_then(|c| c.trace_id) {
            o.insert("traceId", Value::from(id));
        }
        if let Some(id) = context.and_then(|c| c.span_id) {
            o.insert("spanId", Value::from(id));
        }
        for (key, value) in fields {
            if !o.contains_key(key) {
                o.insert(*key, redact_value(value));
            }
        }
        o
    }
}

/// The OTLP record of a line: its members (already redacted) other than the time, the level and the message become attributes.
fn record(level: LogLevel, object: Map, context: Option<&LogContext<'_>>) -> LogRecord {
    let (severity_number, severity_text) = match level {
        LogLevel::Debug => (5, "DEBUG"),
        LogLevel::Info => (9, "INFO"),
        LogLevel::Warn => (13, "WARN"),
        LogLevel::Error => (17, "ERROR"),
    };
    let mut body = String::new();
    let mut attributes = Vec::with_capacity(object.len());
    for (key, value) in object {
        match (key.as_str(), value) {
            ("message", Value::String(m)) => body = m,
            ("ts" | "level", _) | (_, Value::Null) => {}
            (_, Value::String(s)) => attributes.push((key, AttributeValue::Text(s))),
            (_, Value::Bool(b)) => attributes.push((key, AttributeValue::Bool(b))),
            (_, Value::Number(n)) => {
                let value = n.as_i64().map_or_else(|| AttributeValue::Double(n.as_f64()), AttributeValue::Int);
                attributes.push((key, value));
            }
            (_, other) => attributes.push((key, AttributeValue::Text(redact(&other.to_json_string())))),
        }
    }
    LogRecord {
        time_unix_nanos: unix_nanos(),
        severity_number,
        severity_text,
        body,
        attributes,
        trace_id: context.and_then(|c| c.trace_id).map(str::to_owned),
        span_id: context.and_then(|c| c.span_id).map(str::to_owned),
    }
}

fn text_line(level: LogLevel, logger: &str, message: &str, context: Option<&LogContext<'_>>, fields: &[(&str, Value)]) -> String {
    let mut line = format!("{} {} {} {}", Timestamp::now(), level.name().to_ascii_uppercase(), logger, redact(message));
    if let Some(id) = context.and_then(|c| c.correlation_id) {
        let _ = write!(line, " correlationId={id}");
    }
    for (key, value) in fields {
        let shown = match redact_value(value) {
            Value::String(s) => s,
            other => other.to_json_string(),
        };
        let _ = write!(line, " {key}={shown}");
    }
    line
}

fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact(s)),
        other => other.clone(),
    }
}
