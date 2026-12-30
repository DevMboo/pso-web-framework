//! The transports: what carries the canonical bytes between services.
//!
//! Every transport has the same contract: `publish` returns only once the broker accepted the message; a delivery is acknowledged
//! only after it was handled or dead-lettered (at least once); a delivery that is not acknowledged comes back.

pub mod kafka;
pub mod memory;
pub mod rabbitmq;
pub mod redis;

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinHandle;

use crate::DispatchError;

/// Transport headers (`x-pso-signature`, the retry and dead-letter headers).
pub type Headers = BTreeMap<String, String>;

/// A future the engine hands to a transport.
pub(crate) type BoxFuture = Pin<Box<dyn Future<Output = ()> + Send>>;

/// What a transport calls for each delivery.
pub(crate) type OnMessage = Arc<dyn Fn(Delivery) -> BoxFuture + Send + Sync>;

/// A message to send.
#[derive(Clone, Copy, Debug)]
pub struct Outgoing<'a> {
    /// The channel (a Redis stream, a `RabbitMQ` exchange `pso.<channel>`, a Kafka topic).
    pub channel: &'a str,
    /// The exact bytes (a signature covers them).
    pub body: &'a [u8],
    /// The partition or ordering key.
    pub key: Option<&'a str>,
    /// Transport headers.
    pub headers: &'a Headers,
}

/// What the broker acknowledged.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublishResult {
    /// The event id.
    pub id: String,
    /// The channel.
    pub channel: String,
    /// `redis`, `rabbitmq`, `kafka` or `memory`.
    pub provider: &'static str,
    /// What the acknowledgement guarantees.
    pub acknowledgement: &'static str,
    /// The broker's position of the message (a Redis entry id).
    pub position: Option<String>,
}

/// Whether the broker answers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Health {
    /// Whether it is reachable.
    pub up: bool,
    /// What was checked, never an address or a credential.
    pub detail: String,
}

/// One message handed to the engine.
#[derive(Debug)]
pub struct Delivery {
    /// The channel the message was published on.
    pub channel: String,
    /// The bytes.
    pub body: Vec<u8>,
    /// The transport headers.
    pub headers: Headers,
    pub(crate) token: Token,
}

/// What a transport needs to acknowledge, release or reschedule a delivery.
#[derive(Debug)]
pub(crate) enum Token {
    Memory(memory::Queue),
    Redis { stream: String, group: String, entry: String, key: Option<String> },
    Rabbit { channel: pso_amqp::Channel, tag: u64, group: String, properties: Box<pso_amqp::Properties> },
    Kafka(Box<kafka::KafkaToken>),
}

/// One consumer group on one channel.
#[derive(Clone, Debug)]
pub(crate) struct Subscription {
    pub(crate) channel: String,
    pub(crate) group: String,
    pub(crate) concurrency: u32,
    pub(crate) batch_size: u32,
    /// The delayed-redelivery delays; empty for inline retries.
    pub(crate) retry_tiers: Vec<u64>,
    /// Where a transport reports what happens to the subscription itself.
    pub(crate) logger: Arc<pso_core::log::Logger>,
}

/// A running subscription: its tasks, and the permits of the deliveries being handled.
pub(crate) struct SubscriptionHandle {
    running: Arc<AtomicBool>,
    wake: Arc<Notify>,
    permits: Arc<Semaphore>,
    concurrency: u32,
    tasks: Vec<JoinHandle<()>>,
    finish: Option<BoxFuture>,
}

impl SubscriptionHandle {
    pub(crate) fn new(
        running: Arc<AtomicBool>,
        wake: Arc<Notify>,
        permits: Arc<Semaphore>,
        concurrency: u32,
        tasks: Vec<JoinHandle<()>>,
    ) -> Self {
        SubscriptionHandle { running, wake, permits, concurrency, tasks, finish: None }
    }

    /// What runs once the deliveries being handled finished, before the tasks end (leaving a consumer group).
    pub(crate) fn with_finish(mut self, finish: BoxFuture) -> Self {
        self.finish = Some(finish);
        self
    }

    /// Stops reading, waits up to `timeout` for the deliveries being handled, then ends the tasks.
    pub(crate) async fn stop(self, timeout: Duration) {
        self.running.store(false, Ordering::SeqCst);
        self.wake.notify_waiters();
        let _ = tokio::time::timeout(timeout, self.permits.acquire_many(self.concurrency)).await;
        if let Some(finish) = self.finish {
            let _ = tokio::time::timeout(Duration::from_secs(5), finish).await;
        }
        for task in self.tasks {
            task.abort();
        }
    }
}

/// The transport of a service.
pub enum Transport {
    /// In the process (tests and development).
    Memory(Arc<memory::MemoryTransport>),
    /// Redis Streams.
    Redis(redis::RedisTransport),
    /// `RabbitMQ` (AMQP 0-9-1).
    Rabbit(rabbitmq::RabbitTransport),
    /// Kafka (and Redpanda).
    Kafka(kafka::KafkaTransport),
}

impl std::fmt::Debug for Transport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Transport({})", self.provider())
    }
}

