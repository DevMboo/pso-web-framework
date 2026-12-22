//! Against a running Kafka (or Redpanda), when `PSO_TEST_KAFKA_BROKERS` names it (`127.0.0.1:9092`); skipped otherwise.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_kafka::{Brokers, Cluster, GroupConsumer, Handler, KafkaError, Message, OnError, Options, Producer};
use tokio::sync::{Notify, Semaphore};
use tokio::task::JoinHandle;

fn cluster() -> Option<Arc<Cluster>> {
    let brokers = Brokers::parse(&std::env::var("PSO_TEST_KAFKA_BROKERS").ok()?).ok()?;
    Some(Arc::new(Cluster::new(brokers, Options { client_id: "pso-kafka-test".to_owned(), ..Options::default() })))
}

fn unique(label: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("pso-test.{label}.{nanos}")
}

/// What a consumer saw: (partition, key, value, header names).
type Seen = Arc<Mutex<Vec<Seen1>>>;

/// One record seen: (partition, key, value, header names).
type Seen1 = (i32, Option<Vec<u8>>, Vec<u8>, Vec<String>);

struct Live {
    consumer: GroupConsumer,
    task: JoinHandle<()>,
    running: Arc<AtomicBool>,
    wake: Arc<Notify>,
    seen: Seen,
}

impl Live {
    async fn stop(self) {
        self.running.store(false, Ordering::SeqCst);
        self.wake.notify_waiters();
        let _ = tokio::time::timeout(Duration::from_secs(15), self.task).await;
        self.consumer.leave().await;
    }

    fn count(&self) -> usize {
        self.seen.lock().map_or(0, |s| s.len())
    }

    /// What was seen so far.
    fn snapshot(&self) -> Vec<Seen1> {
        self.seen.lock().map_or_else(|_| Vec::new(), |s| s.clone())
    }
}

/// A consumer that commits every record, except those whose value is `fail-once` the first time it sees them.
fn consume(cluster: &Arc<Cluster>, group: &str, topics: Vec<String>, due: Option<&str>) -> Live {
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let failed_once = Arc::new(AtomicBool::new(false));
    let sink = Arc::clone(&seen);
    let handler: Handler = Arc::new(move |m: Message| {
        let sink = Arc::clone(&sink);
        let failed_once = Arc::clone(&failed_once);
        Box::pin(async move {
            let value = m.record.value.clone().unwrap_or_default();
            if value == b"fail-once" && !failed_once.swap(true, Ordering::SeqCst) {
                return false;
            }
            if m.commit.commit().await.is_err() {
                return false;
            }
            let names = m.record.headers.iter().map(|(k, _)| k.clone()).collect();
            if let Ok(mut s) = sink.lock() {
                s.push((m.partition, m.record.key.clone(), value, names));
            }
            true
        })
    });
    let on_error: OnError = Arc::new(|_, _, _| {});
    let running = Arc::new(AtomicBool::new(true));
    let wake = Arc::new(Notify::new());
    let (consumer, task) = GroupConsumer::start(
        Arc::clone(cluster),
        group,
        topics,
        Arc::clone(&running),
        Arc::clone(&wake),
        Arc::new(Semaphore::new(4)),
        due.map(str::to_owned),
        handler,
        on_error,
    );
    Live { consumer, task, running, wake, seen }
}

