//! The Dispatch runtime of one service, with the semantics of every other runtime.
//!
//! - `publish` validates the payload against the declared contract, builds the canonical envelope, signs it when the service has a
//!   signing key, and returns what the broker acknowledged.
//! - Consumption: envelope and version check, payload validation, event ownership and publisher verification (trust mode,
//!   `require_verified`), an atomic claim on `<group>:<event id>` renewed while the handler runs, retries (in process with back-off,
//!   or handed to the broker's delay topology), and finally `<channel>.dlq` with the headers `x-pso-reason`, `x-pso-attempts`,
//!   `x-pso-group`, `x-pso-original-channel` and `x-pso-dead-letter-id`. A message is acknowledged only after it was handled or
//!   dead-lettered: delivery is at least once, and handling is once per event id within the retention window.
//! - Spans ([`Dispatch::set_tracer`]): `<channel> publish` (PRODUCER, a child of `PublishOptions::traceparent`; the envelope's `trace`
//!   is this span, so a consumer in any runtime continues it) and `<channel> process` (CONSUMER, one per attempt, a child of the
//!   envelope's `trace`, current while the handlers run: [`ConsumeContext::traceparent`]). Attributes: `messaging.system`
//!   (`pso-dispatch`), `messaging.operation.type`, `messaging.destination.name`, `messaging.consumer.group.name`,
//!   `messaging.message.id`, `pso.event.type`, `pso.dispatch.attempt` and `pso.dispatch.outcome` (`ack`, `retry`, `dead_letter`,
//!   `dropped`, `requeued`). A failure is an error span with `error.type` (an error code or the handler's failure name, never a
//!   message); payloads and metadata never become span data. Events stored in the outbox keep the trace of the request that stored
//!   them, and the relay sends the stored bytes unchanged (no relay span).

use std::collections::BTreeMap;
use std::fmt::{self, Write as _};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use pso_core::log::Logger;
use pso_core::trace::{Span, SpanKind, Tracer};
use pso_core::{Timestamp, Uuid};
use pso_json::Value;
use tokio::task::JoinHandle;

use crate::DispatchError;
use crate::envelope::{Envelope, Trace};
use crate::events::{EventDecl, EventRegistry};
use crate::idempotency::{Claim, Idempotency};
use crate::retry::{RetryPolicy, attempt_of, retry_headers};
use crate::settings::{DispatchSettings, IdempotencyStore};
use crate::transport::{
    BoxFuture, Delivery, Headers, Health, OnMessage, Outgoing, PublishResult, Subscription, SubscriptionHandle, Transport,
};
use crate::trust::{SIGNATURE_HEADER, Verdict, producer_allowed};

const LOG: &str = "pso.dispatch";
const NEW: u8 = 0;
const STARTED: u8 = 1;
const STOPPED: u8 = 2;

/// Why a handler did not finish its work: a short name that is safe to log and to put in a dead-letter reason (never a payload).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HandlerError {
    kind: String,
}

impl HandlerError {
    /// A failure named `kind` (`StockUnavailable`).
    pub fn new(kind: impl Into<String>) -> HandlerError {
        HandlerError { kind: kind.into() }
    }

    /// The name.
    pub fn kind(&self) -> &str {
        &self.kind
    }
}

impl fmt::Display for HandlerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.kind)
    }
}

/// Any error becomes its type's name (`DataError`), as the other runtimes report an exception's class: its message may hold data.
impl<E: std::error::Error> From<E> for HandlerError {
    fn from(_: E) -> HandlerError {
        let full = std::any::type_name::<E>();
        let base = full.split('<').next().unwrap_or(full);
        HandlerError::new(base.rsplit("::").next().unwrap_or(base))
    }
}

/// What a handler receives beside the payload.
#[derive(Clone, Debug)]
pub struct ConsumeContext {
    /// The whole envelope (id, source as claimed, correlation id, trace).
    pub envelope: Arc<Envelope>,
    /// This attempt (1 for the first).
    pub attempt: u32,
    /// The consumer group.
    pub group: String,
    /// The publishing service, ONLY when its signature verified: never use `envelope.source` for an authorization decision.
    pub verified_source: Option<String>,
    /// The `traceparent` of this attempt's consumer span: what a call or a publication made by the handler carries.
    pub traceparent: String,
    /// The `tracestate` of the trace.
    pub trace_state: Option<String>,
}

impl ConsumeContext {
    /// The options of an event the handler publishes: the same correlation id, caused by this event, a child of this attempt's span.
    pub fn publish_options(&self) -> PublishOptions {
        PublishOptions {
            correlation_id: Some(self.envelope.correlation_id.clone()),
            causation_id: Some(self.envelope.id.clone()),
            traceparent: Some(self.traceparent.clone()),
            trace_state: self.trace_state.clone(),
            ..PublishOptions::default()
        }
    }
}

/// What a handler returns.
pub type HandlerFuture = Pin<Box<dyn Future<Output = Result<(), HandlerError>> + Send>>;
type HandlerFn = Arc<dyn Fn(Value, ConsumeContext) -> HandlerFuture + Send + Sync>;

/// How a handler is registered.
#[derive(Clone, Debug, Default)]
pub struct HandlerOptions {
    /// The consumer group (default: the service name).
    pub group: Option<String>,
    /// Messages handled at once (default: `PSO_DISPATCH_CONCURRENCY`).
    pub concurrency: Option<u32>,
    /// Only messages whose publisher signature verified reach this handler.
    pub require_verified: bool,
    /// The name shown by `pso dispatch:consumers` and in logs (default: the event and group).
    pub name: Option<String>,
}

struct Registration {
    event: String,
    group: String,
    concurrency: u32,
    name: String,
    require_verified: bool,
    run: HandlerFn,
}

