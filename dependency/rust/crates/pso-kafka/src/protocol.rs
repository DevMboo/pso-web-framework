//! The requests PSO sends and the responses it reads, one version each.
//!
//! The versions are the newest ones before the "flexible" encoding that brokers from Kafka 2.x to 4.x all accept (Kafka 4.0 removed the
//! oldest versions of several APIs, KIP-896): `ApiVersions` 0, `Metadata` 4, `Produce` 3, `Fetch` 4, `ListOffsets` 1,
//! `FindCoordinator` 1, `JoinGroup` 5, `SyncGroup` 3, `Heartbeat` 3, `LeaveGroup` 3, `OffsetCommit` 7, `OffsetFetch` 5,
//! `CreateTopics` 4 and `InitProducerId` 1. [`Api::check`] compares them with what the broker announces at connection.

use crate::KafkaError;
use crate::wire::{Reader, Writer};

/// One API and the version PSO speaks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Api {
    /// `Produce` v3.
    Produce,
    /// `Fetch` v4.
    Fetch,
    /// `ListOffsets` v1.
    ListOffsets,
    /// `Metadata` v4.
    Metadata,
    /// `OffsetCommit` v7.
    OffsetCommit,
    /// `OffsetFetch` v5.
    OffsetFetch,
    /// `FindCoordinator` v1.
    FindCoordinator,
    /// `JoinGroup` v5.
    JoinGroup,
    /// `Heartbeat` v3.
    Heartbeat,
    /// `LeaveGroup` v3.
    LeaveGroup,
    /// `SyncGroup` v3.
    SyncGroup,
    /// `ApiVersions` v0.
    ApiVersions,
    /// `CreateTopics` v4.
    CreateTopics,
    /// `InitProducerId` v1.
    InitProducerId,
}

impl Api {
    /// Every API PSO uses.
    pub const ALL: [Api; 14] = [
        Api::Produce,
        Api::Fetch,
        Api::ListOffsets,
        Api::Metadata,
        Api::OffsetCommit,
        Api::OffsetFetch,
        Api::FindCoordinator,
        Api::JoinGroup,
        Api::Heartbeat,
        Api::LeaveGroup,
        Api::SyncGroup,
        Api::ApiVersions,
        Api::CreateTopics,
        Api::InitProducerId,
    ];

    /// `(api key, version)`.
    pub fn key_version(self) -> (i16, i16) {
        match self {
            Api::Produce => (0, 3),
            Api::Fetch => (1, 4),
            Api::ListOffsets => (2, 1),
            Api::Metadata => (3, 4),
            Api::OffsetCommit => (8, 7),
            Api::OffsetFetch => (9, 5),
            Api::FindCoordinator => (10, 1),
            Api::JoinGroup => (11, 5),
            Api::Heartbeat => (12, 3),
            Api::LeaveGroup => (13, 3),
            Api::SyncGroup => (14, 3),
            Api::ApiVersions => (18, 0),
            Api::CreateTopics => (19, 4),
            Api::InitProducerId => (22, 1),
        }
    }

    /// The name, for messages.
    pub fn name(self) -> &'static str {
        match self {
            Api::Produce => "Produce",
            Api::Fetch => "Fetch",
            Api::ListOffsets => "ListOffsets",
            Api::Metadata => "Metadata",
            Api::OffsetCommit => "OffsetCommit",
            Api::OffsetFetch => "OffsetFetch",
            Api::FindCoordinator => "FindCoordinator",
            Api::JoinGroup => "JoinGroup",
            Api::Heartbeat => "Heartbeat",
            Api::LeaveGroup => "LeaveGroup",
            Api::SyncGroup => "SyncGroup",
            Api::ApiVersions => "ApiVersions",
            Api::CreateTopics => "CreateTopics",
            Api::InitProducerId => "InitProducerId",
        }
    }

    /// Refuses a broker that does not accept every version PSO speaks, naming the first one missing.
    ///
    /// # Errors
    /// [`KafkaError::Protocol`].
    pub fn check(ranges: &[(i16, i16, i16)]) -> Result<(), KafkaError> {
        for api in Api::ALL {
            let (key, version) = api.key_version();
            let accepted = ranges.iter().any(|(k, min, max)| *k == key && (*min..=*max).contains(&version));
            if !accepted {
                return Err(KafkaError::Protocol(format!("the broker does not accept {} v{version}", api.name())));
            }
        }
        Ok(())
    }
}

