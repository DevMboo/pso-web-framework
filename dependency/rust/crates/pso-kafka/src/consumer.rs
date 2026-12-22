//! A member of a consumer group: it joins (the `range` assignment, computed here when this member leads), keeps its place with
//! heartbeats, and reads each assigned partition in order on a connection of its own. A record is handed to the handler once;
//! the partition moves past it only when the handler committed it, otherwise it is read again after a pause. When the group
//! rebalances, the record being handled finishes before the member joins again.

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::sync::{Mutex, Notify, Semaphore};
use tokio::task::JoinHandle;

use crate::client::{Connection, lock};
use crate::protocol::{self, Api};
use crate::wire::{self, Record};
use crate::{Cluster, KafkaError};

const SESSION_MS: i32 = 15_000;
const REBALANCE_MS: i32 = 30_000;
const HEARTBEAT: Duration = Duration::from_secs(3);
const FETCH_WAIT_MS: i32 = 500;
const FETCH_BYTES: i32 = 1024 * 1024;
/// How long the records being handled may take to finish when the group rebalances or stops.
const DRAIN: Duration = Duration::from_secs(10);

/// One generation of this member in the group.
struct Membership {
    group: String,
    generation: i32,
    member: String,
    coordinator: Mutex<Connection>,
    alive: AtomicBool,
    changed: Notify,
    timeout: Duration,
}

impl Membership {
    fn end(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.changed.notify_waiters();
    }

    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
}

/// Commits the offset after one record: the group then never hands that record out again.
#[derive(Clone)]
pub struct Commit {
    membership: Arc<Membership>,
    topic: String,
    partition: i32,
    next: i64,
}

impl std::fmt::Debug for Commit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Commit")
            .field("topic", &self.topic)
            .field("partition", &self.partition)
            .field("next", &self.next)
            .finish_non_exhaustive()
    }
}

impl Commit {
    /// Commits.
    ///
    /// # Errors
    /// [`KafkaError::Broker`] when the group moved on (27: rebalancing, 22: an older generation): another member reads the
    /// record again.
    pub async fn commit(&self) -> Result<(), KafkaError> {
        let m = &self.membership;
        let body = protocol::commit_request(&m.group, m.generation, &m.member, &self.topic, self.partition, self.next)?;
        let answer = m.coordinator.lock().await.call(Api::OffsetCommit, &body, m.timeout).await?;
        match protocol::commit(&answer)? {
            0 => Ok(()),
            code => {
                if matches!(code, 22 | 25 | 27) {
                    m.end();
                }
                Err(KafkaError::Broker { code, api: "OffsetCommit" })
            }
        }
    }
}

/// One record for the handler.
#[derive(Debug)]
pub struct Message {
    /// The topic.
    pub topic: String,
    /// The partition.
    pub partition: i32,
    /// The record.
    pub record: Record,
    /// Commits it.
    pub commit: Commit,
}

/// What handles a record: `true` once it was committed, `false` to read it again after a pause.
pub type Handler = Arc<dyn Fn(Message) -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

/// What is told of a partition that cannot be read (a compressed batch, a refused offset): the topic, the partition, the error.
pub type OnError = Arc<dyn Fn(&str, i32, &KafkaError) + Send + Sync>;

struct Shared {
    cluster: Arc<Cluster>,
    group: String,
    topics: Vec<String>,
    running: Arc<AtomicBool>,
    wake: Arc<Notify>,
    permits: Arc<Semaphore>,
    due_header: Option<String>,
    handler: Handler,
    on_error: OnError,
    current: StdMutex<Option<Arc<Membership>>>,
}

/// A member of a consumer group.
pub struct GroupConsumer {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for GroupConsumer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GroupConsumer").field("group", &self.shared.group).field("topics", &self.shared.topics).finish_non_exhaustive()
    }
}