/// How an event is published.
#[derive(Clone, Debug, Default)]
pub struct PublishOptions {
    /// The correlation id (default: a new one). Pass the request's, so the event can be followed back.
    pub correlation_id: Option<String>,
    /// The id of the event that caused this one.
    pub causation_id: Option<String>,
    /// The ordering key (default: the declaration's `key` path of the payload).
    pub key: Option<String>,
    /// The event id (default: a random UUID).
    pub id: Option<String>,
    /// The `traceparent` of the current span (the request's, or the consumer's): the producer span is its child.
    pub traceparent: Option<String>,
    /// The `tracestate` that goes with it.
    pub trace_state: Option<String>,
    /// The publish deadline.
    pub timeout: Option<Duration>,
}

impl PublishOptions {
    /// The options of an event published while handling something traced (a request: `pso::publish_options(&req)`): its
    /// correlation id, and its span as the parent of the producer span (empty values are left out).
    pub fn traced(correlation_id: &str, traceparent: &str, trace_state: Option<&str>) -> PublishOptions {
        let some = |s: &str| (!s.is_empty()).then(|| s.to_owned());
        PublishOptions {
            correlation_id: some(correlation_id),
            traceparent: some(traceparent),
            trace_state: trace_state.map(str::to_owned),
            ..PublishOptions::default()
        }
    }
}

/// A validated event, ready to send or to store in the outbox (these bytes are what is sent).
#[derive(Clone, Debug)]
pub struct Prepared {
    /// The envelope.
    pub envelope: Envelope,
    /// The channel.
    pub channel: String,
    /// The ordering key.
    pub key: Option<String>,
    /// The canonical bytes.
    pub body: Vec<u8>,
}

/// The counters of `/metrics`.
#[derive(Debug, Default)]
pub struct DispatchMetrics {
    published: AtomicU64,
    publish_failed: AtomicU64,
    consumed: AtomicU64,
    failed: AtomicU64,
    retried: AtomicU64,
    dead_lettered: AtomicU64,
    dropped: AtomicU64,
    duplicates: AtomicU64,
    poison: AtomicU64,
    untrusted: AtomicU64,
    unverified: AtomicU64,
    contended: AtomicU64,
    lease_lost: AtomicU64,
}

/// The counters at one moment.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[allow(missing_docs, reason = "each field is the counter of the same name")]
pub struct MetricsSnapshot {
    pub published: u64,
    pub publish_failed: u64,
    pub consumed: u64,
    pub failed: u64,
    pub retried: u64,
    pub dead_lettered: u64,
    pub dropped: u64,
    pub duplicates: u64,
    pub poison: u64,
    pub untrusted: u64,
    pub unverified: u64,
    pub contended: u64,
    pub lease_lost: u64,
}

fn bump(counter: &AtomicU64) {
    counter.fetch_add(1, Ordering::Relaxed);
}

impl DispatchMetrics {
    /// The counters now.
    pub fn snapshot(&self) -> MetricsSnapshot {
        let get = |c: &AtomicU64| c.load(Ordering::Relaxed);
        MetricsSnapshot {
            published: get(&self.published),
            publish_failed: get(&self.publish_failed),
            consumed: get(&self.consumed),
            failed: get(&self.failed),
            retried: get(&self.retried),
            dead_lettered: get(&self.dead_lettered),
            dropped: get(&self.dropped),
            duplicates: get(&self.duplicates),
            poison: get(&self.poison),
            untrusted: get(&self.untrusted),
            unverified: get(&self.unverified),
            contended: get(&self.contended),
            lease_lost: get(&self.lease_lost),
        }
    }
}

/// Consumer lag and dead-letter depth as the broker last reported them.
#[derive(Clone, Debug, Default)]
pub struct BacklogSnapshot {
    /// When the sample finished (RFC 3339).
    pub sampled_at: String,
    /// `(channel, group, lag, pending)`; a value the broker could not give is `None`.
    pub consumers: Vec<(String, String, Option<i64>, Option<i64>)>,
    /// `(dead-letter channel, depth)`.
    pub dead_letters: Vec<(String, Option<i64>)>,
}

struct Inner {
    source: String,
    settings: DispatchSettings,
    transport: Transport,
    registry: EventRegistry,
    idempotency: Idempotency,
    logger: Arc<Logger>,
    handlers: Mutex<Vec<Arc<Registration>>>,
    subscriptions: tokio::sync::Mutex<Vec<SubscriptionHandle>>,
    state: AtomicU8,
    metrics: DispatchMetrics,
    backlog: Mutex<Option<BacklogSnapshot>>,
    backlog_task: Mutex<Option<JoinHandle<()>>>,
    tracer: std::sync::OnceLock<Tracer>,
}

/// The Dispatch runtime of a service. Cheap to clone: every clone is the same runtime.
#[derive(Clone)]
pub struct Dispatch {
    inner: Arc<Inner>,
}

impl fmt::Debug for Dispatch {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Dispatch").field("source", &self.inner.source).field("transport", &self.inner.transport).finish_non_exhaustive()
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn text(s: &str) -> Value {
    Value::from(s)
}

/// A delivery whose event id this consumer holds.
struct Job {
    delivery: Delivery,
    envelope: Arc<Envelope>,
    key: String,
    held: Held,
    verified: Option<String>,
}

/// One attempt in delayed retry mode: its number, the most attempts, and how the handlers ended.
struct Attempt {
    number: u32,
    max: u32,
    outcome: Result<(), String>,
}

/// A claim on an event id, renewed in the background while the handler runs.
struct Held {
    owner: String,
    lost: Arc<AtomicBool>,
    renewal: JoinHandle<()>,
}

impl Held {
    fn stop(&self) {
        self.renewal.abort();
    }
}

enum Acquired {
    Held(Held),
    Done,
    Busy,
}

impl Dispatch {
    /// The runtime of `source` on `transport`, with its declared events.
    pub fn new(
        source: &str,
        settings: DispatchSettings,
        transport: Transport,
        registry: EventRegistry,
        idempotency: Idempotency,
        logger: Arc<Logger>,
    ) -> Dispatch {
        Dispatch {
            inner: Arc::new(Inner {
                source: source.to_owned(),
                settings,
                transport,
                registry,
                idempotency,
                logger,
                handlers: Mutex::new(Vec::new()),
                subscriptions: tokio::sync::Mutex::new(Vec::new()),
                state: AtomicU8::new(NEW),
                metrics: DispatchMetrics::default(),
                backlog: Mutex::new(None),
                backlog_task: Mutex::new(None),
                tracer: std::sync::OnceLock::new(),
            }),
        }
    }

