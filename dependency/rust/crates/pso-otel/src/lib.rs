//! PSO's OTLP/HTTP exporter for the Rust runtime: the spans and (opt-in) log lines of a service sent to an OpenTelemetry collector,
//! with the variables and the behaviour of the other PSO runtimes.
//!
//! - Nothing is exported without `OTEL_EXPORTER_OTLP_ENDPOINT`: [`Telemetry::start`] then gives a [`Tracer`] that records nothing
//!   (spans still have ids, so the trace context propagates) and starts no task.
//! - With an endpoint, finished spans wait in a bounded queue (2048) and are sent every second, at most 512 per request, to
//!   `<endpoint>/v1/traces`; with `PSO_OTEL_LOGS=true` the log lines go the same way to `<endpoint>/v1/logs`. The encoding is
//!   `http/protobuf` (default) or `http/json` ([`encode`]); `OTEL_EXPORTER_OTLP_HEADERS` go with every request.
//! - An unreachable or failing collector costs the batch, never a request: the first failure is logged (`warn`, logger `pso.otel`,
//!   with the failure's code only), the recovery once (`info`). A full queue drops new items and the drop is logged once per second.
//! - [`Telemetry::shutdown`] sends what is still queued, within 5 seconds.
//!
//! The HTTP/1.1 and TLS code is the service client's ([`pso_client::Sender`]); the encoders are PSO's own.

pub mod encode;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use pso_client::Sender;
use pso_core::config::{OtlpProtocol, TelemetrySettings};
use pso_core::log::{EXPORTER_LOGGER, LogRecord, Logger};
use pso_core::trace::{QUEUE_CAPACITY, Queue, SpanData, Tracer};
use pso_json::Value;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

pub use encode::Resource;

/// The most items one request carries.
pub const MAX_BATCH: usize = 512;
/// How often the queues are sent.
pub const INTERVAL: Duration = Duration::from_secs(1);
/// How long one request may take, and how long the shutdown waits for the last ones.
pub const TIMEOUT: Duration = Duration::from_secs(5);

/// One kind of item and where it goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Signal {
    Traces,
    Logs,
}

impl Signal {
    fn path(self) -> &'static str {
        match self {
            Signal::Traces => "/v1/traces",
            Signal::Logs => "/v1/logs",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Signal::Traces => "trace",
            Signal::Logs => "log",
        }
    }
}

/// Whether the last request of a signal failed, and the drops already reported.
#[derive(Debug, Default)]
struct Health {
    failing: AtomicBool,
    reported_drops: AtomicU64,
}

struct Exporter {
    sender: Sender,
    protocol: OtlpProtocol,
    resource: Resource,
    spans: Option<Arc<Queue<SpanData>>>,
    logs: Option<Arc<Queue<LogRecord>>>,
    logger: Arc<Logger>,
    traces_health: Health,
    logs_health: Health,
    stop: Notify,
    stopped: AtomicBool,
}

/// The telemetry of a service: its tracer and, when it exports, the task that sends.
pub struct Telemetry {
    tracer: Tracer,
    exporter: Option<Arc<Exporter>>,
    task: std::sync::Mutex<Option<JoinHandle<()>>>,
}

impl std::fmt::Debug for Telemetry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Telemetry").field("recording", &self.tracer.is_recording()).finish_non_exhaustive()
    }
}

impl Telemetry {
    /// No export: spans propagate, nothing is recorded or sent.
    pub fn off() -> Telemetry {
        Telemetry { tracer: Tracer::off(), exporter: None, task: std::sync::Mutex::new(None) }
    }

    /// Starts exporting what `settings` asks for (nothing without an endpoint); with log export, `logger`'s lines are queued too.
    /// Must run inside a Tokio runtime when an endpoint is set.
    ///
    /// # Errors
    /// A message when the endpoint or `OTEL_EXPORTER_OTLP_CERTIFICATE` cannot be used.
    pub fn start(settings: &TelemetrySettings, logger: &Arc<Logger>) -> Result<Telemetry, String> {
        let Some(endpoint) = settings.endpoint.as_deref().filter(|_| settings.traces || settings.logs) else {
            return Ok(Telemetry::off());
        };
        let headers = settings.headers.iter().map(|(name, value)| (name.clone(), value.expose().to_owned())).collect();
        let sender =
            Sender::new(endpoint, settings.ca_file.as_deref(), "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_CERTIFICATE", headers)?;
        let spans = settings.traces.then(|| Arc::new(Queue::new(QUEUE_CAPACITY)));
        let logs = settings.logs.then(|| Arc::new(Queue::new(QUEUE_CAPACITY)));
        let fields = [("endpoint", Value::from(endpoint)), ("serviceName", Value::from(settings.service_name.as_str()))];
        if spans.is_some() {
            logger.info(EXPORTER_LOGGER, "trace export enabled", &fields);
        }
        if let Some(queue) = &logs {
            logger.info(EXPORTER_LOGGER, "log export enabled", &fields);
            logger.export_to(Arc::clone(queue));
        }
        let exporter = Arc::new(Exporter {
            sender,
            protocol: settings.protocol,
            resource: Resource::of_service(&settings.service_name),
            spans: spans.clone(),
            logs,
            logger: Arc::clone(logger),
            traces_health: Health::default(),
            logs_health: Health::default(),
            stop: Notify::new(),
            stopped: AtomicBool::new(false),
        });
        let task = tokio::spawn(run(Arc::clone(&exporter)));
        let tracer = spans.map_or_else(Tracer::off, Tracer::recording);
        Ok(Telemetry { tracer, exporter: Some(exporter), task: std::sync::Mutex::new(Some(task)) })
    }