/// A request frame: size, header v1 (key, version, correlation id, client id), body.
///
/// # Errors
/// [`KafkaError::Protocol`] for a client id or body too long.
pub fn frame(api: Api, correlation: i32, client_id: &str, body: &[u8]) -> Result<Vec<u8>, KafkaError> {
    let (key, version) = api.key_version();
    let mut w = Writer::default();
    w.i32(0).i16(key).i16(version).i32(correlation).string(client_id)?;
    w.out.extend_from_slice(body);
    let size = i32::try_from(w.out.len() - 4).map_err(|_| KafkaError::Protocol("a request is too long".to_owned()))?;
    w.out[..4].copy_from_slice(&size.to_be_bytes());
    Ok(w.out)
}

/// A broker error code that is not 0.
fn check(code: i16, api: Api) -> Result<(), KafkaError> {
    if code == 0 { Ok(()) } else { Err(KafkaError::Broker { code, api: api.name() }) }
}

// ------------------------------------------------------------------------------------------------------------------------- versions

/// `ApiVersions` v0: every `(api key, min, max)`.
///
/// # Errors
/// The broker's error, or [`KafkaError::Protocol`].
pub fn api_versions(body: &[u8]) -> Result<Vec<(i16, i16, i16)>, KafkaError> {
    let mut r = Reader::new(body);
    check(r.i16()?, Api::ApiVersions)?;
    let n = r.len(6)?.unwrap_or(0);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push((r.i16()?, r.i16()?, r.i16()?));
    }
    r.end()?;
    Ok(out)
}

// ------------------------------------------------------------------------------------------------------------------------- metadata

/// A broker of the cluster.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Broker {
    /// Its node id.
    pub node: i32,
    /// Its advertised host.
    pub host: String,
    /// Its advertised port.
    pub port: u16,
}

/// A partition and its leader.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PartitionMeta {
    /// The partition.
    pub index: i32,
    /// The leader's node id (`-1` while there is none).
    pub leader: i32,
    /// The error of the partition (0: none).
    pub error: i16,
}

/// A topic and its partitions.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TopicMeta {
    /// The topic.
    pub name: String,
    /// The error of the topic (3: it does not exist).
    pub error: i16,
    /// Its partitions, by index.
    pub partitions: Vec<PartitionMeta>,
}

/// The cluster as one broker describes it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Metadata {
    /// The brokers.
    pub brokers: Vec<Broker>,
    /// The topics asked for.
    pub topics: Vec<TopicMeta>,
}

/// `Metadata` v4 request for `topics` (never creating one).
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn metadata_request(topics: &[&str]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.len(topics.len())?;
    for t in topics {
        w.string(t)?;
    }
    w.bool(false);
    Ok(w.out)
}

/// `Metadata` v4 response, and the controller's node id.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn metadata(body: &[u8]) -> Result<(Metadata, i32), KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?; // throttle
    let n = r.len(12)?.unwrap_or(0);
    let mut brokers = Vec::with_capacity(n);
    for _ in 0..n {
        let node = r.i32()?;
        let host = r.string()?;
        let port = u16::try_from(r.i32()?).map_err(|_| KafkaError::Protocol("a broker port is out of range".to_owned()))?;
        r.nullable_string()?; // rack
        brokers.push(Broker { node, host, port });
    }
    r.nullable_string()?; // cluster id
    let controller = r.i32()?;
    let n = r.len(9)?.unwrap_or(0);
    let mut topics = Vec::with_capacity(n);
    for _ in 0..n {
        let error = r.i16()?;
        let name = r.string()?;
        r.bool()?; // internal
        let p = r.len(18)?.unwrap_or(0);
        let mut partitions = Vec::with_capacity(p);
        for _ in 0..p {
            let error = r.i16()?;
            let index = r.i32()?;
            let leader = r.i32()?;
            for _ in 0..2 {
                // replicas, in-sync replicas
                let k = r.len(4)?.unwrap_or(0);
                r.take(k * 4)?;
            }
            partitions.push(PartitionMeta { index, leader, error });
        }
        partitions.sort_by_key(|p| p.index);
        topics.push(TopicMeta { name, error, partitions });
    }
    r.end()?;
    Ok((Metadata { brokers, topics }, controller))
}