    /// The runtime `settings` describe: the Redis, `RabbitMQ` or Kafka transport, the Redis idempotency store, or the in-process ones (`PSO_DISPATCH_PROVIDER=memory`).
    /// Nothing connects yet: [`Dispatch::start`] does.
    ///
    /// # Errors
    /// `PSO_DISPATCH_CONNECT` and `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE` when a URL cannot be used.
    pub fn from_settings(
        source: &str,
        settings: DispatchSettings,
        registry: EventRegistry,
        logger: Arc<Logger>,
    ) -> Result<Dispatch, DispatchError> {
        let ca = settings.redis_ca_file.clone();
        let transport = match settings.provider.as_str() {
            "redis" => Transport::Redis(crate::transport::redis::RedisTransport::new(&settings.redis_url, ca.as_deref(), source)?),
            "rabbitmq" => Transport::Rabbit(crate::transport::rabbitmq::RabbitTransport::new(
                &settings.rabbitmq_url,
                settings.rabbitmq_ca_file.as_deref(),
                source,
            )?),
            "kafka" => Transport::Kafka(crate::transport::kafka::KafkaTransport::new(
                &settings.kafka.brokers,
                settings.kafka.tls,
                settings.kafka.ca_file.as_deref(),
                source,
                Arc::clone(&logger),
            )?),
            _ => Transport::Memory(Arc::new(crate::transport::memory::MemoryTransport::new())),
        };
        let idempotency = match settings.idempotency_store {
            IdempotencyStore::Redis => Idempotency::redis(&settings.idempotency_redis_url, ca.as_deref())?,
            IdempotencyStore::Memory => Idempotency::memory(),
        };
        Ok(Dispatch::new(source, settings, transport, registry, idempotency, logger))
    }

    /// Makes the producer and consumer spans with `tracer` (once, before [`Dispatch::start`]; without it spans propagate but are
    /// not recorded).
    pub fn set_tracer(&self, tracer: Tracer) {
        let _ = self.inner.tracer.set(tracer);
    }

    fn span(&self, name: String, kind: SpanKind, parent: Option<&str>, trace_state: Option<&str>) -> Span {
        let off = Tracer::off();
        self.inner.tracer.get().unwrap_or(&off).start(name, kind, parent, trace_state)
    }

    /// The service's logger.
    pub fn logger(&self) -> &Logger {
        &self.inner.logger
    }

    /// The service name (the envelopes' source and the default consumer group).
    pub fn source(&self) -> &str {
        &self.inner.source
    }

    /// The transport.
    pub fn transport(&self) -> &Transport {
        &self.inner.transport
    }

    /// The declared events.
    pub fn registry(&self) -> &EventRegistry {
        &self.inner.registry
    }

    /// The settings.
    pub fn settings(&self) -> &DispatchSettings {
        &self.inner.settings
    }

    /// The counters.
    pub fn metrics(&self) -> MetricsSnapshot {
        self.inner.metrics.snapshot()
    }

    /// `(event, group, name)` of every registered handler.
    pub fn consumers(&self) -> Vec<(String, String, String)> {
        lock(&self.inner.handlers).iter().map(|h| (h.event.clone(), h.group.clone(), h.name.clone())).collect()
    }

    /// Registers a handler of a declared event, before [`Dispatch::start`].
    ///
    /// # Errors
    /// `PSO_DISPATCH_STATE` after start, `PSO_DISPATCH_CONSUMER` for an event no `*.events.json` declares.
    pub fn handle<F, Fut>(&self, event: &str, options: HandlerOptions, handler: F) -> Result<(), DispatchError>
    where
        F: Fn(Value, ConsumeContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), HandlerError>> + Send + 'static,
    {
        if self.inner.state.load(Ordering::SeqCst) != NEW {
            return Err(DispatchError::new("PSO_DISPATCH_STATE", "consumers must be registered before start()"));
        }
        if self.inner.registry.get(event).is_none() {
            return Err(DispatchError::new(
                "PSO_DISPATCH_CONSUMER",
                format!("\"{event}\" is not a declared event (dispatch/*.events.json)"),
            ));
        }
        let group = options.group.unwrap_or_else(|| self.inner.source.clone());
        let run: HandlerFn = Arc::new(move |payload, context| -> HandlerFuture { Box::pin(handler(payload, context)) });
        lock(&self.inner.handlers).push(Arc::new(Registration {
            event: event.to_owned(),
            name: options.name.unwrap_or_else(|| format!("{event}@{group}")),
            group,
            concurrency: options.concurrency.unwrap_or(self.inner.settings.concurrency).max(1),
            require_verified: options.require_verified,
            run,
        }));
        Ok(())
    }

