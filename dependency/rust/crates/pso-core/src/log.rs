//! Structured logs: one JSON object per line on standard output (`ts, level, logger, message, service, correlationId, traceId` and the
//! event's fields), or plain text for a terminal. Messages and string fields are redacted before they are written.

use std::fmt::Write as _;
use std::io::Write;
use std::sync::Mutex;

use pso_json::{Map, Value};

use crate::config::{LogFormat, LogLevel};
use crate::redact::redact;
use crate::time::Timestamp;

/// The request a log line belongs to.
#[derive(Clone, Copy, Debug, Default)]
pub struct LogContext<'a> {
    /// The correlation id of the request.
    pub correlation_id: Option<&'a str>,
    /// The W3C trace id of the request.
    pub trace_id: Option<&'a str>,
}

/// Writes log lines for one service. Lines are written whole, one at a time, so concurrent requests never interleave within a line.
pub struct Logger {
    service: String,
    level: LogLevel,
    format: LogFormat,
    sink: Mutex<Box<dyn Write + Send>>,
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
        Logger { service: service.to_owned(), level, format, sink: Mutex::new(sink) }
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
        let mut line = match self.format {
            LogFormat::Json => self.json_line(level, logger, message, context, fields),
            LogFormat::Text => text_line(level, logger, message, context, fields),
        };
        line.push('\n');
        let mut sink = self.sink.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        // a log line that cannot be written has nowhere else to go; the request it describes is not failed for it
        let _ = sink.write_all(line.as_bytes()).and_then(|()| sink.flush());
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

    fn json_line(
        &self,
        level: LogLevel,
        logger: &str,
        message: &str,
        context: Option<&LogContext<'_>>,
        fields: &[(&str, Value)],
    ) -> String {
        let mut o = Map::with_capacity(7 + fields.len());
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
        for (key, value) in fields {
            if !o.contains_key(key) {
                o.insert(*key, redact_value(value));
            }
        }
        Value::Object(o).to_json_string()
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
