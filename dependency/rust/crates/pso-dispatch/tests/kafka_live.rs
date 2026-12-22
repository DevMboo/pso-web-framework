//! Dispatch over a real Kafka: `PSO_TEST_KAFKA_BROKERS=127.0.0.1:9092` (skipped, and said so, when it is not set). The idempotency
//! store is in memory here: the shared store is covered by the Redis tests.
#![allow(clippy::unwrap_used, clippy::panic, clippy::print_stderr)]

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::retry::RetryPolicy;
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::kafka::KafkaTransport;
use pso_dispatch::trust::{DispatchTrust, TrustMode};
use pso_dispatch::{Dispatch, DispatchSettings, HandlerError, HandlerOptions, PublishOptions};
use pso_json::Value;
use pso_kafka::{Brokers, Cluster, GroupConsumer, Handler, Message, OnError, Options, Producer, Record};
use tokio::sync::{Notify, Semaphore};

fn brokers() -> Option<String> {
    let brokers = std::env::var("PSO_TEST_KAFKA_BROKERS").ok();
    if brokers.is_none() {
        eprintln!("PSO_TEST_KAFKA_BROKERS is not set: the live Kafka Dispatch tests are skipped");
    }
    brokers
}

fn channel(name: &str) -> String {
    format!("{name}-{}", pso_core::ids::random_hex(4).unwrap())
}

fn registry(channel: &str) -> EventRegistry {
    let doc = pso_json::parse(&format!(
        r#"{{"events": [{{"name": "orders.placed", "version": 1, "channel": "{channel}", "key": "orderId",
            "schema": {{"type": "object", "required": ["orderId"], "properties": {{"orderId": {{"type": "string"}}}}}}}}]}}"#
    ))
    .unwrap();
    let mut r = EventRegistry::new();
    r.add_document(&doc, "orders.events.json").unwrap();
    r
}

fn quiet() -> Arc<Logger> {
    Arc::new(Logger::with_sink("test", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())))
}

fn runtime(brokers: &str, source: &str, channel: &str, settings: DispatchSettings) -> Dispatch {
    let transport = KafkaTransport::new(brokers, false, None, source, quiet()).unwrap();
    Dispatch::new(source, settings, Transport::Kafka(transport), registry(channel), Idempotency::memory(), quiet())
}

fn inline(trust: DispatchTrust) -> DispatchSettings {
    DispatchSettings { retry: RetryPolicy::new("inline", true, 3, 10, 30_000, 2.0, &[]).unwrap(), trust, ..DispatchSettings::default() }
}

async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..3000 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("not reached: {what}");
}

fn cluster(brokers: &str) -> Arc<Cluster> {
    Arc::new(Cluster::new(Brokers::parse(brokers).unwrap(), Options { client_id: "probe".to_owned(), ..Options::default() }))
}

/// Reads the first record of a topic, as another runtime's consumer would see it (a group of its own).
async fn take(cluster: &Arc<Cluster>, topic: &str) -> Record {
    let got: Arc<Mutex<Option<Record>>> = Arc::new(Mutex::new(None));
    let sink = Arc::clone(&got);
    let handler: Handler = Arc::new(move |m: Message| {
        let sink = Arc::clone(&sink);
        Box::pin(async move {
            let ok = m.commit.commit().await.is_ok();
            sink.lock().unwrap().get_or_insert(m.record);
            ok
        })
    });
    let on_error: OnError = Arc::new(|_, _, _| {});
    let running = Arc::new(AtomicBool::new(true));
    let wake = Arc::new(Notify::new());
    let group = format!("probe-{}", pso_core::ids::random_hex(4).unwrap());
    let (consumer, task) = GroupConsumer::start(
        Arc::clone(cluster),
        &group,
        vec![topic.to_owned()],
        Arc::clone(&running),
        Arc::clone(&wake),
        Arc::new(Semaphore::new(1)),
        None,
        handler,
        on_error,
    );
    until("a record read", || got.lock().unwrap().is_some()).await;
    running.store(false, Ordering::SeqCst);
    wake.notify_waiters();
    let _ = tokio::time::timeout(Duration::from_secs(15), task).await;
    consumer.leave().await;
    got.lock().unwrap().take().unwrap()
}

fn header(record: &Record, name: &str) -> Option<String> {
    record.headers.iter().find(|(k, _)| k == name).and_then(|(_, v)| v.as_deref()).map(|b| String::from_utf8_lossy(b).into_owned())
}

