//! The canonical PSO Dispatch envelope (version 1), identical in every runtime.
//!
//! The members are written in a fixed order and the payload's keys are sorted by UTF-16 code units, so the same event has the same
//! bytes in every runtime: those bytes are what a signature covers. No type name of any runtime ever appears in a message, and an
//! envelope with a member it does not define is refused, so metadata cannot carry data.

use pso_core::{Timestamp, Uuid};
use pso_json::{Limits, Map, Value};

use crate::{DispatchError, utf16_len};

/// The largest message accepted or written, in bytes.
pub const MAX_BYTES: usize = 1_048_576;
/// The longest identifier, name or timestamp, in UTF-16 code units.
pub const MAX_META_LENGTH: usize = 256;
/// The deepest nesting of the payload.
pub const MAX_PAYLOAD_DEPTH: usize = 32;
/// The only content type of version 1.
pub const CONTENT_TYPE: &str = "application/json";

const FIELDS: [&str; 11] =
    ["envelopeVersion", "id", "type", "version", "source", "occurredAt", "correlationId", "causationId", "trace", "contentType", "payload"];

/// W3C trace context carried by an event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trace {
    /// The `traceparent` of the publishing span.
    pub traceparent: String,
    /// The `tracestate`, when there is one.
    pub tracestate: Option<String>,
}

/// An event as it travels.
#[derive(Clone, Debug, PartialEq)]
pub struct Envelope {
    /// The event id (consumers deduplicate on it).
    pub id: String,
    /// The event type (`orders.placed`).
    pub event_type: String,
    /// The contract version of the payload.
    pub version: u32,
    /// The publishing service, as the envelope CLAIMS it: only a verified signature proves it.
    pub source: String,
    /// When the event happened (RFC 3339, UTC, milliseconds).
    pub occurred_at: String,
    /// The correlation id of the request that caused the event.
    pub correlation_id: String,
    /// The id of the event that caused this one.
    pub causation_id: Option<String>,
    /// The trace context of the publishing span.
    pub trace: Option<Trace>,
    /// The data.
    pub payload: Value,
}