impl GroupConsumer {
    /// Joins `group` for `topics` and reads until `running` turns false (`wake` interrupts the waits). At most the permits of
    /// `permits` records are handled at once. With `due_header`, a record whose header holds a due time in epoch milliseconds
    /// waits for it (a delay topic: its partition pauses, the others go on).
    #[allow(clippy::too_many_arguments, reason = "the parts of one subscription, each set once")]
    pub fn start(
        cluster: Arc<Cluster>,
        group: &str,
        topics: Vec<String>,
        running: Arc<AtomicBool>,
        wake: Arc<Notify>,
        permits: Arc<Semaphore>,
        due_header: Option<String>,
        handler: Handler,
        on_error: OnError,
    ) -> (GroupConsumer, JoinHandle<()>) {
        let shared = Arc::new(Shared {
            cluster,
            group: group.to_owned(),
            topics,
            running,
            wake,
            permits,
            due_header,
            handler,
            on_error,
            current: StdMutex::new(None),
        });
        let task = tokio::spawn(run(Arc::clone(&shared)));
        (GroupConsumer { shared }, task)
    }

    /// Leaves the group at once (the others take its partitions without waiting for its session to expire).
    pub async fn leave(&self) {
        let current = lock(&self.shared.current).take();
        if let Some(m) = current {
            m.end();
            if let Ok(body) = protocol::leave_request(&m.group, &m.member) {
                let _ = m.coordinator.lock().await.call(Api::LeaveGroup, &body, Duration::from_secs(2)).await;
            }
        }
    }
}

fn running(shared: &Shared) -> bool {
    shared.running.load(Ordering::SeqCst)
}

async fn pause(shared: &Shared, how_long: Duration) {
    tokio::select! {
        () = tokio::time::sleep(how_long) => {}
        () = shared.wake.notified() => {}
    }
}

async fn run(shared: Arc<Shared>) {
    let mut member = String::new();
    let mut backoff = Duration::from_millis(500);
    while running(&shared) {
        let (membership, assigned) = match join(&shared, &mut member).await {
            Ok(joined) => joined,
            Err(e) => {
                if e.code() == Some(25) {
                    member.clear();
                }
                pause(&shared, backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(10));
                continue;
            }
        };
        backoff = Duration::from_millis(500);
        *lock(&shared.current) = Some(Arc::clone(&membership));
        let beat = tokio::spawn(heartbeat(Arc::clone(&membership)));
        let readers: Vec<JoinHandle<()>> = assigned
            .into_iter()
            .map(|(topic, partition)| tokio::spawn(read(Arc::clone(&shared), Arc::clone(&membership), topic, partition)))
            .collect();
        while membership.is_alive() && running(&shared) {
            tokio::select! {
                () = membership.changed.notified() => {}
                () = shared.wake.notified() => {}
                () = tokio::time::sleep(Duration::from_secs(1)) => {}
            }
        }
        membership.end();
        // the records being handled finish (their commit may fail: the next owner reads them again)
        let drain = async {
            for r in readers {
                let _ = r.await;
            }
        };
        let _ = tokio::time::timeout(DRAIN, drain).await;
        beat.abort();
        if !running(&shared) {
            return; // the caller leaves the group once the handlers finished
        }
    }
}

/// Joins and synchronises the group: the assigned `(topic, partition)` pairs.
async fn join(shared: &Shared, member: &mut String) -> Result<(Arc<Membership>, Vec<(String, i32)>), KafkaError> {
    let cluster = &shared.cluster;
    let coordinator = cluster.coordinator(&shared.group).await?;
    let mut connection = cluster.dedicated(&coordinator.host, coordinator.port).await?;
    let timeout = Duration::from_millis(u64::try_from(REBALANCE_MS).unwrap_or(30_000)) + Duration::from_secs(10);
    let subscription = protocol::subscription(&shared.topics)?;
    let mut joined = None;
    for _ in 0..5 {
        let body = protocol::join_request(&shared.group, member, SESSION_MS, REBALANCE_MS, &subscription)?;
        let answer = protocol::join(&connection.call(Api::JoinGroup, &body, timeout).await?)?;
        match answer.error {
            0 => {
                joined = Some(answer);
                break;
            }
            79 => member.clone_from(&answer.member), // the member id is required: join again with it
            25 => member.clear(),
            27 => {}
            code => return Err(KafkaError::Broker { code, api: "JoinGroup" }),
        }
    }
    let joined = joined.ok_or(KafkaError::Broker { code: 27, api: "JoinGroup" })?;
    member.clone_from(&joined.member);
    let assignments = if joined.leader == joined.member { assign(cluster, &joined.members).await? } else { Vec::new() };
    let body = protocol::sync_request(&shared.group, joined.generation, &joined.member, &assignments)?;
    let (code, data) = protocol::sync(&connection.call(Api::SyncGroup, &body, timeout).await?)?;
    if code != 0 {
        return Err(KafkaError::Broker { code, api: "SyncGroup" });
    }
    let assigned = protocol::assignment_partitions(&data)?
        .into_iter()
        .filter(|(topic, _)| shared.topics.contains(topic))
        .flat_map(|(topic, list)| list.into_iter().map(move |p| (topic.clone(), p)))
        .collect();
    let membership = Arc::new(Membership {
        group: shared.group.clone(),
        generation: joined.generation,
        member: joined.member,
        coordinator: Mutex::new(connection),
        alive: AtomicBool::new(true),
        changed: Notify::new(),
        timeout: cluster.options().request_timeout,
    });
    Ok((membership, assigned))
}