/// What a handler saw: the order id, the attempt and the verified publisher.
type Seen = Arc<Mutex<Vec<(String, u32, Option<String>)>>>;

fn collector()
-> (Seen, impl Fn(Value, pso_dispatch::ConsumeContext) -> std::future::Ready<Result<(), HandlerError>> + Send + Sync + 'static) {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    (seen, move |p: Value, c: pso_dispatch::ConsumeContext| {
        sink.lock().unwrap().push((
            p.get("orderId").and_then(Value::as_str).unwrap_or_default().to_owned(),
            c.attempt,
            c.verified_source.clone(),
        ));
        std::future::ready(Ok(()))
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn signed_events_travel_once_through_the_topic() {
    let Some(brokers) = brokers() else { return };
    let ch = channel("orders");
    let key = "k".repeat(40);
    let consumer = runtime(&brokers, "billing", &ch, inline(DispatchTrust::new(TrustMode::Required, None, &[("orders", &key)])));
    let (seen, handler) = collector();
    consumer.handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    consumer.start(true).await.unwrap();
    let producer = runtime(&brokers, "orders", &ch, inline(DispatchTrust::new(TrustMode::Off, Some(&key), &[])));
    producer.start(false).await.unwrap();
    let result = producer.publish("orders.placed", pso_json::object! { "orderId" => "o-1" }, PublishOptions::default()).await.unwrap();
    assert_eq!(result.provider, "kafka");
    assert_eq!(result.acknowledgement, "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)");
    assert_eq!(result.position.as_deref(), Some("0:0"));
    until("handled", || seen.lock().unwrap().len() == 1).await;
    assert_eq!(seen.lock().unwrap()[0], ("o-1".to_owned(), 1, Some("orders".to_owned())));
    assert_eq!(producer.health().await.detail, "metadata answered");

    // the record as every runtime writes it: key = the event key, the envelope as the value, the signature in a header
    let probe = cluster(&brokers);
    let copy = take(&probe, &ch).await;
    assert_eq!(copy.key.as_deref(), Some(&b"o-1"[..]));
    let envelope = pso_json::parse(std::str::from_utf8(copy.value.as_deref().unwrap()).unwrap()).unwrap();
    assert_eq!(envelope.get("type").and_then(Value::as_str), Some("orders.placed"));
    assert!(header(&copy, "x-pso-signature").unwrap().starts_with("v1="));

    // the same record again (a redelivery): handled once
    let raw = Producer::new(Arc::clone(&probe));
    let headers: Vec<(&str, &[u8])> = copy.headers.iter().map(|(k, v)| (k.as_str(), v.as_deref().unwrap_or_default())).collect();
    raw.send(&ch, copy.key.as_deref(), copy.value.as_deref().unwrap(), &headers).await.unwrap();
    until("duplicate", || consumer.metrics().duplicates == 1).await;
    assert_eq!(seen.lock().unwrap().len(), 1);

    // an unsigned record is refused and dead-lettered with the headers of every runtime
    let unsigned = String::from_utf8(copy.value.clone().unwrap()).unwrap().replace("o-1", "o-9");
    raw.send(&ch, Some(b"o-9"), unsigned.as_bytes(), &[]).await.unwrap();
    until("refused and dead-lettered", || consumer.metrics().untrusted == 1 && consumer.metrics().dead_lettered == 1).await;
    let dead = take(&probe, &format!("{ch}.dlq")).await;
    assert_eq!(header(&dead, "x-pso-reason").as_deref(), Some("PSO_DISPATCH_UNTRUSTED:unsigned"));
    assert_eq!(header(&dead, "x-pso-group").as_deref(), Some("billing"));
    assert_eq!(header(&dead, "x-pso-original-channel").as_deref(), Some(ch.as_str()));
    probe.close().await;
    consumer.stop().await;
    producer.stop().await;
    assert!(!producer.health().await.up);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failing_handler_ends_in_the_dead_letter_topic() {
    let Some(brokers) = brokers() else { return };
    let ch = channel("orders");
    let d = runtime(&brokers, "orders", &ch, inline(DispatchTrust::default()));
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Err(HandlerError::new("StockUnavailable")) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-3" }, PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    let probe = cluster(&brokers);
    let dead = take(&probe, &format!("{ch}.dlq")).await;
    assert_eq!(header(&dead, "x-pso-reason").as_deref(), Some("handler-failed:StockUnavailable"));
    assert_eq!(header(&dead, "x-pso-attempts").as_deref(), Some("3"));
    assert_eq!(dead.key, None, "dead letters carry no key, as in every runtime");
    probe.close().await;
    d.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn delayed_retries_go_through_the_groups_tier_topics() {
    let Some(brokers) = brokers() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings {
        retry: RetryPolicy::new("delayed", true, 3, 100, 30_000, 2.0, &["200ms".to_owned()]).unwrap(),
        ..DispatchSettings::default()
    };
    let d = runtime(&brokers, "orders", &ch, settings);
    let attempts = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&attempts);
    d.handle("orders.placed", HandlerOptions::default(), move |_, c| {
        sink.lock().unwrap().push(c.attempt);
        std::future::ready(if c.attempt < 3 { Err(HandlerError::new("Unavailable")) } else { Ok(()) })
    })
    .unwrap();
    d.start(true).await.unwrap();
    let started = std::time::Instant::now();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-4" }, PublishOptions::default()).await.unwrap();
    until("third attempt succeeded", || d.metrics().consumed == 1).await;
    assert_eq!(*attempts.lock().unwrap(), vec![1, 2, 3]);
    assert!(started.elapsed() >= Duration::from_millis(400), "two waits of 200 ms in the tier topic");
    // the tier topic has the name every runtime uses, and its group committed both copies
    let probe = cluster(&brokers);
    let tier = format!("{ch}.orders.retry-200ms");
    let end = probe.offsets(&tier, false).await.unwrap();
    assert_eq!(end, vec![(0, 2)]);
    until_committed(&probe, "orders.retry", &tier, 2).await;
    probe.close().await;
    d.stop().await;
}

async fn until_committed(probe: &Cluster, group: &str, topic: &str, offset: i64) {
    for _ in 0..100 {
        if probe.committed(group, topic, &[0]).await.unwrap() == vec![(0, offset)] {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{group} did not commit {topic} up to {offset}");
}

#[tokio::test(flavor = "multi_thread")]
async fn backlog_and_dead_letter_depth_come_from_the_offsets() {
    let Some(brokers) = brokers() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings { backlog_interval: Duration::from_millis(200), ..inline(DispatchTrust::default()) };
    let d = runtime(&brokers, "orders", &ch, settings);
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-6" }, PublishOptions::default()).await.unwrap();
    until("consumed", || d.metrics().consumed == 1).await;
    until("sampled after the commit", || d.backlog().is_some_and(|b| b.consumers.first().is_some_and(|c| c.2 == Some(0)))).await;
    let text = d.prometheus();
    assert!(
        text.contains(&format!(
            "# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{{channel=\"{ch}\",group=\"orders\"}} 0\n"
        )),
        "{text}"
    );
    assert!(text.contains(&format!("pso_dispatch_dead_letter_depth{{channel=\"{ch}.dlq\"}} 0\n")), "{text}");
    d.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn records_published_while_a_consumer_is_down_wait_for_its_group() {
    let Some(brokers) = brokers() else { return };
    let ch = channel("orders");
    let first = runtime(&brokers, "billing", &ch, inline(DispatchTrust::default()));
    first
        .handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, |_, _| async { Ok(()) })
        .unwrap();
    first.start(true).await.unwrap();
    let producer = runtime(&brokers, "orders", &ch, inline(DispatchTrust::default()));
    producer.start(false).await.unwrap();
    producer.publish("orders.placed", pso_json::object! { "orderId" => "o-first" }, PublishOptions::default()).await.unwrap();
    until("the first handled", || first.metrics().consumed == 1).await;
    first.stop().await;
    for n in 0..5 {
        producer.publish("orders.placed", pso_json::object! { "orderId" => format!("o-{n}") }, PublishOptions::default()).await.unwrap();
    }
    let again = runtime(&brokers, "billing", &ch, inline(DispatchTrust::default()));
    let (seen, handler) = collector();
    again.handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    again.start(true).await.unwrap();
    until("all five", || seen.lock().unwrap().len() == 5).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let ids: Vec<String> = seen.lock().unwrap().iter().map(|s| s.0.clone()).collect();
    assert_eq!(ids, ["o-0", "o-1", "o-2", "o-3", "o-4"], "the committed record is not read again; the rest in order");
    again.stop().await;
    producer.stop().await;
}
