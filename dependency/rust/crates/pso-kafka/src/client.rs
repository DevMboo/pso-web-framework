//! Connections and metadata: one request at a time per connection, one shared connection per broker, and the leaders of the
//! partitions read from the cluster (read again when a broker says it no longer leads one).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, PoisonError};
use std::time::Duration;

use pso_http::tls::{ClientStream, ConnectError};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use crate::KafkaError;
use crate::protocol::{self, Api, Metadata, PartitionMeta};

pub(crate) fn lock<T>(m: &StdMutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The bootstrap brokers: `host:port` pairs, comma-separated (`[::1]:9092` for IPv6).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Brokers(pub Vec<(String, u16)>);

impl Brokers {
    /// Reads `host:port,host:port`.
    ///
    /// # Errors
    /// What is wrong, naming the entry (never a credential: the list holds none).
    pub fn parse(text: &str) -> Result<Brokers, String> {
        let mut out = Vec::new();
        for entry in text.split(',').map(str::trim).filter(|e| !e.is_empty()) {
            if entry.contains("://") {
                return Err(format!("\"{entry}\" must be host:port, without a scheme"));
            }
            let (host, port) = entry.rsplit_once(':').ok_or_else(|| format!("\"{entry}\" has no port (host:port)"))?;
            let host = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
            if host.is_empty() || host.contains(['/', '@', ' ']) {
                return Err(format!("\"{entry}\" has no valid host"));
            }
            let port = port.parse::<u16>().ok().filter(|p| *p > 0).ok_or_else(|| format!("\"{entry}\" has no valid port"))?;
            out.push((host.to_ascii_lowercase(), port));
        }
        if out.is_empty() {
            return Err("no broker is listed (host:port,host:port)".to_owned());
        }
        Ok(Brokers(out))
    }
}

/// How connections are made and how long a call may take.
#[derive(Clone, Debug)]
pub struct Options {
    /// The name the brokers log for this client (the service name).
    pub client_id: String,
    /// TLS to every broker.
    pub tls: bool,
    /// A private certificate authority (otherwise `SSL_CERT_FILE` or the system bundle).
    pub ca_file: Option<PathBuf>,
    /// The setting that names `ca_file`, for messages.
    pub ca_setting: &'static str,
    /// The deadline of a TCP connection, TLS handshake and version check together.
    pub connect_timeout: Duration,
    /// The deadline of an ordinary request.
    pub request_timeout: Duration,
    /// The largest response accepted.
    pub max_response: usize,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            client_id: "pso".to_owned(),
            tls: false,
            ca_file: None,
            ca_setting: "the Kafka CA file",
            connect_timeout: Duration::from_secs(10),
            request_timeout: Duration::from_secs(30),
            max_response: 8 * 1024 * 1024,
        }
    }
}

fn io_error(e: &std::io::Error) -> KafkaError {
    KafkaError::Unavailable(e.kind().to_string())
}

/// One connection to one broker: a request, then its response.
pub(crate) struct Connection {
    stream: ClientStream,
    correlation: i32,
    client_id: String,
    max_response: usize,
    broken: bool,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection").field("tls", &self.stream.is_tls()).field("broken", &self.broken).finish_non_exhaustive()
    }
}

impl Connection {
    /// Connects and checks the broker speaks every version PSO uses.
    pub(crate) async fn open(host: &str, port: u16, options: &Options) -> Result<Connection, KafkaError> {
        let open = async {
            let stream = ClientStream::connect(host, port, options.tls, options.ca_file.as_deref(), options.ca_setting).await.map_err(
                |e| match e {
                    ConnectError::Unavailable(m) => KafkaError::Unavailable(m),
                    ConnectError::Tls(m) => KafkaError::Tls(m),
                },
            )?;
            let mut c = Connection {
                stream,
                correlation: 0,
                client_id: options.client_id.clone(),
                max_response: options.max_response,
                broken: false,
            };
            let versions = c.call(Api::ApiVersions, &[], options.request_timeout).await?;
            Api::check(&protocol::api_versions(&versions)?)?;
            Ok(c)
        };
        tokio::time::timeout(options.connect_timeout, open).await.map_err(|_| KafkaError::Timeout)?
    }

