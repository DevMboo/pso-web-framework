//! `RabbitMQ`, topology-identical to the TypeScript, Java, .NET, PHP and Python transports.
//!
//! A durable topic exchange `pso.<channel>` per channel (routing key: the event type), one durable queue `pso.<channel>.<group>` per
//! consumer group bound with `#`, persistent messages with publisher confirms and `mandatory` (an event no queue is bound to yet is
//! refused, not silently dropped), manual acknowledgements, prefetch = concurrency, and a durable `pso.<channel>.dlq` exchange and
//! queue (routing key `dead`) declared by every consumer. Delayed redelivery uses one TTL queue per tier that dead-letters into the
//! group's queue only (no plugin). A released message goes back to its queue after a pause, never in an immediate loop.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use pso_amqp::{AmqpError, AmqpUrl, Channel, Confirm, Connection, FieldValue, Options, Properties, Table};
use pso_core::Uuid;
use tokio::sync::{Mutex, Notify, Semaphore};

use super::{Delivery, Headers, Health, OnMessage, Outgoing, PublishResult, Subscription, SubscriptionHandle, Token};
use crate::DispatchError;
use crate::retry::rabbitmq_retry_queue;

const ACK: &str = "publisher confirm for a persistent message routed to a durable queue";

/// The exchange and queue names start with this, like every other runtime's default.
const PREFIX: &str = "pso.";

/// Publishes of one channel wait for their confirm one at a time: a few channels let publishes run side by side.
const PUBLISHERS: usize = 4;

/// The longest wait for a confirm when the caller gave no deadline.
const CONFIRM_WAIT: Duration = Duration::from_secs(30);

/// How long a released message waits before it goes back to its queue.
const NACK_PAUSE: Duration = Duration::from_secs(1);

/// A short reason that is safe to log: the kind of failure, never an address, a credential or the broker's text.
fn kind(e: &AmqpError) -> &'static str {
    match e {
        AmqpError::Unavailable(_) | AmqpError::ConnectionClosed(_) => "unavailable",
        AmqpError::Timeout => "timeout",
        AmqpError::Tls(_) => "tls",
        AmqpError::Auth(_) => "authentication",
        AmqpError::Protocol(_) => "protocol",
        AmqpError::ChannelClosed { code: 404, .. } => "not found",
        AmqpError::ChannelClosed { code: 406, .. } => "precondition failed (declared with other settings?)",
        AmqpError::ChannelClosed { code: 403, .. } => "access refused",
        AmqpError::ChannelClosed { .. } => "channel closed",
    }
}

/// Whether a channel is a dead-letter channel (`<channel>.dlq`).
fn is_dead_letter(channel: &str) -> bool {
    channel.rsplit_once('.').is_some_and(|(_, last)| last == "dlq")
}

fn exchange_of(channel: &str) -> String {
    format!("{PREFIX}{channel}")
}

/// The routing key of a message: `dead` on a dead-letter channel, otherwise the event type of the envelope (`dead` when it has none).
fn routing_key(channel: &str, body: &[u8]) -> String {
    if is_dead_letter(channel) {
        return "dead".to_owned();
    }
    let parsed = std::str::from_utf8(body).ok().and_then(|text| pso_json::parse(text).ok());
    let event_type = parsed.as_ref().and_then(|v| v.get("type")).and_then(pso_json::Value::as_str).filter(|t| !t.is_empty());
    event_type.map_or_else(|| "dead".to_owned(), str::to_owned)
}

/// A header as text, like every other runtime: strings as they are, numbers and booleans written out. The broker's own tables and
/// arrays (`x-death`) are left out: retries never carry them on.
fn header_text(value: &FieldValue) -> Option<String> {
    Some(match value {
        FieldValue::LongStr(b) | FieldValue::Bytes(b) => String::from_utf8_lossy(b).into_owned(),
        FieldValue::Bool(v) => v.to_string(),
        FieldValue::I8(v) => v.to_string(),
        FieldValue::U8(v) => v.to_string(),
        FieldValue::I16(v) => v.to_string(),
        FieldValue::U16(v) => v.to_string(),
        FieldValue::I32(v) => v.to_string(),
        FieldValue::U32(v) => v.to_string(),
        FieldValue::I64(v) => v.to_string(),
        FieldValue::Timestamp(v) => v.to_string(),
        FieldValue::F32(v) => v.to_string(),
        FieldValue::F64(v) => v.to_string(),
        FieldValue::Decimal(..) | FieldValue::Void | FieldValue::Table(_) | FieldValue::Array(_) => return None,
    })
}

