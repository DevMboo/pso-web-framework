//! Spans of a service, with the rules every PSO runtime shares (W3C Trace Context, the OpenTelemetry span kinds and attribute names).
//!
//! - A span is always created, so that its ids propagate (`traceparent`) and log lines carry them; it is **recorded** only when the
//!   [`Tracer`] exports (`OTEL_EXPORTER_OTLP_ENDPOINT`) and the trace is sampled. A trace that arrives unsampled (flag `00`) is
//!   continued with its flag and never recorded; a new trace is sampled.
//! - A span ends when it is dropped, so an early return still ends it. A finished span goes to a bounded queue that the exporter
//!   drains; when the queue is full the span is counted and dropped, never waited for.
//! - Spans hold the method, the route template, the path, the status, the peer service and the event type and channel: never bodies,
//!   headers, query strings or credentials (the callers set the attributes; this module adds none).

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::correlation::TraceParent;
use crate::ids::random_hex;

/// How many finished spans (or log records) wait for the exporter at most.
pub const QUEUE_CAPACITY: usize = 2048;

/// The longest `tracestate` kept (W3C: 512 characters); a longer or malformed one is dropped, never forwarded.
const MAX_TRACE_STATE: usize = 512;

/// What a span stands for (the OpenTelemetry kinds PSO uses).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpanKind {
    /// An incoming request.
    Server,
    /// A call to another service.
    Client,
    /// A publication of an event.
    Producer,
    /// One delivery of an event to its handlers.
    Consumer,
}

impl SpanKind {
    /// The OTLP enumeration value (`SPAN_KIND_SERVER` = 2 ... `SPAN_KIND_CONSUMER` = 5).
    pub fn otlp(self) -> i32 {
        match self {
            SpanKind::Server => 2,
            SpanKind::Client => 3,
            SpanKind::Producer => 4,
            SpanKind::Consumer => 5,
        }
    }
}

/// The value of a span or log attribute.
#[derive(Clone, Debug, PartialEq)]
pub enum AttributeValue {
    /// Text.
    Text(String),
    /// A whole number.
    Int(i64),
    /// A number with a fraction.
    Double(f64),
    /// A flag.
    Bool(bool),
}

impl From<&str> for AttributeValue {
    fn from(value: &str) -> AttributeValue {
        AttributeValue::Text(value.to_owned())
    }
}

impl From<String> for AttributeValue {
    fn from(value: String) -> AttributeValue {
        AttributeValue::Text(value)
    }
}

impl From<i64> for AttributeValue {
    fn from(value: i64) -> AttributeValue {
        AttributeValue::Int(value)
    }
}

impl From<u32> for AttributeValue {
    fn from(value: u32) -> AttributeValue {
        AttributeValue::Int(i64::from(value))
    }
}

impl From<u16> for AttributeValue {
    fn from(value: u16) -> AttributeValue {
        AttributeValue::Int(i64::from(value))
    }
}

impl From<bool> for AttributeValue {
    fn from(value: bool) -> AttributeValue {
        AttributeValue::Bool(value)
    }
}

/// A finished span, as the exporter sends it.
#[derive(Clone, Debug, PartialEq)]
pub struct SpanData {
    /// 32 lower-case hexadecimal digits.
    pub trace_id: String,
    /// 16 lower-case hexadecimal digits.
    pub span_id: String,
    /// The span this one is a child of (`None`: the root of its trace in this service).
    pub parent_span_id: Option<String>,
    /// The W3C `tracestate` that came with the parent.
    pub trace_state: Option<String>,
    /// The name (`GET /products/{id}`, `orders publish`).
    pub name: String,
    /// The kind.
    pub kind: SpanKind,
    /// When it started, in nanoseconds since the Unix epoch.
    pub start_unix_nanos: u64,
    /// When it ended.
    pub end_unix_nanos: u64,
    /// Its attributes, in the order they were set (a key set again keeps its first place).
    pub attributes: Vec<(String, AttributeValue)>,
    /// Whether it failed (OTLP status `ERROR`); the cause is the `error.type` attribute, never a message.
    pub error: bool,
}

/// A bounded first-in first-out queue shared by the code that produces items and the exporter that drains them.
#[derive(Debug)]
pub struct Queue<T> {
    items: Mutex<VecDeque<T>>,
    capacity: usize,
    dropped: AtomicU64,
}