    /// The tracer of the service's spans.
    pub fn tracer(&self) -> Tracer {
        self.tracer.clone()
    }

    /// Whether anything is exported.
    pub fn is_exporting(&self) -> bool {
        self.exporter.is_some()
    }

    /// Sends what is still queued (within 5 seconds) and stops the task.
    pub async fn shutdown(&self) {
        let Some(exporter) = &self.exporter else { return };
        exporter.stopped.store(true, Ordering::SeqCst);
        exporter.stop.notify_one();
        let task = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some(task) = task {
            let _ = tokio::time::timeout(TIMEOUT, task).await;
        }
    }

    /// Sends what is queued now (tests, and the shutdown).
    pub async fn flush(&self) {
        if let Some(exporter) = &self.exporter {
            let _ = tokio::time::timeout(TIMEOUT, exporter.send_all()).await;
        }
    }
}

async fn run(exporter: Arc<Exporter>) {
    loop {
        tokio::select! {
            () = tokio::time::sleep(INTERVAL) => {}
            () = exporter.stop.notified() => {}
        }
        exporter.send_all().await;
        if exporter.stopped.load(Ordering::SeqCst) {
            return;
        }
    }
}

impl Exporter {
    async fn send_all(&self) {
        if let Some(queue) = &self.spans {
            self.report_drops(Signal::Traces, queue.dropped(), &self.traces_health);
            while !queue.is_empty() {
                let batch = queue.drain(MAX_BATCH);
                let body = match self.protocol {
                    OtlpProtocol::Protobuf => encode::traces_protobuf(&self.resource, &batch),
                    OtlpProtocol::Json => encode::traces_json(&self.resource, &batch),
                };
                if !self.send(Signal::Traces, &body, batch.len(), &self.traces_health).await {
                    break;
                }
            }
        }
        if let Some(queue) = &self.logs {
            self.report_drops(Signal::Logs, queue.dropped(), &self.logs_health);
            while !queue.is_empty() {
                let batch = queue.drain(MAX_BATCH);
                let body = match self.protocol {
                    OtlpProtocol::Protobuf => encode::logs_protobuf(&self.resource, &batch),
                    OtlpProtocol::Json => encode::logs_json(&self.resource, &batch),
                };
                if !self.send(Signal::Logs, &body, batch.len(), &self.logs_health).await {
                    break;
                }
            }
        }
    }

    /// Sends one batch; a failed batch is dropped (the next one is sent at the next tick).
    async fn send(&self, signal: Signal, body: &[u8], count: usize, health: &Health) -> bool {
        let content_type = match self.protocol {
            OtlpProtocol::Protobuf => "application/x-protobuf",
            OtlpProtocol::Json => "application/json",
        };
        match self.sender.post(signal.path(), content_type, body, TIMEOUT).await {
            Ok(_) => {
                if health.failing.swap(false, Ordering::SeqCst) {
                    self.logger.info(EXPORTER_LOGGER, &format!("{} export recovered", signal.name()), &[]);
                }
                true
            }
            Err(failure) => {
                if !health.failing.swap(true, Ordering::SeqCst) {
                    self.logger.warn(
                        EXPORTER_LOGGER,
                        &format!("{} export failed; the batch is dropped", signal.name()),
                        &[("code", Value::from(failure.code())), ("dropped", Value::from(i64::try_from(count).unwrap_or(i64::MAX)))],
                    );
                }
                false
            }
        }
    }

    fn report_drops(&self, signal: Signal, dropped: u64, health: &Health) {
        let before = health.reported_drops.swap(dropped, Ordering::Relaxed);
        if dropped > before {
            self.logger.warn(
                EXPORTER_LOGGER,
                &format!("{} export queue full; items were dropped", signal.name()),
                &[("dropped", Value::from(i64::try_from(dropped - before).unwrap_or(i64::MAX)))],
            );
        }
    }
}