    pub(crate) fn is_broken(&self) -> bool {
        self.broken
    }

    /// Sends a request and returns the response body. A failure, a timeout or a response that does not match leaves the
    /// connection unusable.
    pub(crate) async fn call(&mut self, api: Api, body: &[u8], timeout: Duration) -> Result<Vec<u8>, KafkaError> {
        if self.broken {
            return Err(KafkaError::Unavailable("the connection broke".to_owned()));
        }
        self.correlation = self.correlation.wrapping_add(1);
        let correlation = self.correlation;
        let request = protocol::frame(api, correlation, &self.client_id, body)?;
        let exchange = async {
            self.stream.write_all(&request).await.map_err(|e| io_error(&e))?;
            self.stream.flush().await.map_err(|e| io_error(&e))?;
            let mut size = [0u8; 4];
            self.stream.read_exact(&mut size).await.map_err(|e| io_error(&e))?;
            let size =
                usize::try_from(i32::from_be_bytes(size)).map_err(|_| KafkaError::Protocol("a negative response size".to_owned()))?;
            if !(4..=self.max_response).contains(&size) {
                return Err(KafkaError::Protocol(format!("a response of {size} bytes is outside the limits")));
            }
            let mut response = vec![0u8; size];
            self.stream.read_exact(&mut response).await.map_err(|e| io_error(&e))?;
            Ok(response)
        };
        let result = match tokio::time::timeout(timeout, exchange).await {
            Ok(r) => r,
            Err(_) => Err(KafkaError::Timeout),
        };
        let response = match result {
            Ok(r) => r,
            Err(e) => {
                self.broken = true;
                return Err(e);
            }
        };
        if response[..4] != correlation.to_be_bytes() {
            self.broken = true;
            return Err(KafkaError::Protocol("a response answers another request".to_owned()));
        }
        Ok(response[4..].to_vec())
    }
}

/// A shared connection slot.
pub(crate) type Slot = Arc<Mutex<Option<Connection>>>;

/// The cluster: its brokers, the leaders of the partitions in use, and one shared connection per broker.
pub struct Cluster {
    bootstrap: Brokers,
    options: Options,
    brokers: StdMutex<HashMap<i32, (String, u16)>>,
    topics: StdMutex<HashMap<String, Vec<PartitionMeta>>>,
    slots: StdMutex<HashMap<i32, Slot>>,
    bootstrap_slot: Slot,
    controller: AtomicI32,
}

impl std::fmt::Debug for Cluster {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cluster").field("bootstrap", &self.bootstrap).field("tls", &self.options.tls).finish_non_exhaustive()
    }
}

impl Cluster {
    /// A cluster reached through `bootstrap`; nothing connects yet.
    pub fn new(bootstrap: Brokers, options: Options) -> Cluster {
        Cluster {
            bootstrap,
            options,
            brokers: StdMutex::new(HashMap::new()),
            topics: StdMutex::new(HashMap::new()),
            slots: StdMutex::new(HashMap::new()),
            bootstrap_slot: Arc::new(Mutex::new(None)),
            controller: AtomicI32::new(-1),
        }
    }

    /// The connection options.
    pub fn options(&self) -> &Options {
        &self.options
    }

    /// The host and port of a broker, as the metadata announced it.
    pub(crate) fn address(&self, node: i32) -> Option<(String, u16)> {
        lock(&self.brokers).get(&node).cloned()
    }

    /// A new connection of its own to a broker (a long fetch, a group coordinator).
    pub(crate) async fn dedicated(&self, host: &str, port: u16) -> Result<Connection, KafkaError> {
        Connection::open(host, port, &self.options).await
    }