    /// Connects and, with `consume`, starts the consumers and the backlog sampler.
    ///
    /// # Errors
    /// `PSO_DISPATCH_TRUST_KEYS`, `PSO_DISPATCH_CONNECT`, `PSO_DISPATCH_SUBSCRIBE`, `PSO_DISPATCH_TOPOLOGY_MISSING`.
    pub async fn start(&self, consume: bool) -> Result<(), DispatchError> {
        if self.inner.state.load(Ordering::SeqCst) != NEW {
            return Ok(());
        }
        let handlers: Vec<Arc<Registration>> = lock(&self.inner.handlers).clone();
        let privileged: Vec<&str> = handlers.iter().filter(|h| h.require_verified).map(|h| h.name.as_str()).collect();
        if consume && !privileged.is_empty() && !self.inner.settings.trust.has_keys() {
            return Err(DispatchError::new(
                "PSO_DISPATCH_TRUST_KEYS",
                format!(
                    "{} require a verified publisher but no verification key is configured: set PSO_DISPATCH_TRUST_KEY_<SERVICE>",
                    privileged.join(", ")
                ),
            ));
        }
        self.inner.transport.connect().await?;
        if consume {
            let policy = &self.inner.settings.retry;
            let tiers = if policy.delayed() { policy.tiers() } else { Vec::new() };
            let mut groups: BTreeMap<(String, String), Vec<Arc<Registration>>> = BTreeMap::new();
            for h in &handlers {
                if let Some(decl) = self.inner.registry.get(&h.event) {
                    groups.entry((decl.channel.clone(), h.group.clone())).or_default().push(Arc::clone(h));
                }
            }
            let mut subscriptions = self.inner.subscriptions.lock().await;
            for ((channel, group), registrations) in groups {
                let concurrency = registrations.iter().map(|h| h.concurrency).max().unwrap_or(1);
                let runtime = self.clone();
                let group_name = group.clone();
                let registrations = Arc::new(registrations);
                let on: OnMessage = Arc::new(move |delivery: Delivery| -> BoxFuture {
                    let runtime = runtime.clone();
                    let group = group_name.clone();
                    let registrations = Arc::clone(&registrations);
                    Box::pin(async move { runtime.process(delivery, &group, &registrations).await })
                });
                let subscription = Subscription {
                    channel,
                    group,
                    concurrency,
                    batch_size: self.inner.settings.batch_size,
                    retry_tiers: tiers.clone(),
                    logger: Arc::clone(&self.inner.logger),
                };
                subscriptions.push(self.inner.transport.subscribe(subscription, on).await?);
            }
        }
        self.inner.state.store(STARTED, Ordering::SeqCst);
        if consume {
            self.start_backlog(self.consumer_targets());
        }
        Ok(())
    }

    /// Stops reading, waits for the handlers that are running (up to the shutdown timeout), then closes the connections.
    pub async fn stop(&self) {
        if self.inner.state.swap(STOPPED, Ordering::SeqCst) == STOPPED {
            return;
        }
        if let Some(task) = lock(&self.inner.backlog_task).take() {
            task.abort();
        }
        let handles: Vec<SubscriptionHandle> = self.inner.subscriptions.lock().await.drain(..).collect();
        for handle in handles {
            handle.stop(self.inner.settings.shutdown_timeout).await;
        }
        self.inner.transport.close().await;
    }

    /// Whether the broker answers.
    pub async fn health(&self) -> Health {
        self.inner.transport.health().await
    }

    // ------------------------------------------------------------------ publishing

    /// Validates and builds the canonical message without sending it (the outbox stores exactly these bytes).
    ///
    /// # Errors
    /// `PSO_DISPATCH_UNKNOWN_EVENT`, `PSO_DISPATCH_NOT_PUBLISHER`, `PSO_DISPATCH_SCHEMA`, `PSO_DISPATCH_ENVELOPE_INVALID`,
    /// `PSO_DISPATCH_ENVELOPE_TOO_LARGE`.
    pub fn prepare(&self, event: &str, payload: Value, options: &PublishOptions) -> Result<Prepared, DispatchError> {
        let decl = self.inner.registry.get(event).ok_or_else(|| {
            DispatchError::new(
                "PSO_DISPATCH_UNKNOWN_EVENT",
                format!("event \"{event}\" is not declared in dispatch/*.events.json: declare it before publishing"),
            )
        })?;
        if !decl.publish {
            return Err(DispatchError::new(
                "PSO_DISPATCH_NOT_PUBLISHER",
                format!("event \"{event}\" is declared as consume-only in this service"),
            ));
        }
        if let Some(schema) = &decl.schema {
            let problems = schema.validate(&payload);
            if !problems.is_empty() {
                let first: Vec<&str> = problems.iter().take(5).map(String::as_str).collect();
                return Err(DispatchError::new(
                    "PSO_DISPATCH_SCHEMA",
                    format!("payload of \"{event}\" violates its schema: {}", first.join("; ")),
                ));
            }
        }
        let key = options.key.clone().or_else(|| decl.key_of(&payload));
        let mut envelope = Envelope::create(event, decl.version, &self.inner.source, payload, options.correlation_id.as_deref())?;
        if let Some(id) = &options.id {
            envelope.id.clone_from(id);
        }
        envelope.causation_id.clone_from(&options.causation_id);
        envelope.trace = options.traceparent.as_ref().map(|t| Trace { traceparent: t.clone(), tracestate: options.trace_state.clone() });
        let body = envelope.to_bytes()?;
        if body.len() > self.inner.settings.max_message_bytes {
            return Err(DispatchError::new(
                "PSO_DISPATCH_ENVELOPE_TOO_LARGE",
                format!("event \"{event}\" exceeds {} bytes", self.inner.settings.max_message_bytes),
            ));
        }
        Ok(Prepared { envelope, channel: decl.channel.clone(), key, body })
    }

    /// The signature header of a message, when this service signs.
    pub fn signature_headers(&self, channel: &str, body: &[u8]) -> Headers {
        let mut headers = Headers::new();
        if let Some(signature) = self.inner.settings.trust.sign(channel, body) {
            headers.insert(SIGNATURE_HEADER.to_owned(), signature);
        }
        headers
    }