async fn until(what: &str, check: impl Fn() -> bool) -> Result<(), KafkaError> {
    for _ in 0..600 {
        if check() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err(KafkaError::Protocol(format!("not reached: {what}")))
}

#[tokio::test]
async fn records_are_produced_once_and_consumed_after_their_commit() -> Result<(), KafkaError> {
    let Some(cluster) = cluster() else { return Ok(()) };
    let topic = unique("orders");
    let missing = cluster.ensure_topic(&topic, false, 1, 1).await;
    assert_eq!(missing.err().and_then(|e| e.code()), Some(3), "a missing topic is not created unless asked");
    let partitions = cluster.ensure_topic(&topic, true, 3, 1).await?;
    assert_eq!(partitions.len(), 3);
    assert_eq!(cluster.ensure_topic(&topic, true, 3, 1).await?.len(), 3, "creating it again is not a failure");

    let producer = Producer::new(Arc::clone(&cluster));
    let first = producer.send(&topic, Some(b"o-1"), b"{\"n\":1}", &[("x-pso-signature", b"v1=abc")]).await?;
    let again = producer.send(&topic, Some(b"o-1"), b"{\"n\":2}", &[]).await?;
    assert_eq!(first.partition, again.partition, "one key, one partition");
    assert_eq!(again.offset, first.offset + 1);
    assert_eq!(usize::try_from(first.partition).ok(), Some(pso_kafka::wire::partition_of(b"o-1", 3)));
    producer.send(&topic, None, b"fail-once", &[]).await?;

    let group = unique("billing");
    let c = consume(&cluster, &group, vec![topic.clone()], None);
    until("three records", || c.count() == 3).await?;
    let seen = c.snapshot();
    let signed = seen.iter().find(|(_, _, v, _)| v == b"{\"n\":1}").map(|(_, k, _, h)| (k.clone(), h.clone()));
    assert_eq!(signed, Some((Some(b"o-1".to_vec()), vec!["x-pso-signature".to_owned()])));
    let order: Vec<Vec<u8>> = seen.iter().filter(|(_, k, _, _)| k.as_deref() == Some(&b"o-1"[..])).map(|(_, _, v, _)| v.clone()).collect();
    assert_eq!(order, vec![b"{\"n\":1}".to_vec(), b"{\"n\":2}".to_vec()], "in order within a key");
    c.stop().await;

    // committed: a new member of the group reads only what came after
    producer.send(&topic, Some(b"o-9"), b"later", &[]).await?;
    let c = consume(&cluster, &group, vec![topic.clone()], None);
    until("the later record", || c.count() == 1).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(c.count(), 1, "nothing committed is read again");
    c.stop().await;

    let end: i64 = cluster.offsets(&topic, false).await?.iter().map(|(_, o)| o).sum();
    let committed = cluster.committed(&group, &topic, &[0, 1, 2]).await?;
    let lag: i64 = cluster
        .offsets(&topic, false)
        .await?
        .iter()
        .map(|(p, high)| high - committed.iter().find(|(q, _)| q == p).map_or(0, |(_, o)| (*o).max(0)))
        .sum();
    assert_eq!((end, lag), (4, 0));
    Ok(())
}

#[tokio::test]
async fn two_members_share_the_partitions_and_every_record_is_handled() -> Result<(), KafkaError> {
    let Some(cluster) = cluster() else { return Ok(()) };
    let topic = unique("shared");
    cluster.ensure_topic(&topic, true, 4, 1).await?;
    let group = unique("workers");
    let a = consume(&cluster, &group, vec![topic.clone()], None);
    let b = consume(&cluster, &group, vec![topic.clone()], None);
    let producer = Producer::new(Arc::clone(&cluster));
    for n in 0..40 {
        producer.send(&topic, Some(format!("k-{n}").as_bytes()), format!("{n}").as_bytes(), &[]).await?;
    }
    until("forty records", || a.count() + b.count() >= 40).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let mut values: Vec<Vec<u8>> = [&a, &b].iter().flat_map(|c| c.snapshot().into_iter().map(|(_, _, v, _)| v)).collect();
    values.sort();
    values.dedup();
    assert_eq!(values.len(), 40);
    a.stop().await;
    // b takes a's partitions after a left
    for n in 40..48 {
        producer.send(&topic, Some(format!("k-{n}").as_bytes()), format!("{n}").as_bytes(), &[]).await?;
    }
    until("the rest, by the remaining member", || {
        b.seen.lock().map_or(0, |s| s.iter().filter(|(_, _, v, _)| v.len() == 2 && v[0] == b'4' && v[1] >= b'0').count()) >= 8
    })
    .await?;
    b.stop().await;
    Ok(())
}

#[tokio::test]
async fn a_record_waits_for_its_due_time_without_holding_the_other_partitions() -> Result<(), KafkaError> {
    let Some(cluster) = cluster() else { return Ok(()) };
    let slow = unique("retry.5000");
    let fast = unique("retry.100");
    cluster.ensure_topic(&slow, true, 1, 1).await?;
    cluster.ensure_topic(&fast, true, 1, 1).await?;
    let producer = Producer::new(Arc::clone(&cluster));
    let now = i64::try_from(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis())).unwrap_or(0);
    producer.send(&slow, None, b"slow", &[("x-pso-retry-due", (now + 5000).to_string().as_bytes())]).await?;
    producer.send(&fast, None, b"fast", &[("x-pso-retry-due", (now + 300).to_string().as_bytes())]).await?;
    let started = std::time::Instant::now();
    let c = consume(&cluster, &unique("retry"), vec![slow, fast], Some("x-pso-retry-due"));
    until("the fast one", || c.count() == 1).await?;
    assert!(started.elapsed() < Duration::from_secs(4), "the slow record does not hold the fast one");
    assert_eq!(c.snapshot()[0].2, b"fast");
    until("the slow one", || c.count() == 2).await?;
    assert!(started.elapsed() >= Duration::from_millis(4500));
    c.stop().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_sends_are_all_written_once() -> Result<(), KafkaError> {
    let Some(cluster) = cluster() else { return Ok(()) };
    let topic = unique("many");
    cluster.ensure_topic(&topic, true, 3, 1).await?;
    let producer = Arc::new(Producer::new(Arc::clone(&cluster)));
    let mut tasks = Vec::new();
    for worker in 0..6 {
        let producer = Arc::clone(&producer);
        let topic = topic.clone();
        tasks.push(tokio::spawn(async move {
            for n in 0..25 {
                producer.send(&topic, Some(format!("{worker}-{n}").as_bytes()), b"x", &[]).await?;
            }
            Ok::<(), KafkaError>(())
        }));
    }
    for t in tasks {
        t.await.map_err(|e| KafkaError::Protocol(e.to_string()))??;
    }
    let first: i64 = cluster.offsets(&topic, true).await?.iter().map(|(_, o)| o).sum();
    let next: i64 = cluster.offsets(&topic, false).await?.iter().map(|(_, o)| o).sum();
    assert_eq!(next - first, 150);
    Ok(())
}

#[tokio::test]
async fn an_unreachable_cluster_fails_clearly() {
    let Ok(brokers) = Brokers::parse("127.0.0.1:1") else { return };
    let cluster = Cluster::new(brokers, Options { connect_timeout: Duration::from_secs(2), ..Options::default() });
    // refused at once, or (on some systems) no answer before the connection deadline
    assert!(matches!(cluster.ping().await, Err(KafkaError::Unavailable(_) | KafkaError::Timeout)));
}