impl<T> Queue<T> {
    /// A queue of at most `capacity` items.
    pub fn new(capacity: usize) -> Queue<T> {
        Queue { items: Mutex::new(VecDeque::new()), capacity, dropped: AtomicU64::new(0) }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, VecDeque<T>> {
        self.items.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Adds `item`, or counts it as dropped when the queue is full.
    pub fn push(&self, item: T) {
        let mut items = self.lock();
        if items.len() >= self.capacity {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        } else {
            items.push_back(item);
        }
    }

    /// Takes up to `max` items, oldest first.
    pub fn drain(&self, max: usize) -> Vec<T> {
        let mut items = self.lock();
        let n = max.min(items.len());
        items.drain(..n).collect()
    }

    /// The items waiting.
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    /// Whether no item is waiting.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The items dropped because the queue was full, since it was made.
    pub fn dropped(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// Makes the spans of a service; cheap to clone. [`Tracer::off`] (the default) creates spans that propagate but are never recorded.
#[derive(Clone, Debug, Default)]
pub struct Tracer {
    queue: Option<Arc<Queue<SpanData>>>,
}

impl Tracer {
    /// A tracer that records nothing: spans still have ids, so the trace context propagates and log lines carry it.
    pub fn off() -> Tracer {
        Tracer { queue: None }
    }

    /// A tracer that puts every finished sampled span in `queue`.
    pub fn recording(queue: Arc<Queue<SpanData>>) -> Tracer {
        Tracer { queue: Some(queue) }
    }

    /// Whether spans are recorded.
    pub fn is_recording(&self) -> bool {
        self.queue.is_some()
    }

    /// Starts a span: a child of `parent` (a `traceparent` header value, ignored when it is not valid) or the root of a new sampled
    /// trace. `trace_state` is the `tracestate` that came with the parent.
    pub fn start(&self, name: impl Into<String>, kind: SpanKind, parent: Option<&str>, trace_state: Option<&str>) -> Span {
        let parent = parent.and_then(TraceParent::parse);
        let context = new_context(parent.as_ref());
        let sampled = context.flags.as_bytes().get(1).is_some_and(|d| d.is_ascii_hexdigit() && hex_value(*d) & 1 == 1);
        let trace_state = parent.as_ref().and(trace_state).filter(|s| valid_trace_state(s)).map(str::to_owned);
        Span {
            context,
            parent_span_id: parent.map(|p| p.span_id),
            trace_state,
            name: name.into(),
            kind,
            start: unix_nanos(),
            attributes: Vec::new(),
            error: false,
            queue: if sampled { self.queue.clone() } else { None },
        }
    }
}

fn hex_value(digit: u8) -> u8 {
    match digit {
        b'0'..=b'9' => digit - b'0',
        b'a'..=b'f' => digit - b'a' + 10,
        b'A'..=b'F' => digit - b'A' + 10,
        _ => 0,
    }
}

/// The ids of a new span. When the random source fails (it does not on a working system) the span gets fixed unsampled ids, so it
/// propagates nothing misleading and is never recorded.
fn new_context(parent: Option<&TraceParent>) -> TraceParent {
    let fallback = || TraceParent { trace_id: "0".repeat(31) + "1", span_id: "0".repeat(15) + "1", flags: "00".to_owned() };
    let Ok(span_id) = random_hex(8) else { return fallback() };
    match parent {
        Some(p) => TraceParent { span_id, ..p.clone() },
        None => match random_hex(16) {
            Ok(trace_id) => TraceParent { trace_id, span_id, flags: "01".to_owned() },
            Err(_) => fallback(),
        },
    }
}

/// Whether a `tracestate` may be forwarded: at most 512 visible ASCII characters (W3C), not empty.
pub fn valid_trace_state(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= MAX_TRACE_STATE && value.bytes().all(|b| (b' '..=b'~').contains(&b))
}

/// Nanoseconds since the Unix epoch (0 when the clock is before it).
pub fn unix_nanos() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
}

/// A span being measured; it ends (and is recorded, when its tracer records) when it is dropped.
#[derive(Debug)]
pub struct Span {
    context: TraceParent,
    parent_span_id: Option<String>,
    trace_state: Option<String>,
    name: String,
    kind: SpanKind,
    start: u64,
    attributes: Vec<(String, AttributeValue)>,
    error: bool,
    queue: Option<Arc<Queue<SpanData>>>,
}

impl Span {
    /// The span's own trace context.
    pub fn context(&self) -> &TraceParent {
        &self.context
    }

    /// The `traceparent` header value that makes the next hop a child of this span.
    pub fn traceparent(&self) -> String {
        self.context.header()
    }

    /// The `tracestate` that travels with this span's trace.
    pub fn trace_state(&self) -> Option<&str> {
        self.trace_state.as_deref()
    }

    /// The trace id.
    pub fn trace_id(&self) -> &str {
        &self.context.trace_id
    }

    /// The span id.
    pub fn span_id(&self) -> &str {
        &self.context.span_id
    }

    /// Whether the span will be recorded.
    pub fn is_recording(&self) -> bool {
        self.queue.is_some()
    }

    /// Sets an attribute (a key set again is replaced in place).
    pub fn set(&mut self, key: &str, value: impl Into<AttributeValue>) {
        if self.queue.is_none() {
            return;
        }
        let value = value.into();
        match self.attributes.iter_mut().find(|(k, _)| k == key) {
            Some((_, v)) => *v = value,
            None => self.attributes.push((key.to_owned(), value)),
        }
    }

    /// Renames the span (a server span takes its route template once it is known).
    pub fn rename(&mut self, name: impl Into<String>) {
        self.name = name.into();
    }

    /// Marks the span as failed: status `ERROR` and `error.type` (an error code or kind, never a message).
    pub fn fail(&mut self, error_type: &str) {
        self.error = true;
        self.set("error.type", error_type);
    }

    /// Ends the span now.
    pub fn end(self) {}
}

impl Drop for Span {
    fn drop(&mut self) {
        let Some(queue) = self.queue.take() else { return };
        queue.push(SpanData {
            trace_id: std::mem::take(&mut self.context.trace_id),
            span_id: std::mem::take(&mut self.context.span_id),
            parent_span_id: self.parent_span_id.take(),
            trace_state: self.trace_state.take(),
            name: std::mem::take(&mut self.name),
            kind: self.kind,
            start_unix_nanos: self.start,
            end_unix_nanos: unix_nanos().max(self.start),
            attributes: std::mem::take(&mut self.attributes),
            error: self.error,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PARENT: &str = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

    fn recording() -> (Tracer, Arc<Queue<SpanData>>) {
        let queue = Arc::new(Queue::new(4));
        (Tracer::recording(Arc::clone(&queue)), queue)
    }

    #[test]
    fn a_child_keeps_the_trace_and_gets_a_new_span_id() {
        let (tracer, queue) = recording();
        let mut span = tracer.start("GET", SpanKind::Server, Some(PARENT), Some("vendor=1"));
        assert_eq!(span.trace_id(), "0af7651916cd43dd8448eb211c80319c");
        assert_ne!(span.span_id(), "b7ad6b7169203331");
        assert!(span.traceparent().ends_with("-01"));
        span.set("http.request.method", "GET");
        span.set("http.request.method", "HEAD");
        span.fail("internal_error");
        drop(span);
        let spans = queue.drain(10);
        assert_eq!(spans.len(), 1);
        let s = &spans[0];
        assert_eq!(s.parent_span_id.as_deref(), Some("b7ad6b7169203331"));
        assert_eq!(s.trace_state.as_deref(), Some("vendor=1"));
        assert_eq!(s.kind, SpanKind::Server);
        assert!(s.error);
        assert_eq!(s.attributes[0], ("http.request.method".to_owned(), AttributeValue::from("HEAD")));
        assert_eq!(s.attributes[1], ("error.type".to_owned(), AttributeValue::from("internal_error")));
        assert!(s.end_unix_nanos >= s.start_unix_nanos);
    }

    #[test]
    fn a_new_trace_is_sampled_and_an_invalid_parent_starts_one() {
        let (tracer, queue) = recording();
        let span = tracer.start("GET", SpanKind::Server, Some("00-00000000000000000000000000000000-b7ad6b7169203331-01"), Some("a=b"));
        assert!(span.traceparent().ends_with("-01"));
        assert_eq!(span.trace_state(), None, "a tracestate without a valid parent is not kept");
        drop(span);
        assert_eq!(queue.drain(10)[0].parent_span_id, None);
    }

    #[test]
    fn an_unsampled_trace_propagates_but_is_not_recorded() {
        let (tracer, queue) = recording();
        let span = tracer.start("GET", SpanKind::Server, Some("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00"), None);
        assert!(span.traceparent().ends_with("-00"));
        assert!(!span.is_recording());
        drop(span);
        assert!(queue.is_empty());
    }

    #[test]
    fn a_tracer_that_is_off_records_nothing() {
        let span = Tracer::off().start("GET", SpanKind::Client, Some(PARENT), None);
        assert_eq!(span.trace_id(), "0af7651916cd43dd8448eb211c80319c");
        assert!(!span.is_recording());
    }

    #[test]
    fn a_full_queue_drops_and_counts() {
        let (tracer, queue) = recording();
        for _ in 0..6 {
            tracer.start("x", SpanKind::Producer, None, None).end();
        }
        assert_eq!(queue.len(), 4);
        assert_eq!(queue.dropped(), 2);
        assert_eq!(queue.drain(3).len(), 3);
        assert_eq!(queue.len(), 1);
    }

    #[test]
    fn trace_state_rules() {
        assert!(valid_trace_state("congo=t61rcWkgMzE,rojo=00f067aa0ba902b7"));
        assert!(!valid_trace_state(""));
        assert!(!valid_trace_state("a=\u{1}"));
        assert!(!valid_trace_state(&"a".repeat(513)));
    }
}