    /// Validates, signs and publishes an event; returns what the broker acknowledged.
    ///
    /// # Errors
    /// The errors of [`Dispatch::prepare`], `PSO_DISPATCH_TIMEOUT` and `PSO_DISPATCH_PUBLISH_FAILED`.
    pub async fn publish(&self, event: &str, payload: Value, options: PublishOptions) -> Result<PublishResult, DispatchError> {
        let channel = self.inner.registry.get(event).map_or("unknown", |d| d.channel.as_str());
        let mut span =
            self.span(format!("{channel} publish"), SpanKind::Producer, options.traceparent.as_deref(), options.trace_state.as_deref());
        span.set("messaging.system", "pso-dispatch");
        span.set("messaging.operation.type", "publish");
        span.set("messaging.destination.name", channel);
        span.set("pso.event.type", event);
        // the envelope carries the producer span: a consumer's span is its child
        let options =
            PublishOptions { traceparent: Some(span.traceparent()), trace_state: span.trace_state().map(str::to_owned), ..options };
        let result = match self.prepare(event, payload, &options) {
            Ok(prepared) => {
                span.set("messaging.message.id", prepared.envelope.id.as_str());
                self.send(&prepared.channel, &prepared.body, prepared.key.as_deref(), &prepared.envelope.id, options.timeout).await
            }
            Err(e) => Err(e),
        };
        if let Err(e) = &result {
            span.fail(e.code);
        }
        result
    }

    /// The span of one attempt to handle `envelope`, a child of the envelope's trace.
    fn consumer_span(&self, envelope: &Envelope, channel: &str, group: &str, attempt: u32) -> Span {
        let trace = envelope.trace.as_ref();
        let mut span = self.span(
            format!("{channel} process"),
            SpanKind::Consumer,
            trace.map(|t| t.traceparent.as_str()),
            trace.and_then(|t| t.tracestate.as_deref()),
        );
        span.set("messaging.system", "pso-dispatch");
        span.set("messaging.operation.type", "process");
        span.set("messaging.destination.name", channel);
        span.set("messaging.consumer.group.name", group);
        span.set("messaging.message.id", envelope.id.as_str());
        span.set("pso.event.type", envelope.event_type.as_str());
        span.set("pso.dispatch.attempt", attempt);
        span
    }

    /// Sends stored canonical bytes (the outbox relay): signed now, over the exact bytes sent.
    ///
    /// # Errors
    /// `PSO_DISPATCH_TIMEOUT` and `PSO_DISPATCH_PUBLISH_FAILED`.
    pub async fn send(
        &self,
        channel: &str,
        body: &[u8],
        key: Option<&str>,
        id: &str,
        timeout: Option<Duration>,
    ) -> Result<PublishResult, DispatchError> {
        let headers = self.signature_headers(channel, body);
        match self.inner.transport.publish(Outgoing { channel, body, key, headers: &headers }, Some(id), timeout).await {
            Ok(result) => {
                bump(&self.inner.metrics.published);
                Ok(result)
            }
            Err(e) => {
                bump(&self.inner.metrics.publish_failed);
                Err(e)
            }
        }
    }

    // ------------------------------------------------------------------ consumption

    async fn process(&self, delivery: Delivery, group: &str, handlers: &[Arc<Registration>]) {
        let m = &self.inner.metrics;
        let envelope = match Envelope::parse(&delivery.body, self.inner.settings.max_message_bytes) {
            Ok(e) => Arc::new(e),
            Err(e) => {
                bump(&m.poison);
                {
                    self.dead_letter(delivery, group, 0, e.code).await;
                    return;
                }
            }
        };
        let mine: Vec<&Arc<Registration>> = handlers.iter().filter(|h| h.event == envelope.event_type).collect();
        let Some(decl) = self.inner.registry.get(&envelope.event_type).filter(|_| !mine.is_empty()) else {
            // another event on the same channel: not this group's business
            let _ = self.inner.transport.ack(&delivery).await;
            return;
        };
        if envelope.version != decl.version && !decl.accepts.contains(&envelope.version) {
            bump(&m.poison);
            {
                self.dead_letter(delivery, group, 0, "PSO_DISPATCH_UNSUPPORTED_VERSION").await;
                return;
            }
        }
        if envelope.version == decl.version
            && let Some(schema) = &decl.schema
            && !schema.validate(&envelope.payload).is_empty()
        {
            bump(&m.poison);
            {
                self.dead_letter(delivery, group, 0, "PSO_DISPATCH_SCHEMA").await;
                return;
            }
        }
        let verified = match self.check_publisher(&delivery, decl, &envelope, &mine) {
            Ok(verified) => verified,
            Err(reason) => {
                self.dead_letter(delivery, group, 0, &reason).await;
                return;
            }
        };
        let key = format!("{group}:{}", envelope.id);
        let held = match self.acquire(&key).await {
            Ok(Acquired::Held(held)) => held,
            Ok(Acquired::Done) => {
                bump(&m.duplicates);
                let _ = self.inner.transport.ack(&delivery).await;
                return;
            }
            Ok(Acquired::Busy) => {
                bump(&m.contended);
                Transport::nack(delivery);
                return;
            }
            Err(_) => {
                self.inner.logger.error(
                    LOG,
                    "idempotency store unavailable; the message is not handled and stays with the broker",
                    &[("event", text(&envelope.event_type)), ("id", text(&envelope.id))],
                );
                tokio::time::sleep(Duration::from_millis(250)).await;
                Transport::nack(delivery);
                return;
            }
        };
        let job = Job { delivery, envelope, key, held, verified };
        self.attempts(job, group, &mine).await;
    }