fn table_of(headers: &Headers) -> Table {
    headers.iter().map(|(k, v)| (k.clone(), FieldValue::LongStr(v.as_bytes().to_vec()))).collect()
}

/// The arguments of a delay queue: hold for `delay_ms`, then dead-letter through the default exchange into the group's queue.
fn retry_arguments(delay_ms: u64, main_queue: &str) -> Table {
    // a 32-bit signed integer when it fits, like most clients: a queue declared again must carry the same argument type
    let ttl = i32::try_from(delay_ms).map_or_else(|_| FieldValue::I64(i64::try_from(delay_ms).unwrap_or(i64::MAX)), FieldValue::I32);
    vec![
        ("x-message-ttl".to_owned(), ttl),
        ("x-dead-letter-exchange".to_owned(), FieldValue::LongStr(Vec::new())),
        ("x-dead-letter-routing-key".to_owned(), FieldValue::LongStr(main_queue.as_bytes().to_vec())),
    ]
}

/// One open connection and what was declared on it.
struct Link {
    connection: Connection,
    publishers: Vec<Mutex<Option<Channel>>>,
    declared: std::sync::Mutex<HashSet<String>>,
    next: AtomicUsize,
}

struct Inner {
    url: AmqpUrl,
    options: Options,
    link: Mutex<Option<Arc<Link>>>,
    closed: AtomicBool,
}

impl Inner {
    /// The open connection, connecting again when it broke.
    async fn link(&self) -> Result<Arc<Link>, AmqpError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(AmqpError::ConnectionClosed("the transport is closed".to_owned()));
        }
        let mut current = self.link.lock().await;
        if let Some(link) = current.as_ref()
            && link.connection.closed().is_none()
        {
            return Ok(Arc::clone(link));
        }
        let connection = Connection::connect(&self.url, &self.options).await?;
        let link = Arc::new(Link {
            connection,
            publishers: (0..PUBLISHERS).map(|_| Mutex::new(None)).collect(),
            declared: std::sync::Mutex::new(HashSet::new()),
            next: AtomicUsize::new(0),
        });
        *current = Some(Arc::clone(&link));
        Ok(link)
    }

    /// Publishes with confirms on one of the publisher channels (opened again when the broker closed it).
    async fn publish(&self, exchange: &str, key: &str, properties: Properties, body: &[u8], wait: Duration) -> Result<Confirm, AmqpError> {
        let link = self.link().await?;
        let slot = &link.publishers[link.next.fetch_add(1, Ordering::Relaxed) % PUBLISHERS];
        let mut publisher = slot.lock().await;
        let channel = match publisher.as_ref() {
            Some(c) if c.closed().is_none() => c.clone(),
            _ => {
                let c = link.connection.channel().await?;
                c.confirm_select().await?;
                *publisher = Some(c.clone());
                c
            }
        };
        drop(publisher);
        channel.publish(exchange, key, true, properties, body, wait).await
    }

    /// Declares a channel's exchange (and, for a dead-letter channel, its queue) once per connection.
    async fn declare_exchange(&self, channel: &str) -> Result<(), AmqpError> {
        let link = self.link().await?;
        if link.declared.lock().unwrap_or_else(std::sync::PoisonError::into_inner).contains(channel) {
            return Ok(());
        }
        let ch = link.connection.channel().await?;
        let declared = declare(&ch, channel).await;
        ch.close().await;
        declared?;
        link.declared.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(channel.to_owned());
        Ok(())
    }

    /// The ready messages of a queue, by a passive declare on a channel of its own (a missing queue closes that channel only).
    async fn depth(&self, queue: &str) -> Result<u32, AmqpError> {
        let link = self.link().await?;
        let ch = link.connection.channel().await?;
        let depth = ch.queue_depth(queue).await;
        ch.close().await;
        depth
    }
}

/// Declares the exchange of `channel`; a dead-letter channel also gets its queue, bound to everything.
async fn declare(ch: &Channel, channel: &str) -> Result<(), AmqpError> {
    let exchange = exchange_of(channel);
    ch.exchange_declare(&exchange, "topic").await?;
    if is_dead_letter(channel) {
        ch.queue_declare(&exchange, Vec::new()).await?;
        ch.queue_bind(&exchange, &exchange, "#").await?;
    }
    Ok(())
}

/// The `RabbitMQ` transport.
pub struct RabbitTransport {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for RabbitTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RabbitTransport").field("url", &self.inner.url).finish_non_exhaustive()
    }
}

