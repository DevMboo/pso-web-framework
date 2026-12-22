//! Kafka (and Redpanda), behaving like the TypeScript, Java, .NET, PHP and Python transports.
//!
//! Topic = channel, message key = the event key (ordering per key and partition, never global), an idempotent producer with
//! `acks=all`, consumer groups reading from the earliest offset, and an offset committed only after the handler succeeded or the
//! message was dead-lettered (`<channel>.dlq`). A message being retried holds the later messages of its partition. Delayed
//! redelivery uses one topic per tier (`<channel>.<group>.retry-<ms>ms`) read by the group `<group>.retry`, each record waiting
//! for its due time.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use pso_core::log::Logger;
use pso_kafka::{Brokers, Cluster, Commit, GroupConsumer, Handler, KafkaError, Message, OnError, Options, Producer};
use tokio::sync::{Notify, Semaphore};

use super::{Delivery, Headers, Health, OnMessage, Outgoing, PublishResult, Subscription, SubscriptionHandle, Token};
use crate::DispatchError;
use crate::retry::{DUE_HEADER, kafka_retry_group, kafka_retry_topic};

const ACK: &str = "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)";
const LOG: &str = "pso.dispatch";

/// A short reason that is safe to log: the kind of failure, never an address.
fn kind(e: &KafkaError) -> String {
    match e {
        KafkaError::Unavailable(_) => "unavailable".to_owned(),
        KafkaError::Timeout => "timeout".to_owned(),
        KafkaError::Tls(_) => "tls".to_owned(),
        KafkaError::Protocol(_) => "protocol".to_owned(),
        KafkaError::Broker { code, api } => format!("{api} error {code}"),
    }
}

/// The parts of a Kafka delivery the engine hands back to acknowledge or reschedule it.
pub(crate) struct KafkaToken {
    commit: Commit,
    acked: Arc<AtomicBool>,
    key: Option<Vec<u8>>,
    group: String,
}

impl std::fmt::Debug for KafkaToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KafkaToken").field("commit", &self.commit).field("group", &self.group).finish_non_exhaustive()
    }
}

/// The Kafka transport.
pub struct KafkaTransport {
    cluster: Arc<Cluster>,
    producer: Arc<Producer>,
    logger: Arc<Logger>,
    /// Between `connect` and `close`.
    connected: AtomicBool,
}

impl std::fmt::Debug for KafkaTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KafkaTransport").field("cluster", &self.cluster).finish_non_exhaustive()
    }
}

impl KafkaTransport {
    /// A transport for the bootstrap `brokers` (`host:port,host:port`); `client_id` names the service in the brokers' logs.
    ///
    /// # Errors
    /// `PSO_DISPATCH_CONNECT` when the list cannot be used.
    pub fn new(
        brokers: &str,
        tls: bool,
        ca_file: Option<&str>,
        client_id: &str,
        logger: Arc<Logger>,
    ) -> Result<KafkaTransport, DispatchError> {
        let brokers =
            Brokers::parse(brokers).map_err(|e| DispatchError::new("PSO_DISPATCH_CONNECT", format!("PSO_DISPATCH_KAFKA_BROKERS: {e}")))?;
        let options = Options {
            client_id: client_id.to_owned(),
            tls,
            ca_file: ca_file.map(Into::into),
            ca_setting: "PSO_DISPATCH_KAFKA_CA_FILE",
            ..Options::default()
        };
        let cluster = Arc::new(Cluster::new(brokers, options));
        Ok(KafkaTransport { producer: Arc::new(Producer::new(Arc::clone(&cluster))), cluster, logger, connected: AtomicBool::new(false) })
    }

    pub(crate) async fn connect(&self) -> Result<(), DispatchError> {
        self.cluster
            .ping()
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_CONNECT", format!("cannot connect to Kafka ({})", kind(&e))))?;
        self.connected.store(true, Ordering::SeqCst);
        Ok(())
    }