    /// The attempts of a claimed delivery: in process with back-off, or one attempt handed to the broker's delay topology.
    async fn attempts(&self, job: Job, group: &str, mine: &[&Arc<Registration>]) {
        let Job { delivery, envelope, key, held, verified } = job;
        let m = &self.inner.metrics;
        let policy = &self.inner.settings.retry;
        let max_attempts = if policy.enabled { policy.max_attempts.max(1) } else { 1 };
        let first = attempt_of(&delivery.headers, group, max_attempts);
        let context = |attempt, span: &Span| ConsumeContext {
            envelope: Arc::clone(&envelope),
            attempt,
            group: group.to_owned(),
            verified_source: verified.clone(),
            traceparent: span.traceparent(),
            trace_state: span.trace_state().map(str::to_owned),
        };
        let channel = delivery.channel.clone();
        if policy.delayed() {
            let mut span = self.consumer_span(&envelope, &channel, group, first);
            let outcome = self.run_handlers(mine, &envelope, context(first, &span)).await;
            let attempt = Attempt { number: first, max: max_attempts, outcome };
            self.after_delayed_attempt(delivery, group, &envelope, &key, held, attempt, policy, &mut span).await;
            return;
        }
        let mut attempt = first - 1;
        let mut delay = policy.initial_delay_ms;
        let mut last = String::from("error");
        let mut last_span = None;
        while attempt < max_attempts && self.inner.state.load(Ordering::SeqCst) != STOPPED {
            attempt += 1;
            let mut span = self.consumer_span(&envelope, &channel, group, attempt);
            match self.run_handlers(mine, &envelope, context(attempt, &span)).await {
                Ok(()) => {
                    bump(&m.consumed);
                    self.finish(&held, &key, &envelope).await;
                    let _ = self.inner.transport.ack(&delivery).await;
                    span.set("pso.dispatch.outcome", "ack");
                    return;
                }
                Err(kind) => {
                    span.fail(&kind);
                    last = kind;
                    if attempt < max_attempts {
                        span.set("pso.dispatch.outcome", "retry");
                        drop(span);
                        bump(&m.retried);
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                        delay = next_delay(delay, policy);
                    } else {
                        last_span = Some(span);
                    }
                }
            }
        }
        self.give_back(&held, &key).await;
        let outcome = if self.inner.state.load(Ordering::SeqCst) == STOPPED && attempt < max_attempts {
            Transport::nack(delivery);
            "requeued"
        } else {
            self.dead_letter(delivery, group, attempt, &format!("handler-failed:{last}")).await
        };
        if let Some(span) = &mut last_span {
            span.set("pso.dispatch.outcome", outcome);
        }
    }

    /// Ownership before authenticity: a message whose envelope names a service that does not publish this event type is refused
    /// even when that service's signature is valid (a trusted service, or a leaked key of this one, must not speak for another).
    fn check_publisher(
        &self,
        delivery: &Delivery,
        decl: &EventDecl,
        envelope: &Envelope,
        mine: &[&Arc<Registration>],
    ) -> Result<Option<String>, String> {
        let trust = &self.inner.settings.trust;
        let m = &self.inner.metrics;
        let privileged = mine.iter().any(|h| h.require_verified);
        if trust.mode == crate::trust::TrustMode::Off && !privileged {
            return Ok(None);
        }
        if !producer_allowed(&self.inner.source, decl, &envelope.source) {
            bump(&m.untrusted);
            bump(&m.poison);
            self.inner.logger.warn(
                LOG,
                "message refused: the claimed publisher does not publish this event",
                &[("event", text(&envelope.event_type)), ("id", text(&envelope.id)), ("claimedSource", text(&envelope.source))],
            );
            return Err("PSO_DISPATCH_UNTRUSTED:not-producer".to_owned());
        }
        let verdict =
            trust.verify(&delivery.channel, &delivery.body, delivery.headers.get(SIGNATURE_HEADER).map(String::as_str), &envelope.source);
        if verdict == Verdict::Verified {
            return Ok(Some(envelope.source.clone()));
        }
        if trust.mode == crate::trust::TrustMode::Required || verdict == Verdict::Invalid || privileged {
            bump(&m.untrusted);
            bump(&m.poison);
            self.inner.logger.warn(
                LOG,
                "message refused: the publisher is not authenticated",
                &[
                    ("event", text(&envelope.event_type)),
                    ("id", text(&envelope.id)),
                    ("claimedSource", text(&envelope.source)),
                    ("reason", text(verdict.as_str())),
                ],
            );
            return Err(format!("PSO_DISPATCH_UNTRUSTED:{}", verdict.as_str()));
        }
        bump(&m.unverified);
        Ok(None)
    }