impl RabbitTransport {
    /// A transport for `url` (`amqp://` or `amqps://`); `connection_name` labels its connection in the management interface.
    ///
    /// # Errors
    /// `PSO_DISPATCH_CONNECT` when the URL cannot be used.
    pub fn new(url: &str, ca_file: Option<&str>, connection_name: &str) -> Result<RabbitTransport, DispatchError> {
        let url = AmqpUrl::parse(url).map_err(|e| DispatchError::new("PSO_DISPATCH_CONNECT", format!("PSO_DISPATCH_RABBITMQ_URL: {e}")))?;
        let options = Options {
            ca_file: ca_file.map(Into::into),
            ca_setting: "PSO_DISPATCH_RABBITMQ_CA_FILE",
            connection_name: Some(connection_name.to_owned()),
            ..Options::default()
        };
        Ok(RabbitTransport { inner: Arc::new(Inner { url, options, link: Mutex::new(None), closed: AtomicBool::new(false) }) })
    }

    pub(crate) async fn connect(&self) -> Result<(), DispatchError> {
        self.inner
            .link()
            .await
            .map(|_| ())
            .map_err(|e| DispatchError::new("PSO_DISPATCH_CONNECT", format!("cannot connect to RabbitMQ ({})", kind(&e))))
    }

    pub(crate) async fn publish(
        &self,
        message: Outgoing<'_>,
        id: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<PublishResult, DispatchError> {
        let channel = message.channel;
        let message_id = if let Some(id) = id {
            id.to_owned()
        } else {
            let raw = Uuid::new_v4()
                .map_err(|_| DispatchError::new("PSO_DISPATCH_PUBLISH_FAILED", "the system random generator is unavailable"))?;
            format!("raw-{}", raw.to_string().replace('-', ""))
        };
        let properties = Properties {
            content_type: Some("application/json".to_owned()),
            delivery_mode: Some(2),
            message_id: Some(message_id.clone()),
            headers: Some(table_of(message.headers)),
            ..Properties::default()
        };
        let key = routing_key(channel, message.body);
        let wait = timeout.unwrap_or(CONFIRM_WAIT);
        let failed =
            |e: &AmqpError| DispatchError::new("PSO_DISPATCH_PUBLISH_FAILED", format!("publish to {channel} failed ({})", kind(e)));
        let timed_out = || DispatchError::new("PSO_DISPATCH_TIMEOUT", format!("publish to {channel} timed out"));
        let send = async {
            self.inner.declare_exchange(channel).await?;
            self.inner.publish(&exchange_of(channel), &key, properties, message.body, wait).await
        };
        let confirm = match tokio::time::timeout(wait + Duration::from_secs(1), send).await {
            Err(_) | Ok(Err(AmqpError::Timeout)) => return Err(timed_out()),
            Ok(Err(e)) => return Err(failed(&e)),
            Ok(Ok(c)) => c,
        };
        match confirm {
            Confirm::Ack => Ok(PublishResult {
                id: id.map_or(message_id, str::to_owned),
                channel: channel.to_owned(),
                provider: "rabbitmq",
                acknowledgement: ACK,
                position: None,
            }),
            Confirm::Returned => Err(DispatchError::new(
                "PSO_DISPATCH_UNROUTABLE",
                format!("no queue is bound to \"{channel}\" yet (no consumer group has declared its queue): the message was not accepted"),
            )),
            Confirm::Nack => Err(DispatchError::new("PSO_DISPATCH_PUBLISH_FAILED", format!("RabbitMQ refused the publish to {channel}"))),
        }
    }

    pub(crate) async fn subscribe(&self, subscription: Subscription, on: OnMessage) -> Result<SubscriptionHandle, DispatchError> {
        let concurrency = subscription.concurrency.max(1);
        let consumer = Consumer {
            inner: Arc::clone(&self.inner),
            main_queue: format!("{}.{}", exchange_of(&subscription.channel), subscription.group),
            subscription,
            permits: Arc::new(Semaphore::new(concurrency as usize)),
            running: Arc::new(AtomicBool::new(true)),
            wake: Arc::new(Notify::new()),
            on,
        };
        // the topology is declared before the subscription counts as started: a publish right after start finds the queue bound
        let channel = consumer
            .open()
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_SUBSCRIBE", format!("cannot declare the consumer topology ({})", kind(&e))))?;
        let (running, wake, permits) = (Arc::clone(&consumer.running), Arc::clone(&consumer.wake), Arc::clone(&consumer.permits));
        let task = tokio::spawn(consumer.run(channel));
        Ok(SubscriptionHandle::new(running, wake, permits, concurrency, vec![task]))
    }

    pub(crate) async fn ack(channel: &Channel, tag: u64) -> Result<(), DispatchError> {
        channel
            .ack(tag)
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_ACK_FAILED", format!("the acknowledgement failed ({})", kind(&e))))
    }

    /// Releases a delivery after a pause; when the channel is gone the broker already put it back.
    pub(crate) fn nack(channel: Channel, tag: u64) {
        tokio::spawn(async move {
            tokio::time::sleep(NACK_PAUSE).await;
            let _ = channel.nack(tag, true).await;
        });
    }

    /// Publishes a copy to the tier's delay queue (through the default exchange) and acknowledges the delivery once the broker
    /// confirmed the copy.
    pub(crate) async fn retry_later(&self, delivery: &Delivery, headers: &Headers, delay_ms: u64) -> Result<(), DispatchError> {
        let Token::Rabbit { channel, tag, group, properties } = &delivery.token else {
            return Err(DispatchError::new("PSO_DISPATCH_RETRY_MODE", "the delivery cannot be scheduled for a delayed retry"));
        };
        let queue = rabbitmq_retry_queue(PREFIX, &delivery.channel, group, delay_ms);
        let copy = Properties {
            content_type: Some(properties.content_type.clone().unwrap_or_else(|| "application/json".to_owned())),
            delivery_mode: Some(2),
            message_id: properties.message_id.clone(),
            headers: Some(table_of(headers)),
            ..Properties::default()
        };
        let confirm = self
            .inner
            .publish("", &queue, copy, &delivery.body, CONFIRM_WAIT)
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_RETRY", format!("scheduling the retry failed ({})", kind(&e))))?;
        match confirm {
            Confirm::Ack => RabbitTransport::ack(channel, *tag).await,
            Confirm::Returned => {
                Err(DispatchError::new("PSO_DISPATCH_UNROUTABLE", format!("the retry queue of {delay_ms} ms is not declared")))
            }
            Confirm::Nack => Err(DispatchError::new("PSO_DISPATCH_RETRY", "RabbitMQ refused the scheduled retry")),
        }
    }

    pub(crate) fn health(&self) -> Health {
        // a reconnection holds the lock: it is reported, not waited for
        let Ok(guard) = self.inner.link.try_lock() else {
            return Health { up: false, detail: "connection lost; reconnecting".to_owned() };
        };
        let current = guard.clone();
        drop(guard);
        match current {
            None => Health { up: false, detail: "not connected".to_owned() },
            Some(link) if link.connection.closed().is_none() => Health { up: true, detail: "connection open".to_owned() },
            Some(_) => Health { up: false, detail: "connection lost; reconnecting".to_owned() },
        }
    }

    /// The ready messages of the group's queue (AMQP does not count the deliveries being handled).
    pub(crate) async fn consumer_backlog(&self, channel: &str, group: &str) -> Result<(Option<i64>, Option<i64>), DispatchError> {
        match self.inner.depth(&format!("{}.{group}", exchange_of(channel))).await {
            Ok(ready) => Ok((Some(i64::from(ready)), None)),
            Err(e) if e.is_not_found() => {
                Err(DispatchError::new("PSO_DISPATCH_GROUP_MISSING", "the queue of the consumer group does not exist"))
            }
            Err(e) => Err(DispatchError::new("PSO_DISPATCH_BACKLOG", format!("the queue depth could not be read ({})", kind(&e)))),
        }
    }

    pub(crate) async fn dead_letter_depth(&self, dead_letter_channel: &str) -> Result<i64, DispatchError> {
        match self.inner.depth(&exchange_of(dead_letter_channel)).await {
            Ok(ready) => Ok(i64::from(ready)),
            Err(e) if e.is_not_found() => Ok(0),
            Err(e) => Err(DispatchError::new("PSO_DISPATCH_BACKLOG", format!("the queue depth could not be read ({})", kind(&e)))),
        }
    }

    /// Closes the connection: deliveries not acknowledged go back to their queues.
    pub(crate) async fn close(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        let link = self.inner.link.lock().await.take();
        if let Some(link) = link {
            link.connection.close().await;
        }
    }
}

/// The consumer of one subscription: it declares its topology on a channel of its own and declares it again after a reconnection.
struct Consumer {
    inner: Arc<Inner>,
    subscription: Subscription,
    main_queue: String,
    permits: Arc<Semaphore>,
    running: Arc<AtomicBool>,
    wake: Arc<Notify>,
    on: OnMessage,
}

impl Consumer {
    /// Opens the consumer's channel and declares its exchange, queue, delay queues and dead-letter queue.
    async fn open(&self) -> Result<Channel, AmqpError> {
        let link = self.inner.link().await?;
        let ch = link.connection.channel().await?;
        let s = &self.subscription;
        let prefetch = u16::try_from(s.concurrency.max(1)).unwrap_or(u16::MAX);
        let declared = async {
            ch.qos(prefetch).await?;
            declare(&ch, &s.channel).await?;
            ch.queue_declare(&self.main_queue, Vec::new()).await?;
            ch.queue_bind(&self.main_queue, &exchange_of(&s.channel), "#").await?;
            for delay in &s.retry_tiers {
                let queue = rabbitmq_retry_queue(PREFIX, &s.channel, &s.group, *delay);
                ch.queue_declare(&queue, retry_arguments(*delay, &self.main_queue)).await?;
            }
            declare(&ch, &format!("{}.dlq", s.channel)).await
        };
        if let Err(e) = declared.await {
            ch.close().await;
            return Err(e);
        }
        Ok(ch)
    }