// ------------------------------------------------------------------------------------------------------------------------- topics

/// `CreateTopics` v4 request: one topic with `partitions` and `replication`, default configuration.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn create_topic_request(topic: &str, partitions: i32, replication: i16, timeout_ms: i32) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.len(1)?.string(topic)?.i32(partitions).i16(replication).len(0)?.len(0)?;
    w.i32(timeout_ms).bool(false);
    Ok(w.out)
}

/// `CreateTopics` v4 response: the error of the topic (36: it exists already, which is not a failure for PSO).
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn create_topic(body: &[u8]) -> Result<i16, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let n = r.len(4)?.unwrap_or(0);
    let mut code = 0;
    for _ in 0..n {
        r.string()?;
        code = r.i16()?;
        r.nullable_string()?;
    }
    r.end()?;
    Ok(code)
}

// ------------------------------------------------------------------------------------------------------------------------- producing

/// `InitProducerId` v1 request (idempotence, no transaction).
pub fn init_producer_request() -> Vec<u8> {
    let mut w = Writer::default();
    w.i16(-1).i32(60_000);
    w.out
}

/// `InitProducerId` v1 response: `(producer id, epoch)`.
///
/// # Errors
/// The broker's error, or [`KafkaError::Protocol`].
pub fn init_producer(body: &[u8]) -> Result<(i64, i16), KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    check(r.i16()?, Api::InitProducerId)?;
    let out = (r.i64()?, r.i16()?);
    r.end()?;
    Ok(out)
}

/// `Produce` v3 request: one batch to one partition, `acks=all`.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn produce_request(topic: &str, partition: i32, batch: &[u8], timeout_ms: i32) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.i16(-1); // transactional id: none
    w.i16(-1)
        .i32(timeout_ms) /* acks = -1: all in-sync replicas */
        .len(1)?
        .string(topic)?
        .len(1)?
        .i32(partition)
        .bytes(batch)?;
    Ok(w.out)
}

/// `Produce` v3 response: `(error, base offset)` of the one partition.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn produce(body: &[u8]) -> Result<(i16, i64), KafkaError> {
    let mut r = Reader::new(body);
    let n = r.len(6)?.unwrap_or(0);
    let mut out = None;
    for _ in 0..n {
        r.string()?;
        let p = r.len(22)?.unwrap_or(0);
        for _ in 0..p {
            r.i32()?;
            let error = r.i16()?;
            let offset = r.i64()?;
            r.i64()?; // log append time
            out = Some((error, offset));
        }
    }
    r.i32()?;
    r.end()?;
    out.ok_or_else(|| KafkaError::Protocol("a produce response without its partition".to_owned()))
}

// ------------------------------------------------------------------------------------------------------------------------- fetching

/// `Fetch` v4 request: one partition from `offset`, waiting up to `max_wait_ms` for data, reading committed records only.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn fetch_request(topic: &str, partition: i32, offset: i64, max_wait_ms: i32, max_bytes: i32) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.i32(-1).i32(max_wait_ms).i32(1).i32(max_bytes).i8(1);
    w.len(1)?.string(topic)?.len(1)?.i32(partition).i64(offset).i32(max_bytes);
    Ok(w.out)
}