    /// Runs every handler of the event in turn; a failure (or a panic) is the failure's name. Each handler runs in a task of its own so
    /// that a panic is caught and reported like any other failure.
    async fn run_handlers(&self, handlers: &[&Arc<Registration>], envelope: &Arc<Envelope>, context: ConsumeContext) -> Result<(), String> {
        let attempt = context.attempt;
        for h in handlers {
            let run = Arc::clone(&h.run);
            let payload = envelope.payload.clone();
            let ctx = context.clone();
            let outcome = tokio::spawn(async move { run(payload, ctx).await }).await;
            let failure = match outcome {
                Ok(Ok(())) => continue,
                Ok(Err(e)) => e.kind,
                Err(join) if join.is_panic() => "panic".to_owned(),
                Err(_) => "cancelled".to_owned(),
            };
            bump(&self.inner.metrics.failed);
            self.inner.logger.warn(
                LOG,
                "consumer failed",
                &[
                    ("event", text(&envelope.event_type)),
                    ("id", text(&envelope.id)),
                    ("attempt", Value::from(i64::from(attempt))),
                    ("error", text(&failure)),
                ],
            );
            return Err(failure);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments, reason = "the state of one delivery after its single delayed-mode attempt")]
    async fn after_delayed_attempt(
        &self,
        delivery: Delivery,
        group: &str,
        envelope: &Envelope,
        key: &str,
        held: Held,
        attempt: Attempt,
        policy: &RetryPolicy,
        span: &mut Span,
    ) {
        let Attempt { number: attempt, max: max_attempts, outcome } = attempt;
        let last = match outcome {
            Ok(()) => {
                bump(&self.inner.metrics.consumed);
                self.finish(&held, key, envelope).await;
                let _ = self.inner.transport.ack(&delivery).await;
                span.set("pso.dispatch.outcome", "ack");
                return;
            }
            Err(kind) => kind,
        };
        span.fail(&last);
        self.give_back(&held, key).await;
        if attempt < max_attempts && policy.enabled {
            if self.inner.state.load(Ordering::SeqCst) == STOPPED {
                Transport::nack(delivery);
                span.set("pso.dispatch.outcome", "requeued");
                return;
            }
            bump(&self.inner.metrics.retried);
            let delay = policy.delay_for(attempt);
            let now = u64::try_from(Timestamp::now().unix_millis()).unwrap_or(0);
            let headers = retry_headers(&delivery.headers, &delivery.channel, group, attempt + 1, now, delay);
            if let Err(e) = self.inner.transport.retry_later(&delivery, &headers, delay).await {
                // never lose the message: the transport redelivers it (same attempt)
                self.inner.logger.error(
                    LOG,
                    "scheduling the delayed retry failed; the message stays unacknowledged",
                    &[("event", text(&envelope.event_type)), ("id", text(&envelope.id)), ("error", text(e.code))],
                );
                Transport::nack(delivery);
                span.set("pso.dispatch.outcome", "requeued");
            } else {
                span.set("pso.dispatch.outcome", "retry");
            }
            return;
        }
        let outcome = self.dead_letter(delivery, group, attempt, &format!("handler-failed:{last}")).await;
        span.set("pso.dispatch.outcome", outcome);
    }