    fn ready(&self) -> Result<(), DispatchError> {
        if self.connected.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(DispatchError::new("PSO_DISPATCH_NOT_CONNECTED", "the Kafka transport is not connected"))
        }
    }

    async fn topic(&self, topic: &str) -> Result<(), KafkaError> {
        self.cluster.ensure_topic(topic, true, 1, 1).await.map(|_| ())
    }

    pub(crate) async fn publish(
        &self,
        message: Outgoing<'_>,
        id: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<PublishResult, DispatchError> {
        self.ready()?;
        let channel = message.channel;
        let headers: Vec<(&str, &[u8])> = message.headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())).collect();
        let key = message.key.filter(|k| !k.is_empty()).map(str::as_bytes);
        let work = async {
            self.topic(channel).await?;
            self.producer.send(channel, key, message.body, &headers).await
        };
        let outcome = match timeout {
            Some(limit) => tokio::time::timeout(limit, work).await.map_err(|_| KafkaError::Timeout).and_then(|r| r),
            None => work.await,
        };
        match outcome {
            Ok(written) => {
                let position = format!("{}:{}", written.partition, written.offset);
                Ok(PublishResult {
                    id: id.map_or_else(|| position.clone(), str::to_owned),
                    channel: channel.to_owned(),
                    provider: "kafka",
                    acknowledgement: ACK,
                    position: Some(position),
                })
            }
            Err(KafkaError::Timeout) => Err(DispatchError::new("PSO_DISPATCH_TIMEOUT", format!("publish to {channel} timed out"))),
            Err(e) => Err(DispatchError::new("PSO_DISPATCH_PUBLISH_FAILED", format!("publish to {channel} failed ({})", kind(&e)))),
        }
    }

    pub(crate) async fn subscribe(&self, subscription: Subscription, on: OnMessage) -> Result<SubscriptionHandle, DispatchError> {
        self.ready()?;
        let topology = |e: &KafkaError| DispatchError::new("PSO_DISPATCH_SUBSCRIBE", format!("cannot create the topics ({})", kind(e)));
        self.topic(&subscription.channel).await.map_err(|e| topology(&e))?;
        let tiers: Vec<String> =
            subscription.retry_tiers.iter().map(|ms| kafka_retry_topic(&subscription.channel, &subscription.group, *ms)).collect();
        for tier in &tiers {
            self.topic(tier).await.map_err(|e| topology(&e))?;
        }
        let concurrency = subscription.concurrency.max(1);
        let permits = Arc::new(Semaphore::new(concurrency as usize));
        let running = Arc::new(AtomicBool::new(true));
        let wake = Arc::new(Notify::new());
        let logger = Arc::clone(&self.logger);
        let on_error: OnError = Arc::new(move |topic: &str, partition: i32, e: &KafkaError| {
            logger.error(
                LOG,
                "a Kafka partition cannot be read; it waits (no message is skipped)",
                &[("topic", topic.into()), ("partition", i64::from(partition).into()), ("error", e.to_string().into())],
            );
        });
        let start = |group: &str, topics: Vec<String>, due: Option<String>| {
            GroupConsumer::start(
                Arc::clone(&self.cluster),
                group,
                topics,
                Arc::clone(&running),
                Arc::clone(&wake),
                Arc::clone(&permits),
                due,
                handler(&subscription, Arc::clone(&on)),
                Arc::clone(&on_error),
            )
        };
        let (main, main_task) = start(&subscription.group, vec![subscription.channel.clone()], None);
        let mut consumers = vec![main];
        let mut tasks = vec![main_task];
        if !tiers.is_empty() {
            let (retry, retry_task) = start(&kafka_retry_group(&subscription.group), tiers, Some(DUE_HEADER.to_owned()));
            consumers.push(retry);
            tasks.push(retry_task);
        }
        let finish = Box::pin(async move {
            // leaving at once lets the other members take the partitions without waiting for the session to expire
            for c in consumers {
                c.leave().await;
            }
        });
        Ok(SubscriptionHandle::new(running, wake, permits, concurrency, tasks).with_finish(finish))
    }

    pub(crate) async fn ack(token: &KafkaToken) -> Result<(), DispatchError> {
        token
            .commit
            .commit()
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_ACK_FAILED", format!("the offset commit failed ({})", kind(&e))))?;
        token.acked.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Sends a copy to the tier's delay topic, with the same key, and commits the delivery once every in-sync replica has the copy.
    pub(crate) async fn retry_later(
        &self,
        delivery: &Delivery,
        token: &KafkaToken,
        headers: &Headers,
        delay_ms: u64,
    ) -> Result<(), DispatchError> {
        let topic = kafka_retry_topic(&delivery.channel, &token.group, delay_ms);
        let headers: Vec<(&str, &[u8])> = headers.iter().map(|(k, v)| (k.as_str(), v.as_bytes())).collect();
        let sent = async {
            self.topic(&topic).await?;
            self.producer.send(&topic, token.key.as_deref(), &delivery.body, &headers).await
        };
        sent.await.map_err(|e| DispatchError::new("PSO_DISPATCH_RETRY", format!("scheduling the retry failed ({})", kind(&e))))?;
        KafkaTransport::ack(token).await
    }

    pub(crate) async fn health(&self) -> Health {
        if !self.connected.load(Ordering::SeqCst) {
            return Health { up: false, detail: "not connected".to_owned() };
        }
        match tokio::time::timeout(Duration::from_secs(5), self.cluster.ping()).await {
            Ok(Ok(())) => Health { up: true, detail: "metadata answered".to_owned() },
            Ok(Err(e)) => Health { up: false, detail: format!("metadata failed ({})", kind(&e)) },
            Err(_) => Health { up: false, detail: "metadata failed (timeout)".to_owned() },
        }
    }

    /// The end offset minus the committed offset, over the partitions (from the first retained offset where the group never
    /// committed).
    pub(crate) async fn consumer_backlog(&self, channel: &str, group: &str) -> Result<(Option<i64>, Option<i64>), DispatchError> {
        let failed = |e: &KafkaError| DispatchError::new("PSO_DISPATCH_BACKLOG", format!("the offsets could not be read ({})", kind(e)));
        let high = self.cluster.offsets(channel, false).await.map_err(|e| failed(&e))?;
        let low = self.cluster.offsets(channel, true).await.map_err(|e| failed(&e))?;
        let partitions: Vec<i32> = high.iter().map(|(p, _)| *p).collect();
        let committed = self.cluster.committed(group, channel, &partitions).await.map_err(|e| failed(&e))?;
        let lag = high
            .iter()
            .map(|(p, end)| {
                let start = committed.iter().find(|(q, o)| q == p && *o >= 0).map(|(_, o)| *o);
                let start = start.or_else(|| low.iter().find(|(q, _)| q == p).map(|(_, o)| *o)).unwrap_or(0);
                (end - start).max(0)
            })
            .sum();
        Ok((Some(lag), None))
    }

    /// The records kept in the dead-letter topic (0 when it does not exist yet: nothing was dead-lettered).
    pub(crate) async fn dead_letter_depth(&self, dead_letter_channel: &str) -> Result<i64, DispatchError> {
        let failed = |e: &KafkaError| DispatchError::new("PSO_DISPATCH_BACKLOG", format!("the offsets could not be read ({})", kind(e)));
        if self.cluster.partitions(dead_letter_channel).await.map_err(|e| failed(&e))?.is_none() {
            return Ok(0);
        }
        let high = self.cluster.offsets(dead_letter_channel, false).await.map_err(|e| failed(&e))?;
        let low = self.cluster.offsets(dead_letter_channel, true).await.map_err(|e| failed(&e))?;
        Ok(high.iter().map(|(p, h)| (h - low.iter().find(|(q, _)| q == p).map_or(0, |(_, l)| *l)).max(0)).sum())
    }

    pub(crate) async fn close(&self) {
        self.connected.store(false, Ordering::SeqCst);
        self.cluster.close().await;
    }
}

/// What the group consumers call for each record: a delivery for the engine; `true` once the engine committed it.
fn handler(subscription: &Subscription, on: OnMessage) -> Handler {
    let channel = subscription.channel.clone();
    let group = subscription.group.clone();
    Arc::new(move |m: Message| {
        let acked = Arc::new(AtomicBool::new(false));
        let headers: Headers = m
            .record
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), v.as_deref().map_or_else(String::new, |b| String::from_utf8_lossy(b).into_owned())))
            .collect();
        let delivery = Delivery {
            channel: channel.clone(),
            body: m.record.value.unwrap_or_default(),
            headers,
            token: Token::Kafka(Box::new(KafkaToken {
                commit: m.commit,
                acked: Arc::clone(&acked),
                key: m.record.key,
                group: group.clone(),
            })),
        };
        let on = Arc::clone(&on);
        Box::pin(async move {
            on(delivery).await;
            acked.load(Ordering::SeqCst)
        })
    })
}