/// The leader's work: every member's partitions.
async fn assign(cluster: &Cluster, members: &[(String, Vec<u8>)]) -> Result<Vec<(String, Vec<u8>)>, KafkaError> {
    let mut subscribed = Vec::with_capacity(members.len());
    let mut topics: Vec<String> = Vec::new();
    for (id, data) in members {
        let list = protocol::subscription_topics(data)?;
        for t in &list {
            if !topics.contains(t) {
                topics.push(t.clone());
            }
        }
        subscribed.push((id.clone(), list));
    }
    let mut counts = Vec::with_capacity(topics.len());
    for t in topics {
        let n = cluster.partitions(&t).await?.map_or(0, |p| p.len());
        counts.push((t, n));
    }
    protocol::range_assign(&subscribed, &counts).into_iter().map(|(id, parts)| Ok((id, protocol::assignment(&parts)?))).collect()
}

async fn heartbeat(membership: Arc<Membership>) {
    while membership.is_alive() {
        tokio::time::sleep(HEARTBEAT).await;
        let Ok(body) = protocol::heartbeat_request(&membership.group, membership.generation, &membership.member) else { return };
        let answer = membership.coordinator.lock().await.call(Api::Heartbeat, &body, HEARTBEAT * 3).await;
        // a rebalance, a newer generation, an unknown member, a lost coordinator: join again
        if !matches!(answer.and_then(|a| protocol::error_only(&a)), Ok(0)) {
            membership.end();
            return;
        }
    }
}

/// The offset to read a partition from: the committed one, or the first one kept when the group never committed.
async fn start_offset(shared: &Shared, topic: &str, partition: i32) -> Result<i64, KafkaError> {
    let committed = shared.cluster.committed(&shared.group, topic, &[partition]).await?;
    match committed.iter().find(|(p, _)| *p == partition) {
        Some((_, offset)) if *offset >= 0 => Ok(*offset),
        _ => earliest(shared, topic, partition).await,
    }
}

async fn earliest(shared: &Shared, topic: &str, partition: i32) -> Result<i64, KafkaError> {
    let first = shared.cluster.offsets(topic, true).await?;
    Ok(first.iter().find(|(p, _)| *p == partition).map_or(0, |(_, o)| *o))
}

fn due_of(record: &Record, header: &str) -> Option<i64> {
    let (_, value) = record.headers.iter().find(|(k, _)| k == header)?;
    let text = std::str::from_utf8(value.as_deref()?).ok()?;
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn now_ms() -> i64 {
    i64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())).unwrap_or(0)
}

/// What one fetch gave: records to handle, or a pause before trying again.
enum Step {
    Records(wire::Batches),
    /// Read again from this offset (the first offset kept, after "out of range").
    Restart(i64),
    Pause(Duration),
}