    async fn acquire(&self, key: &str) -> Result<Acquired, DispatchError> {
        let owner = Uuid::new_v4()
            .map_err(|_| DispatchError::new("PSO_DISPATCH_RANDOM", "the system random generator is unavailable"))?
            .to_string();
        let lease = self.inner.settings.idempotency_lease;
        let deadline = Instant::now() + lease + Duration::from_secs(1);
        loop {
            match self.inner.idempotency.claim(key, &owner, lease).await? {
                Claim::Done => return Ok(Acquired::Done),
                Claim::Claimed => break,
                Claim::Busy => {
                    if self.inner.state.load(Ordering::SeqCst) == STOPPED || Instant::now() >= deadline {
                        return Ok(Acquired::Busy);
                    }
                    tokio::time::sleep((lease / 10).clamp(Duration::from_millis(10), Duration::from_millis(200))).await;
                }
            }
        }
        let lost = Arc::new(AtomicBool::new(false));
        let renewal = {
            let store = self.inner.idempotency.clone();
            let (key, owner, lost, logger) = (key.to_owned(), owner.clone(), Arc::clone(&lost), Arc::clone(&self.inner.logger));
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep((lease / 3).max(Duration::from_millis(5))).await;
                    if let Ok(false) = store.renew(&key, &owner, lease).await
                        && !lost.swap(true, Ordering::SeqCst)
                    {
                        logger.warn(LOG, "the claim on an event id expired while its handler was still running", &[("key", text(&key))]);
                    }
                }
            })
        };
        Ok(Acquired::Held(Held { owner, lost, renewal }))
    }

    async fn finish(&self, held: &Held, key: &str, envelope: &Envelope) {
        held.stop();
        for i in 0..3_u64 {
            match self.inner.idempotency.complete(key, &held.owner, self.inner.settings.idempotency_ttl).await {
                Ok(completed) => {
                    if !completed || held.lost.load(Ordering::SeqCst) {
                        bump(&self.inner.metrics.lease_lost);
                        self.inner.logger.warn(
                            LOG,
                            "an event was handled after its claim had expired: another consumer may have handled it as well",
                            &[("event", text(&envelope.event_type)), ("id", text(&envelope.id))],
                        );
                    }
                    return;
                }
                Err(e) if i >= 2 => {
                    self.inner.logger.error(
                        LOG,
                        "the event was handled but its completion could not be recorded",
                        &[("event", text(&envelope.event_type)), ("id", text(&envelope.id)), ("error", text(e.code))],
                    );
                    return;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100 * (i + 1))).await,
            }
        }
    }

    async fn give_back(&self, held: &Held, key: &str) {
        held.stop();
        // the lease expires on its own when the store does not answer
        let _ = self.inner.idempotency.release(key, &held.owner).await;
    }

    /// Dead-letters (or drops) a delivery; returns the outcome for the span: `dead_letter`, `dropped` or `requeued` (the dead-letter
    /// write failed: the message stays with the broker).
    async fn dead_letter(&self, delivery: Delivery, group: &str, attempts: u32, reason: &str) -> &'static str {
        if !self.inner.settings.dead_letter {
            bump(&self.inner.metrics.dropped);
            self.inner.logger.error(
                LOG,
                "message dropped (dead-letter disabled)",
                &[("channel", text(&delivery.channel)), ("reason", text(reason))],
            );
            let _ = self.inner.transport.ack(&delivery).await;
            return "dropped";
        }
        let id = Uuid::new_v4().map_or_else(|_| String::new(), |u| u.to_string());
        let mut headers = Headers::new();
        headers.insert("x-pso-reason".to_owned(), reason.chars().take(200).collect());
        headers.insert("x-pso-attempts".to_owned(), attempts.to_string());
        headers.insert("x-pso-group".to_owned(), group.to_owned());
        headers.insert("x-pso-original-channel".to_owned(), delivery.channel.clone());
        headers.insert("x-pso-dead-letter-id".to_owned(), id);
        let channel = format!("{}.dlq", delivery.channel);
        let sent = self
            .inner
            .transport
            .publish(Outgoing { channel: &channel, body: &delivery.body, key: None, headers: &headers }, None, None)
            .await;
        match sent {
            Ok(_) => {
                bump(&self.inner.metrics.dead_lettered);
                let _ = self.inner.transport.ack(&delivery).await;
                "dead_letter"
            }
            Err(e) => {
                self.inner.logger.error(
                    LOG,
                    "dead-letter publish failed; the message stays unacknowledged",
                    &[("channel", text(&delivery.channel)), ("error", text(e.code))],
                );
                Transport::nack(delivery);
                "requeued"
            }
        }
    }

    // ------------------------------------------------------------------ backlog (consumer lag, dead-letter depth)

    /// The `(channel, consumer group)` pairs this runtime consumes.
    pub fn consumer_targets(&self) -> Vec<(String, String)> {
        let mut out: Vec<(String, String)> = Vec::new();
        for h in lock(&self.inner.handlers).iter() {
            if let Some(decl) = self.inner.registry.get(&h.event) {
                let target = (decl.channel.clone(), h.group.clone());
                if !out.contains(&target) {
                    out.push(target);
                }
            }
        }
        out
    }

    /// Samples consumer lag and dead-letter depth in the background, unless it is off or the transport cannot tell.
    pub fn start_backlog(&self, targets: Vec<(String, String)>) {
        let interval = self.inner.settings.backlog_interval;
        if interval.is_zero()
            || !matches!(self.inner.transport, Transport::Redis(_) | Transport::Rabbit(_) | Transport::Kafka(_))
            || targets.is_empty()
        {
            return;
        }
        let runtime = self.clone();
        let task = tokio::spawn(async move {
            loop {
                let snapshot = runtime.sample(&targets).await;
                *lock(&runtime.inner.backlog) = Some(snapshot);
                tokio::time::sleep(interval).await;
            }
        });
        if let Some(previous) = lock(&self.inner.backlog_task).replace(task) {
            previous.abort();
        }
    }

    async fn sample(&self, targets: &[(String, String)]) -> BacklogSnapshot {
        let timeout = self.inner.settings.backlog_timeout;
        let transport = &self.inner.transport;
        let mut consumers = Vec::new();
        for (channel, group) in targets {
            let (lag, pending) = match tokio::time::timeout(timeout, transport.consumer_backlog(channel, group)).await {
                Ok(Ok(values)) => values,
                _ => (None, None),
            };
            consumers.push((channel.clone(), group.clone(), lag, pending));
        }
        let mut dead_letters = Vec::new();
        if self.inner.settings.dead_letter {
            let mut channels: Vec<&String> = Vec::new();
            for (channel, _) in targets {
                if !channels.contains(&channel) {
                    channels.push(channel);
                }
            }
            for channel in channels {
                let dlq = format!("{channel}.dlq");
                let depth = tokio::time::timeout(timeout, transport.dead_letter_depth(&dlq)).await.ok().and_then(Result::ok);
                dead_letters.push((dlq, depth));
            }
        }
        BacklogSnapshot { sampled_at: Timestamp::now().to_string(), consumers, dead_letters }
    }

    /// The last backlog sample (none before the first one finished, or when sampling is off).
    pub fn backlog(&self) -> Option<BacklogSnapshot> {
        lock(&self.inner.backlog).clone()
    }

    /// The Dispatch series of `/metrics` in the Prometheus text format: the counters, then the backlog gauges (a value the broker
    /// could not give has no line).
    pub fn prometheus(&self) -> String {
        let s = self.metrics();
        let service = label(&self.inner.source);
        let mut out = String::new();
        for (name, value) in [
            ("pso_dispatch_published_total", s.published),
            ("pso_dispatch_publish_failed_total", s.publish_failed),
            ("pso_dispatch_consumed_total", s.consumed),
            ("pso_dispatch_failed_total", s.failed),
            ("pso_dispatch_retried_total", s.retried),
            ("pso_dispatch_dead_lettered_total", s.dead_lettered),
            ("pso_dispatch_duplicates_total", s.duplicates),
            ("pso_dispatch_untrusted_total", s.untrusted),
        ] {
            let _ = writeln!(out, "{name}{{service=\"{service}\"}} {value}");
        }
        if let Some(b) = self.backlog() {
            let lag: Vec<_> = b.consumers.iter().filter_map(|(c, g, l, _)| l.map(|l| (c, g, l))).collect();
            let pending: Vec<_> = b.consumers.iter().filter_map(|(c, g, _, p)| p.map(|p| (c, g, p))).collect();
            let depth: Vec<_> = b.dead_letters.iter().filter_map(|(c, d)| d.map(|d| (c, d))).collect();
            if !lag.is_empty() {
                out.push_str("# TYPE pso_dispatch_consumer_lag gauge\n");
                for (c, g, v) in lag {
                    let _ = writeln!(out, "pso_dispatch_consumer_lag{{channel=\"{}\",group=\"{}\"}} {v}", label(c), label(g));
                }
            }
            if !pending.is_empty() {
                out.push_str("# TYPE pso_dispatch_consumer_pending gauge\n");
                for (c, g, v) in pending {
                    let _ = writeln!(out, "pso_dispatch_consumer_pending{{channel=\"{}\",group=\"{}\"}} {v}", label(c), label(g));
                }
            }
            if !depth.is_empty() {
                out.push_str("# TYPE pso_dispatch_dead_letter_depth gauge\n");
                for (c, v) in depth {
                    let _ = writeln!(out, "pso_dispatch_dead_letter_depth{{channel=\"{}\"}} {v}", label(c));
                }
            }
        }
        out
    }
}

fn label(v: &str) -> String {
    v.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}

fn next_delay(delay: u64, policy: &RetryPolicy) -> u64 {
    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "delays in milliseconds, capped below"
    )]
    let grown = (delay as f64 * policy.multiplier).round().max(0.0) as u64;
    grown.min(policy.max_delay_ms)
}