    async fn run(self, first: Channel) {
        let mut next = Some(first);
        let mut pause = Duration::from_millis(500);
        while self.running.load(Ordering::SeqCst) {
            let channel = if let Some(c) = next.take() {
                c
            } else if let Ok(c) = self.open().await {
                c
            } else {
                self.sleep(pause).await;
                pause = (pause * 2).min(Duration::from_secs(10));
                continue;
            };
            let Ok((tag, mut deliveries)) = channel.consume(&self.main_queue).await else {
                channel.close().await;
                self.sleep(pause).await;
                continue;
            };
            pause = Duration::from_millis(500);
            loop {
                tokio::select! {
                    delivery = deliveries.recv() => {
                        // the stream ends when the channel or the connection ends: open again
                        let Some(delivery) = delivery else { break };
                        self.dispatch(&channel, delivery).await;
                    }
                    () = self.wake.notified() => {}
                }
                if !self.running.load(Ordering::SeqCst) {
                    // no new delivery; the ones being handled still acknowledge on this channel
                    let _ = channel.cancel(&tag).await;
                    return;
                }
            }
            if self.running.load(Ordering::SeqCst) {
                self.sleep(pause).await;
            }
        }
    }

    async fn sleep(&self, pause: Duration) {
        tokio::select! {
            () = tokio::time::sleep(pause) => {}
            () = self.wake.notified() => {}
        }
    }