/// Fetches once from `from`, keeping the connection when it still works.
async fn fetch_step(shared: &Shared, topic: &str, partition: i32, from: i64, connection: &mut Option<Connection>) -> Step {
    let mut conn = match connection.take() {
        Some(c) if !c.is_broken() => c,
        _ => {
            let Ok(c) = leader_connection(shared, topic, partition).await else { return Step::Pause(Duration::from_secs(1)) };
            c
        }
    };
    let timeout = shared.cluster.options().request_timeout;
    let answer = match protocol::fetch_request(topic, partition, from, FETCH_WAIT_MS, FETCH_BYTES) {
        Ok(body) => conn.call(Api::Fetch, &body, timeout).await,
        Err(e) => Err(e),
    };
    let Ok(body) = answer else {
        shared.cluster.forget(topic);
        return Step::Pause(Duration::from_millis(500));
    };
    *connection = Some(conn);
    let fetched = match protocol::fetch(&body) {
        Ok(f) => f,
        Err(e) => {
            (shared.on_error)(topic, partition, &e);
            *connection = None;
            return Step::Pause(Duration::from_secs(5));
        }
    };
    match fetched.error {
        0 => {}
        // the offset is no longer kept: start again from the first one kept
        1 => return earliest(shared, topic, partition).await.map_or(Step::Pause(Duration::from_secs(1)), Step::Restart),
        code => {
            shared.cluster.forget(topic);
            *connection = None;
            if !matches!(code, 3 | 5 | 6 | 74 | 75) {
                (shared.on_error)(topic, partition, &KafkaError::Broker { code, api: "Fetch" });
            }
            return Step::Pause(Duration::from_millis(500));
        }
    }
    match wire::decode_batches(fetched.records, from) {
        Ok(b) => Step::Records(b),
        Err(e) => {
            // never skipped: the partition waits (no record is lost), and the reason is told
            (shared.on_error)(topic, partition, &e);
            Step::Pause(Duration::from_secs(5))
        }
    }
}

/// Hands the records out in order: the offset to read next, and whether a record was not handled (read it again after a pause).
async fn hand_out(
    shared: &Shared,
    membership: &Arc<Membership>,
    topic: &str,
    partition: i32,
    from: i64,
    batches: wire::Batches,
) -> Option<(i64, bool)> {
    let alive = || membership.is_alive() && running(shared);
    let mut position = from;
    for record in batches.records {
        if !alive() {
            return None;
        }
        if let Some(header) = &shared.due_header
            && let Some(due) = due_of(&record, header)
        {
            while alive() && now_ms() < due {
                let wait = u64::try_from(due - now_ms()).unwrap_or(0).min(500);
                tokio::time::sleep(Duration::from_millis(wait)).await;
            }
            if !alive() {
                return None;
            }
        }
        let permit = Arc::clone(&shared.permits).acquire_owned().await.ok()?;
        let next = record.offset + 1;
        let commit = Commit { membership: Arc::clone(membership), topic: topic.to_owned(), partition, next };
        let handled = (shared.handler)(Message { topic: topic.to_owned(), partition, record, commit }).await;
        drop(permit);
        if !handled {
            // the partition does not move past a record that was not handled
            return Some((position, true));
        }
        position = next;
    }
    Some((batches.next.map_or(position, |n| n.max(position)), false))
}

/// Reads one partition until the generation ends.
async fn read(shared: Arc<Shared>, membership: Arc<Membership>, topic: String, partition: i32) {
    let mut offset = None;
    let mut connection: Option<Connection> = None;
    while membership.is_alive() && running(&shared) {
        let from = if let Some(o) = offset {
            o
        } else if let Ok(o) = start_offset(&shared, &topic, partition).await {
            *offset.insert(o)
        } else {
            pause(&shared, Duration::from_secs(1)).await;
            continue;
        };
        match fetch_step(&shared, &topic, partition, from, &mut connection).await {
            Step::Pause(how_long) => pause(&shared, how_long).await,
            Step::Restart(first) => offset = Some(first),
            Step::Records(batches) => {
                let Some((next, retry)) = hand_out(&shared, &membership, &topic, partition, from, batches).await else { return };
                offset = Some(next);
                if retry {
                    pause(&shared, Duration::from_secs(1)).await;
                }
            }
        }
    }
}

async fn leader_connection(shared: &Shared, topic: &str, partition: i32) -> Result<Connection, KafkaError> {
    let partitions = shared.cluster.partitions(topic).await?.ok_or(KafkaError::Broker { code: 3, api: "Metadata" })?;
    let leader = partitions.iter().find(|p| p.index == partition).map_or(-1, |p| p.leader);
    let (host, port) = shared.cluster.address(leader).ok_or(KafkaError::Broker { code: 5, api: "Metadata" })?;
    shared.cluster.dedicated(&host, port).await
}