/// What a fetch returned for the one partition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fetched<'a> {
    /// The partition's error (0: none; 1: the offset is out of range).
    pub error: i16,
    /// The offset after the last record of the partition.
    pub high_watermark: i64,
    /// The record batches.
    pub records: &'a [u8],
}

/// `Fetch` v4 response.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn fetch(body: &[u8]) -> Result<Fetched<'_>, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let n = r.len(6)?.unwrap_or(0);
    let mut out = None;
    for _ in 0..n {
        r.string()?;
        let p = r.len(30)?.unwrap_or(0);
        for _ in 0..p {
            r.i32()?;
            let error = r.i16()?;
            let high_watermark = r.i64()?;
            r.i64()?; // last stable offset
            if let Some(k) = r.len(16)? {
                r.take(k * 16)?; // aborted transactions: never PSO's (read_committed leaves their records out)
            }
            let records = r.nullable_bytes()?.unwrap_or_default();
            out = Some(Fetched { error, high_watermark, records });
        }
    }
    r.end()?;
    out.ok_or_else(|| KafkaError::Protocol("a fetch response without its partition".to_owned()))
}

/// `ListOffsets` v1 request: the first (`-2`) or next (`-1`) offset of each partition of a topic.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn list_offsets_request(topic: &str, partitions: &[i32], at: i64) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.i32(-1).len(1)?.string(topic)?.len(partitions.len())?;
    for p in partitions {
        w.i32(*p).i64(at);
    }
    Ok(w.out)
}

/// `ListOffsets` v1 response: `(partition, offset)`.
///
/// # Errors
/// The broker's error for a partition, or [`KafkaError::Protocol`].
pub fn list_offsets(body: &[u8]) -> Result<Vec<(i32, i64)>, KafkaError> {
    let mut r = Reader::new(body);
    let n = r.len(6)?.unwrap_or(0);
    let mut out = Vec::new();
    for _ in 0..n {
        r.string()?;
        let p = r.len(22)?.unwrap_or(0);
        for _ in 0..p {
            let index = r.i32()?;
            check(r.i16()?, Api::ListOffsets)?;
            r.i64()?;
            out.push((index, r.i64()?));
        }
    }
    r.end()?;
    Ok(out)
}

// ------------------------------------------------------------------------------------------------------------------------- groups

/// `FindCoordinator` v1 request for a consumer group.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn find_coordinator_request(group: &str) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.i8(0);
    Ok(w.out)
}

/// `FindCoordinator` v1 response.
///
/// # Errors
/// The broker's error, or [`KafkaError::Protocol`].
pub fn find_coordinator(body: &[u8]) -> Result<Broker, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    check(r.i16()?, Api::FindCoordinator)?;
    r.nullable_string()?;
    let node = r.i32()?;
    let host = r.string()?;
    let port = u16::try_from(r.i32()?).map_err(|_| KafkaError::Protocol("a coordinator port is out of range".to_owned()))?;
    r.end()?;
    Ok(Broker { node, host, port })
}

/// The consumer protocol's subscription (version 0): the topics.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn subscription(topics: &[String]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.i16(0).len(topics.len())?;
    for t in topics {
        w.string(t)?;
    }
    w.i32(-1); // user data
    Ok(w.out)
}

/// The topics of a member's subscription.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn subscription_topics(data: &[u8]) -> Result<Vec<String>, KafkaError> {
    let mut r = Reader::new(data);
    r.i16()?;
    let n = r.len(2)?.unwrap_or(0);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        out.push(r.string()?);
    }
    // user data and later fields (owned partitions in version 1+) are not used
    Ok(out)
}

/// A member's assignment (version 0): its partitions per topic.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn assignment(partitions: &[(String, Vec<i32>)]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.i16(0).len(partitions.len())?;
    for (topic, list) in partitions {
        w.string(topic)?.len(list.len())?;
        for p in list {
            w.i32(*p);
        }
    }
    w.i32(-1);
    Ok(w.out)
}