fn is_id(s: &str) -> bool {
    (1..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn lower_word(s: &str) -> bool {
    let mut bytes = s.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase()) && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// `[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+`: dotted lower-case, at least two parts (`users.created`).
pub fn is_event_name(s: &str) -> bool {
    let mut parts = s.split('.');
    let Some(first) = parts.next() else { return false };
    let mut rest = 0;
    for part in parts {
        let mut bytes = part.bytes();
        if !bytes.next().is_some_and(|b| b.is_ascii_lowercase())
            || !bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return false;
        }
        rest += 1;
    }
    lower_word(first) && rest >= 1
}

/// `[a-z][a-z0-9]*(-[a-z0-9]+)*`: a service name (`users-service`).
pub fn is_service_name(s: &str) -> bool {
    let mut parts = s.split('-');
    let Some(first) = parts.next() else { return false };
    lower_word(first) && parts.all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// `[a-z][a-z0-9]*([._-][a-z0-9]+)*`, at most 100 characters: a channel (`orders.events`).
pub fn is_channel_name(s: &str) -> bool {
    if s.len() > 100 {
        return false;
    }
    let bytes = s.as_bytes();
    if !bytes.first().is_some_and(u8::is_ascii_lowercase) {
        return false;
    }
    let mut after_separator = false;
    for &b in &bytes[1..] {
        if matches!(b, b'.' | b'_' | b'-') {
            if after_separator {
                return false;
            }
            after_separator = true;
        } else if b.is_ascii_lowercase() || b.is_ascii_digit() {
            after_separator = false;
        } else {
            return false;
        }
    }
    !after_separator
}

/// `\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z`.
fn is_time(s: &str) -> bool {
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| b.get(r).is_some_and(|x| x.iter().all(u8::is_ascii_digit));
    if b.len() < 20 || !digits(0..4) || b[4] != b'-' || !digits(5..7) || b[7] != b'-' || !digits(8..10) || b[10] != b'T' {
        return false;
    }
    if !digits(11..13) || b[13] != b':' || !digits(14..16) || b[16] != b':' || !digits(17..19) {
        return false;
    }
    match &b[19..] {
        [b'Z'] => true,
        [b'.', fraction @ .., b'Z'] => (1..=9).contains(&fraction.len()) && fraction.iter().all(u8::is_ascii_digit),
        _ => false,
    }
}

/// `[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}`.
fn is_traceparent(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 4
        && [2, 32, 16, 2]
            .iter()
            .zip(&parts)
            .all(|(n, p)| p.len() == *n && p.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
}

fn is_integer(v: Option<&Value>) -> Option<f64> {
    let n = v?.as_number()?;
    n.is_integer().then(|| n.as_f64())
}

fn depth(v: &Value, d: usize) -> usize {
    if d > MAX_PAYLOAD_DEPTH {
        return d;
    }
    match v {
        Value::Array(items) => items.iter().map(|x| depth(x, d + 1)).max().unwrap_or(d),
        Value::Object(map) => map.iter().map(|(_, x)| depth(x, d + 1)).max().unwrap_or(d),
        _ => d,
    }
}

/// The problems of an envelope (empty when it is valid).
pub fn envelope_problems(e: &Value) -> Vec<String> {
    let Some(map) = e.as_object() else {
        return vec!["envelope must be a JSON object".to_owned()];
    };
    let mut p: Vec<String> = map.iter().filter(|(k, _)| !FIELDS.contains(k)).map(|(k, _)| format!("unknown field \"{k}\"")).collect();
    if is_integer(map.get("envelopeVersion")) != Some(1.0) {
        p.push("envelopeVersion must be 1".to_owned());
    }
    let mut text = |key: &str, valid: fn(&str) -> bool, required: bool| match map.get(key) {
        None if required => p.push(format!("{key} is required")),
        Some(v) if !v.as_str().is_some_and(|s| utf16_len(s) <= MAX_META_LENGTH && valid(s)) => p.push(format!("{key} is invalid")),
        _ => {}
    };
    text("id", is_id, true);
    text("type", is_event_name, true);
    text("source", is_service_name, true);
    text("occurredAt", is_time, true);
    text("correlationId", is_id, true);
    text("causationId", is_id, false);
    match is_integer(map.get("version")) {
        Some(v) if v >= 1.0 && v <= f64::from(u32::MAX) => {}
        // refused, never read as another version: a contract version this large is not one any service declares
        Some(v) if v >= 1.0 => p.push(format!("version must be at most {} in this runtime", u32::MAX)),
        _ => p.push("version must be an integer >= 1".to_owned()),
    }
    if map.get("contentType").and_then(Value::as_str) != Some(CONTENT_TYPE) {
        p.push("contentType must be application/json".to_owned());
    }
    match map.get("payload") {
        None => p.push("payload is required".to_owned()),
        Some(payload) if depth(payload, 0) > MAX_PAYLOAD_DEPTH => p.push("payload is nested too deeply".to_owned()),
        Some(_) => {}
    }
    if let Some(trace) = map.get("trace") {
        match trace.as_object() {
            None => p.push("trace must be an object".to_owned()),
            Some(t) => {
                for (k, _) in t.iter().filter(|(k, _)| *k != "traceparent" && *k != "tracestate") {
                    p.push(format!("unknown trace field \"{k}\""));
                }
                if !t.get("traceparent").and_then(Value::as_str).is_some_and(is_traceparent) {
                    p.push("trace.traceparent is invalid".to_owned());
                }
                if t.get("tracestate").is_some_and(|s| s.as_str().is_none_or(|s| utf16_len(s) > 512)) {
                    p.push("trace.tracestate is invalid".to_owned());
                }
            }
        }
    }
    p
}

fn invalid(problems: &[String]) -> DispatchError {
    DispatchError::new("PSO_DISPATCH_ENVELOPE_INVALID", format!("invalid envelope: {}", problems.join("; ")))
}

/// The TypeScript parser drops `__proto__` members; doing the same keeps every runtime's view of a message identical.
fn without_proto(v: Value) -> Value {
    match v {
        Value::Object(map) => {
            Value::Object(map.into_iter().filter(|(k, _)| k != "__proto__").map(|(k, v)| (k, without_proto(v))).collect())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(without_proto).collect()),
        other => other,
    }
}

fn number_u32(v: Option<&Value>) -> u32 {
    v.and_then(Value::as_number).and_then(pso_json::Number::as_i64).and_then(|n| u32::try_from(n).ok()).unwrap_or(0)
}

impl Envelope {
    /// A new event of this service: a random id, the current time, a new correlation id unless one is given.
    ///
    /// # Errors
    /// `PSO_DISPATCH_ENVELOPE_INVALID` when a value breaks the envelope rules; `PSO_DISPATCH_RANDOM` when no random id can be made.
    pub fn create(
        event_type: &str,
        version: u32,
        source: &str,
        payload: Value,
        correlation_id: Option<&str>,
    ) -> Result<Envelope, DispatchError> {
        let random = || {
            Uuid::new_v4()
                .map(|u| u.to_string())
                .map_err(|_| DispatchError::new("PSO_DISPATCH_RANDOM", "the system random generator is unavailable"))
        };
        let envelope = Envelope {
            id: random()?,
            event_type: event_type.to_owned(),
            version,
            source: source.to_owned(),
            occurred_at: Timestamp::now().to_string(),
            correlation_id: match correlation_id {
                Some(c) => c.to_owned(),
                None => random()?,
            },
            causation_id: None,
            trace: None,
            payload,
        };
        let problems = envelope_problems(&envelope.to_wire());
        if problems.is_empty() { Ok(envelope) } else { Err(invalid(&problems)) }
    }

    /// The envelope as a JSON object, members in the wire order (the payload as it was given).
    pub fn to_wire(&self) -> Value {
        let mut o = Map::new()
            .with("envelopeVersion", Value::from(1_i64))
            .with("id", Value::from(self.id.as_str()))
            .with("type", Value::from(self.event_type.as_str()))
            .with("version", Value::from(i64::from(self.version)))
            .with("source", Value::from(self.source.as_str()))
            .with("occurredAt", Value::from(self.occurred_at.as_str()))
            .with("correlationId", Value::from(self.correlation_id.as_str()));
        if let Some(c) = &self.causation_id {
            o.insert("causationId", Value::from(c.as_str()));
        }
        if let Some(t) = &self.trace {
            let mut trace = Map::new().with("traceparent", Value::from(t.traceparent.as_str()));
            if let Some(s) = &t.tracestate {
                trace.insert("tracestate", Value::from(s.as_str()));
            }
            o.insert("trace", Value::Object(trace));
        }
        o.insert("contentType", Value::from(CONTENT_TYPE));
        o.insert("payload", self.payload.clone());
        Value::Object(o)
    }

    /// The canonical bytes: the members in the fixed order, the payload's keys sorted (what a signature covers).
    ///
    /// # Errors
    /// `PSO_DISPATCH_ENVELOPE_INVALID` for an invalid envelope, `PSO_DISPATCH_ENVELOPE_TOO_LARGE` above [`MAX_BYTES`].
    pub fn to_bytes(&self) -> Result<Vec<u8>, DispatchError> {
        let mut wire = self.to_wire();
        let problems = envelope_problems(&wire);
        if !problems.is_empty() {
            return Err(invalid(&problems));
        }
        if let Value::Object(map) = &mut wire {
            map.insert("payload", self.payload.sorted());
        }
        let bytes = wire.to_json_string().into_bytes();
        if bytes.len() > MAX_BYTES {
            return Err(DispatchError::new("PSO_DISPATCH_ENVELOPE_TOO_LARGE", format!("envelope exceeds {MAX_BYTES} bytes")));
        }
        Ok(bytes)
    }

    /// Reads untrusted bytes into an envelope.
    ///
    /// # Errors
    /// `PSO_DISPATCH_ENVELOPE_TOO_LARGE` above `max_bytes`, `PSO_DISPATCH_ENVELOPE_INVALID` for anything that is not a valid envelope.
    pub fn parse(bytes: &[u8], max_bytes: usize) -> Result<Envelope, DispatchError> {
        if bytes.len() > max_bytes {
            return Err(DispatchError::new("PSO_DISPATCH_ENVELOPE_TOO_LARGE", format!("message exceeds {max_bytes} bytes")));
        }
        let limits = Limits { max_depth: MAX_PAYLOAD_DEPTH + 4, ..Limits::default() };
        let value = pso_json::parse_bytes(bytes, limits)
            .map(without_proto)
            .map_err(|_| DispatchError::new("PSO_DISPATCH_ENVELOPE_INVALID", "message is not valid JSON"))?;
        Envelope::from_wire(&value)
    }

    /// An envelope from its JSON object.
    ///
    /// # Errors
    /// `PSO_DISPATCH_ENVELOPE_INVALID` with every problem found.
    pub fn from_wire(value: &Value) -> Result<Envelope, DispatchError> {
        let problems = envelope_problems(value);
        if !problems.is_empty() {
            return Err(invalid(&problems));
        }
        let text = |k: &str| value.get(k).and_then(Value::as_str).unwrap_or_default().to_owned();
        Ok(Envelope {
            id: text("id"),
            event_type: text("type"),
            version: number_u32(value.get("version")),
            source: text("source"),
            occurred_at: text("occurredAt"),
            correlation_id: text("correlationId"),
            causation_id: value.get("causationId").and_then(Value::as_str).map(str::to_owned),
            trace: value.get("trace").map(|t| Trace {
                traceparent: t.get("traceparent").and_then(Value::as_str).unwrap_or_default().to_owned(),
                tracestate: t.get("tracestate").and_then(Value::as_str).map(str::to_owned),
            }),
            payload: value.get("payload").cloned().unwrap_or(Value::Null),
        })
    }
}