    async fn call_slot(
        &self,
        slot: &Slot,
        target: Option<(String, u16)>,
        api: Api,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Vec<u8>, KafkaError> {
        let mut guard = slot.lock().await;
        if guard.as_ref().is_none_or(Connection::is_broken) {
            *guard = None;
            let connection = match &target {
                Some((host, port)) => Connection::open(host, *port, &self.options).await?,
                None => self.open_bootstrap().await?,
            };
            *guard = Some(connection);
        }
        let Some(connection) = guard.as_mut() else { return Err(KafkaError::Unavailable("no connection".to_owned())) };
        connection.call(api, body, timeout).await
    }

    async fn open_bootstrap(&self) -> Result<Connection, KafkaError> {
        let mut last = KafkaError::Unavailable("no broker is listed".to_owned());
        for (host, port) in &self.bootstrap.0 {
            match Connection::open(host, *port, &self.options).await {
                Ok(c) => return Ok(c),
                Err(e @ (KafkaError::Tls(_) | KafkaError::Protocol(_))) => return Err(e),
                Err(e) => last = e,
            }
        }
        Err(last)
    }

    /// A request to any broker (the bootstrap connection).
    pub(crate) async fn call_any(&self, api: Api, body: &[u8]) -> Result<Vec<u8>, KafkaError> {
        self.call_slot(&self.bootstrap_slot, None, api, body, self.options.request_timeout).await
    }

    /// A request to one broker.
    pub(crate) async fn call_node(&self, node: i32, api: Api, body: &[u8], timeout: Duration) -> Result<Vec<u8>, KafkaError> {
        let address = self.address(node).ok_or_else(|| KafkaError::Unavailable(format!("broker {node} is not in the metadata")))?;
        let slot = Arc::clone(lock(&self.slots).entry(node).or_default());
        self.call_slot(&slot, Some(address), api, body, timeout).await
    }

    /// Reads the metadata of `topics` (and the brokers) and keeps it.
    ///
    /// # Errors
    /// A broker that cannot be reached or answers badly.
    pub async fn refresh(&self, topics: &[&str]) -> Result<Metadata, KafkaError> {
        let body = self.call_any(Api::Metadata, &protocol::metadata_request(topics)?).await?;
        let (metadata, controller) = protocol::metadata(&body)?;
        self.controller.store(controller, Ordering::Relaxed);
        {
            let mut brokers = lock(&self.brokers);
            for b in &metadata.brokers {
                brokers.insert(b.node, (b.host.clone(), b.port));
            }
        }
        let mut cache = lock(&self.topics);
        for t in &metadata.topics {
            if t.error == 0 && !t.partitions.is_empty() {
                cache.insert(t.name.clone(), t.partitions.clone());
            } else {
                cache.remove(&t.name);
            }
        }
        Ok(metadata)
    }

    /// Forgets what is known about a topic, so the next use reads the metadata again (a leader moved).
    pub(crate) fn forget(&self, topic: &str) {
        lock(&self.topics).remove(topic);
    }

    /// The partitions of a topic and their leaders (`None`: the topic does not exist).
    ///
    /// # Errors
    /// A broker that cannot be reached.
    pub async fn partitions(&self, topic: &str) -> Result<Option<Vec<PartitionMeta>>, KafkaError> {
        if let Some(known) = lock(&self.topics).get(topic).cloned()
            && known.iter().all(|p| p.leader >= 0)
        {
            return Ok(Some(known));
        }
        let metadata = self.refresh(&[topic]).await?;
        Ok(metadata.topics.into_iter().find(|t| t.name == topic && t.error == 0).map(|t| t.partitions).filter(|p| !p.is_empty()))
    }

    /// Makes sure a topic exists: created with `partitions` and `replication` when `create`, and waited for until every
    /// partition has a leader.
    ///
    /// # Errors
    /// [`KafkaError::Broker`] with code 3 when it does not exist and `create` is false; the broker's refusal to create it.
    pub async fn ensure_topic(
        &self,
        topic: &str,
        create: bool,
        partitions: i32,
        replication: i16,
    ) -> Result<Vec<PartitionMeta>, KafkaError> {
        if let Some(known) = self.partitions(topic).await? {
            return Ok(known);
        }
        if !create {
            return Err(KafkaError::Broker { code: 3, api: "Metadata" });
        }
        let body = protocol::create_topic_request(topic, partitions, replication, 10_000)?;
        let controller = self.controller.load(Ordering::Relaxed);
        let answer = if controller >= 0 && self.address(controller).is_some() {
            self.call_node(controller, Api::CreateTopics, &body, self.options.request_timeout).await?
        } else {
            self.call_any(Api::CreateTopics, &body).await?
        };
        match protocol::create_topic(&answer)? {
            0 | 36 => {} // created, or created meanwhile by another service
            code => return Err(KafkaError::Broker { code, api: "CreateTopics" }),
        }
        for attempt in 0..50u64 {
            if let Some(known) = self.partitions(topic).await?
                && known.iter().all(|p| p.leader >= 0)
            {
                return Ok(known);
            }
            tokio::time::sleep(Duration::from_millis(100 + attempt * 20)).await;
        }
        Err(KafkaError::Broker { code: 5, api: "Metadata" })
    }

    /// The first (`earliest`) or next offsets of every partition of a topic.
    ///
    /// # Errors
    /// A broker that cannot be reached or answers with an error.
    pub async fn offsets(&self, topic: &str, earliest: bool) -> Result<Vec<(i32, i64)>, KafkaError> {
        let partitions = self.partitions(topic).await?.ok_or(KafkaError::Broker { code: 3, api: "Metadata" })?;
        let mut by_leader: HashMap<i32, Vec<i32>> = HashMap::new();
        for p in &partitions {
            by_leader.entry(p.leader).or_default().push(p.index);
        }
        let mut out = Vec::new();
        for (leader, list) in by_leader {
            let body = protocol::list_offsets_request(topic, &list, if earliest { -2 } else { -1 })?;
            let answer = self.call_node(leader, Api::ListOffsets, &body, self.options.request_timeout).await;
            match answer.and_then(|a| protocol::list_offsets(&a)) {
                Ok(found) => out.extend(found),
                Err(e) => {
                    self.forget(topic);
                    return Err(e);
                }
            }
        }
        out.sort_unstable();
        Ok(out)
    }

    /// The coordinator of a consumer group.
    pub(crate) async fn coordinator(&self, group: &str) -> Result<protocol::Broker, KafkaError> {
        let mut last = KafkaError::Timeout;
        for attempt in 0..30u64 {
            match self
                .call_any(Api::FindCoordinator, &protocol::find_coordinator_request(group)?)
                .await
                .and_then(|b| protocol::find_coordinator(&b))
            {
                Ok(b) => {
                    lock(&self.brokers).insert(b.node, (b.host.clone(), b.port));
                    return Ok(b);
                }
                Err(e) if e.is_retriable() => last = e,
                Err(e) => return Err(e),
            }
            tokio::time::sleep(Duration::from_millis(100 + attempt * 50)).await;
        }
        Err(last)
    }

    /// The offsets a group committed for the partitions of a topic (`-1`: never committed).
    ///
    /// # Errors
    /// A broker that cannot be reached or answers with an error.
    pub async fn committed(&self, group: &str, topic: &str, partitions: &[i32]) -> Result<Vec<(i32, i64)>, KafkaError> {
        let coordinator = self.coordinator(group).await?;
        let body = protocol::offset_fetch_request(group, topic, partitions)?;
        let answer = self.call_node(coordinator.node, Api::OffsetFetch, &body, self.options.request_timeout).await?;
        protocol::offset_fetch(&answer)
    }

    /// Whether a broker answers a metadata request.
    ///
    /// # Errors
    /// The failure.
    pub async fn ping(&self) -> Result<(), KafkaError> {
        self.refresh(&[]).await.map(|_| ())
    }

    /// Drops every connection.
    pub async fn close(&self) {
        let slots: Vec<Slot> = lock(&self.slots).drain().map(|(_, s)| s).collect();
        for slot in slots.iter().chain(std::iter::once(&self.bootstrap_slot)) {
            *slot.lock().await = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broker_lists_are_read() {
        assert_eq!(
            Brokers::parse("Kafka-1:9092, kafka-2:9093,[::1]:9094").ok(),
            Some(Brokers(vec![("kafka-1".to_owned(), 9092), ("kafka-2".to_owned(), 9093), ("::1".to_owned(), 9094)]))
        );
        for bad in ["", "kafka", "kafka:0", "kafka:x", "PLAINTEXT://kafka:9092", ":9092", "user@kafka:9092"] {
            assert!(Brokers::parse(bad).is_err(), "{bad}");
        }
    }
}