/// The partitions of an assignment, per topic (an empty assignment is no partition).
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn assignment_partitions(data: &[u8]) -> Result<Vec<(String, Vec<i32>)>, KafkaError> {
    if data.is_empty() {
        return Ok(Vec::new());
    }
    let mut r = Reader::new(data);
    r.i16()?;
    let n = r.len(6)?.unwrap_or(0);
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let topic = r.string()?;
        let k = r.len(4)?.unwrap_or(0);
        let mut list = Vec::with_capacity(k);
        for _ in 0..k {
            list.push(r.i32()?);
        }
        out.push((topic, list));
    }
    Ok(out)
}

/// `JoinGroup` v5 request with the `range` protocol.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn join_request(group: &str, member: &str, session_ms: i32, rebalance_ms: i32, metadata: &[u8]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.i32(session_ms).i32(rebalance_ms).string(member)?.i16(-1).string("consumer")?;
    w.len(1)?.string("range")?.bytes(metadata)?;
    Ok(w.out)
}

/// What joining a group answered.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Joined {
    /// The error (79: the member id is required: join again with it).
    pub error: i16,
    /// The generation.
    pub generation: i32,
    /// The leader's member id.
    pub leader: String,
    /// This member's id.
    pub member: String,
    /// For the leader: every member and its subscription.
    pub members: Vec<(String, Vec<u8>)>,
}

/// `JoinGroup` v5 response.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn join(body: &[u8]) -> Result<Joined, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let error = r.i16()?;
    let generation = r.i32()?;
    r.string()?; // protocol
    let leader = r.string()?;
    let member = r.string()?;
    let n = r.len(8)?.unwrap_or(0);
    let mut members = Vec::with_capacity(n);
    for _ in 0..n {
        let id = r.string()?;
        r.nullable_string()?;
        members.push((id, r.bytes()?.to_vec()));
    }
    r.end()?;
    Ok(Joined { error, generation, leader, member, members })
}

/// `SyncGroup` v3 request (the leader sends every assignment; the others none).
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn sync_request(group: &str, generation: i32, member: &str, assignments: &[(String, Vec<u8>)]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.i32(generation).string(member)?.i16(-1).len(assignments.len())?;
    for (id, data) in assignments {
        w.string(id)?.bytes(data)?;
    }
    Ok(w.out)
}

/// `SyncGroup` v3 response: `(error, assignment)`.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn sync(body: &[u8]) -> Result<(i16, Vec<u8>), KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let error = r.i16()?;
    let data = r.bytes()?.to_vec();
    r.end()?;
    Ok((error, data))
}

/// `Heartbeat` v3 request.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn heartbeat_request(group: &str, generation: i32, member: &str) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.i32(generation).string(member)?.i16(-1);
    Ok(w.out)
}

/// `Heartbeat` v3 or `SyncGroup`-like response holding a throttle and an error only.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn error_only(body: &[u8]) -> Result<i16, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let code = r.i16()?;
    r.end()?;
    Ok(code)
}

/// `LeaveGroup` v3 request for one member.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn leave_request(group: &str, member: &str) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.len(1)?.string(member)?.i16(-1);
    Ok(w.out)
}

/// `OffsetCommit` v7 request: the next offset to read of one partition.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn commit_request(group: &str, generation: i32, member: &str, topic: &str, partition: i32, next: i64) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.i32(generation).string(member)?.i16(-1);
    w.len(1)?.string(topic)?.len(1)?.i32(partition).i64(next).i32(-1).i16(-1);
    Ok(w.out)
}

/// `OffsetCommit` v7 response: the error of the one partition.
///
/// # Errors
/// [`KafkaError::Protocol`].
pub fn commit(body: &[u8]) -> Result<i16, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let n = r.len(6)?.unwrap_or(0);
    let mut code = 0;
    for _ in 0..n {
        r.string()?;
        let p = r.len(6)?.unwrap_or(0);
        for _ in 0..p {
            r.i32()?;
            let c = r.i16()?;
            if c != 0 {
                code = c;
            }
        }
    }
    r.end()?;
    Ok(code)
}

