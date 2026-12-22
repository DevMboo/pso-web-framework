//! The idempotent producer: `acks=all`, one record in flight per partition, each numbered with the producer's id, epoch and
//! sequence, so a retry after a lost answer is recognised by the broker and never written twice.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::Mutex;

use crate::client::lock;
use crate::protocol::{self, Api};
use crate::wire::{self, ProducerIdentity};
use crate::{Cluster, KafkaError};

/// Where a record was written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Sent {
    /// The partition.
    pub partition: i32,
    /// Its offset (`-1` when the broker recognised a retry of a record it had already written).
    pub offset: i64,
}

/// One lock per partition: the record in flight.
type Gates = HashMap<(String, i32), Arc<Mutex<()>>>;

#[derive(Default)]
struct Sequences {
    identity: Option<(i64, i16)>,
    next: HashMap<(String, i32), i32>,
}

/// The producer of one cluster.
pub struct Producer {
    cluster: Arc<Cluster>,
    sequences: StdMutex<Sequences>,
    identity_lock: Mutex<()>,
    partitions: StdMutex<Gates>,
    round_robin: AtomicUsize,
}

impl std::fmt::Debug for Producer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Producer").field("cluster", &self.cluster).finish_non_exhaustive()
    }
}

/// Errors after which the producer asks for a new identity and numbers from zero again.
fn lost_identity(code: i16) -> bool {
    matches!(code, 45 | 47 | 59) // out of order sequence, invalid producer epoch, unknown producer id
}

impl Producer {
    /// A producer for `cluster`.
    pub fn new(cluster: Arc<Cluster>) -> Producer {
        Producer {
            cluster,
            sequences: StdMutex::new(Sequences::default()),
            identity_lock: Mutex::new(()),
            partitions: StdMutex::new(HashMap::new()),
            round_robin: AtomicUsize::new(0),
        }
    }

    async fn identity(&self) -> Result<(i64, i16), KafkaError> {
        if let Some(id) = lock(&self.sequences).identity {
            return Ok(id);
        }
        let _one = self.identity_lock.lock().await;
        if let Some(id) = lock(&self.sequences).identity {
            return Ok(id);
        }
        // a new cluster loads its transaction state first (14, 15): the identity is asked for again meanwhile
        let mut attempt = 0u64;
        let id = loop {
            let answer = self.cluster.call_any(Api::InitProducerId, &protocol::init_producer_request()).await;
            match answer.and_then(|body| protocol::init_producer(&body)) {
                Ok(id) => break id,
                Err(e) if e.is_retriable() && attempt < 40 => attempt += 1,
                Err(e) => return Err(e),
            }
            tokio::time::sleep(Duration::from_millis(100 + 25 * attempt)).await;
        };
        let mut s = lock(&self.sequences);
        s.identity = Some(id);
        s.next.clear();
        Ok(id)
    }

    fn reset_identity(&self, failed: (i64, i16)) {
        let mut s = lock(&self.sequences);
        if s.identity == Some(failed) {
            s.identity = None;
            s.next.clear();
        }
    }

    /// Writes one record to `topic` (which must exist): the partition of `key` (murmur2, like the Java client), or the next one in
    /// turn without a key. Returns once every in-sync replica has it. A retriable failure (no leader yet, a moved leader, a lost
    /// connection) is tried again, with the same sequence number, for up to the request timeout.
    ///
    /// # Errors
    /// [`KafkaError::Broker`] with the broker's refusal; [`KafkaError::Unavailable`] or [`KafkaError::Timeout`] when no attempt
    /// was answered in that time.
    pub async fn send(&self, topic: &str, key: Option<&[u8]>, value: &[u8], headers: &[(&str, &[u8])]) -> Result<Sent, KafkaError> {
        let started = std::time::Instant::now();
        let budget = self.cluster.options().request_timeout;
        let mut pause = Duration::from_millis(100);
        loop {
            match self.attempt(topic, key, value, headers).await {
                Ok(sent) => return Ok(sent),
                Err(e) if (e.is_retriable() || e.code().is_some_and(lost_identity)) && started.elapsed() + pause < budget => {
                    self.cluster.forget(topic);
                }
                Err(e) => return Err(e),
            }
            tokio::time::sleep(pause).await;
            pause = (pause * 2).min(Duration::from_secs(1));
        }
    }

    async fn attempt(&self, topic: &str, key: Option<&[u8]>, value: &[u8], headers: &[(&str, &[u8])]) -> Result<Sent, KafkaError> {
        let partitions = self.cluster.partitions(topic).await?.ok_or(KafkaError::Broker { code: 3, api: "Metadata" })?;
        let index = match key {
            Some(k) => wire::partition_of(k, partitions.len()),
            None => self.round_robin.fetch_add(1, Ordering::Relaxed) % partitions.len().max(1),
        };
        let meta = partitions.get(index).ok_or(KafkaError::Broker { code: 3, api: "Metadata" })?;
        if meta.leader < 0 {
            return Err(KafkaError::Broker { code: 5, api: "Metadata" });
        }
        let partition = meta.index;
        // one record in flight per partition: its sequence is the next one only once the previous one was answered
        let gate = Arc::clone(lock(&self.partitions).entry((topic.to_owned(), partition)).or_default());
        let _in_flight = gate.lock().await;
        let identity = self.identity().await?;
        let sequence = lock(&self.sequences).next.get(&(topic.to_owned(), partition)).copied().unwrap_or(0);
        let now =
            i64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())).unwrap_or(0);
        let batch = wire::encode_batch(key, value, headers, now, ProducerIdentity { id: identity.0, epoch: identity.1, sequence })?;
        let timeout = self.cluster.options().request_timeout;
        let body = protocol::produce_request(topic, partition, &batch, i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX))?;
        let answer = self.cluster.call_node(meta.leader, Api::Produce, &body, timeout + Duration::from_secs(1)).await?;
        let (code, offset) = protocol::produce(&answer)?;
        match code {
            0 | 46 => {
                // written, or recognised as a retry of a record already written (duplicate sequence)
                let mut s = lock(&self.sequences);
                if s.identity == Some(identity) {
                    s.next.insert((topic.to_owned(), partition), sequence.checked_add(1).unwrap_or(0));
                }
                Ok(Sent { partition, offset: if code == 0 { offset } else { -1 } })
            }
            code if lost_identity(code) => {
                self.reset_identity(identity);
                Err(KafkaError::Broker { code, api: "Produce" })
            }
            code => Err(KafkaError::Broker { code, api: "Produce" }),
        }
    }
}