impl Transport {
    /// `memory`, `redis`, `rabbitmq` or `kafka`.
    pub fn provider(&self) -> &'static str {
        match self {
            Transport::Memory(_) => "memory",
            Transport::Redis(_) => "redis",
            Transport::Rabbit(_) => "rabbitmq",
            Transport::Kafka(_) => "kafka",
        }
    }

    /// Connects (and checks the broker answers).
    ///
    /// # Errors
    /// `PSO_DISPATCH_CONNECT`.
    pub async fn connect(&self) -> Result<(), DispatchError> {
        match self {
            Transport::Memory(_) => Ok(()),
            Transport::Redis(t) => t.connect().await,
            Transport::Rabbit(t) => t.connect().await,
            Transport::Kafka(t) => t.connect().await,
        }
    }

    /// Sends a message; returns once the broker accepted it.
    ///
    /// # Errors
    /// `PSO_DISPATCH_TIMEOUT`, `PSO_DISPATCH_PUBLISH_FAILED`.
    pub async fn publish(
        &self,
        message: Outgoing<'_>,
        id: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<PublishResult, DispatchError> {
        match self {
            Transport::Memory(t) => Ok(t.publish(message, id)),
            Transport::Redis(t) => t.publish(message, id, timeout).await,
            Transport::Rabbit(t) => t.publish(message, id, timeout).await,
            Transport::Kafka(t) => t.publish(message, id, timeout).await,
        }
    }

    pub(crate) async fn subscribe(&self, subscription: Subscription, on: OnMessage) -> Result<SubscriptionHandle, DispatchError> {
        match self {
            Transport::Memory(t) => Ok(t.subscribe(&subscription, on)),
            Transport::Redis(t) => t.subscribe(subscription, on).await,
            Transport::Rabbit(t) => t.subscribe(subscription, on).await,
            Transport::Kafka(t) => t.subscribe(subscription, on).await,
        }
    }

    pub(crate) async fn ack(&self, delivery: &Delivery) -> Result<(), DispatchError> {
        match (self, &delivery.token) {
            (Transport::Redis(t), Token::Redis { stream, group, entry, .. }) => t.ack(stream, group, entry).await,
            (_, Token::Rabbit { channel, tag, .. }) => rabbitmq::RabbitTransport::ack(channel, *tag).await,
            (_, Token::Kafka(token)) => kafka::KafkaTransport::ack(token).await,
            _ => Ok(()),
        }
    }

    /// Leaves a delivery unacknowledged: it comes back (Redis: reclaimed once idle; `RabbitMQ`: released after a pause; Kafka: its
    /// partition reads it again after a pause, the offset not committed; memory: re-queued shortly).
    pub(crate) fn nack(delivery: Delivery) {
        match delivery.token {
            Token::Memory(queue) => queue.requeue(delivery.body, delivery.headers, Duration::from_millis(50)),
            Token::Rabbit { channel, tag, .. } => rabbitmq::RabbitTransport::nack(channel, tag),
            Token::Redis { .. } | Token::Kafka(_) => {}
        }
    }

    /// Hands a delivery to the broker's delay topology with `headers`, and acknowledges it once the broker accepted it.
    pub(crate) async fn retry_later(&self, delivery: &Delivery, headers: &Headers, delay_ms: u64) -> Result<(), DispatchError> {
        match (self, &delivery.token) {
            (Transport::Redis(t), Token::Redis { stream, group, entry, key }) => {
                t.retry_later(&delivery.channel, stream, group, entry, key.as_deref(), &delivery.body, headers, delay_ms).await
            }
            (Transport::Rabbit(t), Token::Rabbit { .. }) => t.retry_later(delivery, headers, delay_ms).await,
            (Transport::Kafka(t), Token::Kafka(token)) => t.retry_later(delivery, token, headers, delay_ms).await,
            (_, Token::Memory(queue)) => {
                queue.requeue(delivery.body.clone(), headers.clone(), Duration::from_millis(delay_ms));
                Ok(())
            }
            _ => Err(DispatchError::new("PSO_DISPATCH_RETRY_MODE", "the delivery cannot be scheduled for a delayed retry")),
        }
    }

    /// Whether the broker answers.
    pub async fn health(&self) -> Health {
        match self {
            Transport::Memory(_) => Health { up: true, detail: "in-process memory transport".to_owned() },
            Transport::Redis(t) => t.health().await,
            Transport::Rabbit(t) => t.health(),
            Transport::Kafka(t) => t.health().await,
        }
    }

    /// `(lag, pending)` of a consumer group, as the broker reports it.
    ///
    /// # Errors
    /// `PSO_DISPATCH_GROUP_MISSING` or the broker's failure.
    pub async fn consumer_backlog(&self, channel: &str, group: &str) -> Result<(Option<i64>, Option<i64>), DispatchError> {
        match self {
            Transport::Memory(_) => Ok((None, None)),
            Transport::Redis(t) => t.consumer_backlog(channel, group).await,
            Transport::Rabbit(t) => t.consumer_backlog(channel, group).await,
            Transport::Kafka(t) => t.consumer_backlog(channel, group).await,
        }
    }

    /// The messages waiting in a dead-letter channel.
    ///
    /// # Errors
    /// The broker's failure.
    pub async fn dead_letter_depth(&self, dead_letter_channel: &str) -> Result<i64, DispatchError> {
        match self {
            Transport::Memory(t) => Ok(t.depth(dead_letter_channel)),
            Transport::Redis(t) => t.dead_letter_depth(dead_letter_channel).await,
            Transport::Rabbit(t) => t.dead_letter_depth(dead_letter_channel).await,
            Transport::Kafka(t) => t.dead_letter_depth(dead_letter_channel).await,
        }
    }

    /// Closes the connections.
    pub async fn close(&self) {
        match self {
            Transport::Redis(t) => t.close(),
            Transport::Rabbit(t) => t.close().await,
            Transport::Kafka(t) => t.close().await,
            Transport::Memory(_) => {}
        }
    }
}