/// `OffsetFetch` v5 request: the committed offsets of a group for partitions of a topic.
///
/// # Errors
/// [`KafkaError::Protocol`] for a name too long.
pub fn offset_fetch_request(group: &str, topic: &str, partitions: &[i32]) -> Result<Vec<u8>, KafkaError> {
    let mut w = Writer::default();
    w.string(group)?.len(1)?.string(topic)?.len(partitions.len())?;
    for p in partitions {
        w.i32(*p);
    }
    Ok(w.out)
}

/// `OffsetFetch` v5 response: `(partition, committed offset)` (`-1`: never committed).
///
/// # Errors
/// The broker's error, or [`KafkaError::Protocol`].
pub fn offset_fetch(body: &[u8]) -> Result<Vec<(i32, i64)>, KafkaError> {
    let mut r = Reader::new(body);
    r.i32()?;
    let n = r.len(6)?.unwrap_or(0);
    let mut out = Vec::new();
    for _ in 0..n {
        r.string()?;
        let p = r.len(20)?.unwrap_or(0);
        for _ in 0..p {
            let index = r.i32()?;
            let offset = r.i64()?;
            r.i32()?; // leader epoch
            r.nullable_string()?;
            check(r.i16()?, Api::OffsetFetch)?;
            out.push((index, offset));
        }
    }
    check(r.i16()?, Api::OffsetFetch)?;
    r.end()?;
    Ok(out)
}

/// A member's partitions, per topic.
pub type Assignment = Vec<(String, Vec<i32>)>;

/// The `range` assignment: each topic's partitions split in contiguous ranges over the members subscribed to it, in member-id order.
pub fn range_assign(members: &[(String, Vec<String>)], partitions: &[(String, usize)]) -> Vec<(String, Assignment)> {
    let mut ids: Vec<&String> = members.iter().map(|(id, _)| id).collect();
    ids.sort();
    let mut out: Vec<(String, Assignment)> = ids.iter().map(|id| ((*id).clone(), Vec::new())).collect();
    for (topic, count) in partitions {
        let subscribed: Vec<usize> =
            ids.iter().enumerate().filter(|(_, id)| members.iter().any(|(m, t)| m == **id && t.contains(topic))).map(|(i, _)| i).collect();
        if subscribed.is_empty() {
            continue;
        }
        let per = count / subscribed.len();
        let extra = count % subscribed.len();
        let mut next = 0usize;
        for (n, i) in subscribed.iter().enumerate() {
            let take = per + usize::from(n < extra);
            let list: Vec<i32> = (next..next + take).filter_map(|p| i32::try_from(p).ok()).collect();
            next += take;
            out[*i].1.push((topic.clone(), list));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn range_assignment_splits_contiguously() {
        let members = vec![("b".to_owned(), vec!["t".to_owned()]), ("a".to_owned(), vec!["t".to_owned()])];
        let out = range_assign(&members, &[("t".to_owned(), 3)]);
        assert_eq!(out[0], ("a".to_owned(), vec![("t".to_owned(), vec![0, 1])]));
        assert_eq!(out[1], ("b".to_owned(), vec![("t".to_owned(), vec![2])]));
        let data = assignment(&out[0].1).unwrap_or_default();
        assert_eq!(assignment_partitions(&data).ok(), Some(vec![("t".to_owned(), vec![0, 1])]));
    }

    #[test]
    fn a_broker_missing_a_version_is_named() {
        let mut ranges: Vec<(i16, i16, i16)> = Api::ALL.iter().map(|a| (a.key_version().0, 0, 20)).collect();
        assert!(Api::check(&ranges).is_ok());
        ranges[1] = (1, 12, 17); // Fetch from v12 only
        assert_eq!(Api::check(&ranges), Err(KafkaError::Protocol("the broker does not accept Fetch v4".to_owned())));
    }
}