    async fn dispatch(&self, channel: &Channel, message: pso_amqp::Delivery) {
        // prefetch = concurrency, so a permit is normally free at once
        let Ok(permit) = Arc::clone(&self.permits).acquire_owned().await else { return };
        let headers: Headers =
            message.properties.headers.iter().flatten().filter_map(|(k, v)| header_text(v).map(|text| (k.clone(), text))).collect();
        let delivery = Delivery {
            channel: self.subscription.channel.clone(),
            body: message.body,
            headers,
            token: Token::Rabbit {
                channel: channel.clone(),
                tag: message.delivery_tag,
                group: self.subscription.group.clone(),
                properties: Box::new(Properties {
                    content_type: message.properties.content_type,
                    message_id: message.properties.message_id,
                    ..Properties::default()
                }),
            },
        };
        let on = Arc::clone(&self.on);
        tokio::spawn(async move {
            on(delivery).await;
            drop(permit);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routing_keys_follow_the_event_type() {
        assert_eq!(routing_key("orders", br#"{"id":"1","type":"order.placed"}"#), "order.placed");
        assert_eq!(routing_key("orders.dlq", br#"{"type":"order.placed"}"#), "dead");
        assert_eq!(routing_key("orders", b"not json"), "dead");
        assert_eq!(routing_key("orders", br#"{"type":""}"#), "dead");
    }

    #[test]
    fn headers_become_text_and_broker_tables_are_left_out() {
        assert_eq!(header_text(&FieldValue::LongStr(b"v1=x".to_vec())).as_deref(), Some("v1=x"));
        assert_eq!(header_text(&FieldValue::I64(3)).as_deref(), Some("3"));
        assert_eq!(header_text(&FieldValue::Bool(true)).as_deref(), Some("true"));
        assert_eq!(header_text(&FieldValue::Array(Vec::new())), None);
        let args = retry_arguments(5000, "pso.orders.billing");
        assert_eq!(args[0], ("x-message-ttl".to_owned(), FieldValue::I32(5000)));
        assert_eq!(rabbitmq_retry_queue(PREFIX, "orders", "billing", 5000), "pso.orders.billing.retry.5000");
    }
}
