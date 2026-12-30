//! Dispatch over a real Redis: `PSO_TEST_REDIS_URL=redis://:password@127.0.0.1:port` (skipped, and said so, when it is not set).
#![allow(clippy::unwrap_used, clippy::panic, clippy::print_stderr)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::retry::RetryPolicy;
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::redis::RedisTransport;
use pso_dispatch::trust::{DispatchTrust, TrustMode};
use pso_dispatch::{Dispatch, DispatchSettings, HandlerError, HandlerOptions, PublishOptions};
use pso_json::Value;
use pso_redis::{Client, Options, RedisUrl, Reply};

fn url() -> Option<String> {
    let url = std::env::var("PSO_TEST_REDIS_URL").ok();
    if url.is_none() {
        eprintln!("PSO_TEST_REDIS_URL is not set: the live Dispatch tests are skipped");
    }
    url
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

fn runtime(url: &str, source: &str, channel: &str, settings: DispatchSettings, min_idle: Option<Duration>) -> Dispatch {
    let mut transport = RedisTransport::new(url, None, source).unwrap();
    if let Some(idle) = min_idle {
        transport = transport.with_min_idle(idle);
    }
    Dispatch::new(source, settings, Transport::Redis(transport), registry(channel), Idempotency::redis(url, None).unwrap(), quiet())
}

fn inline(trust: DispatchTrust) -> DispatchSettings {
    DispatchSettings { retry: RetryPolicy::new("inline", true, 3, 10, 30_000, 2.0, &[]).unwrap(), trust, ..DispatchSettings::default() }
}

fn raw(url: &str) -> Client {
    Client::new(RedisUrl::parse(url).unwrap(), Options::default())
}

async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..800 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("not reached: {what}");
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

/// The fields of the stream entries, as every runtime writes them.
async fn entries(client: &Client, stream: &str) -> Vec<Vec<(String, String)>> {
    let reply = client.command(&[b"XRANGE", stream.as_bytes(), b"-", b"+"]).await.unwrap();
    reply
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            let fields = e.as_array().unwrap()[1].as_array().unwrap();
            fields
                .chunks(2)
                .map(|p| (p[0].as_text().unwrap().to_owned(), String::from_utf8_lossy(p[1].as_bytes().unwrap()).into_owned()))
                .collect()
        })
        .collect()
}

#[tokio::test]
async fn signed_events_travel_once_through_redis_streams() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let key = "k".repeat(40);
    let consumer = runtime(&url, "billing", &ch, inline(DispatchTrust::new(TrustMode::Required, None, &[("orders", &key)])), None);
    let (seen, handler) = collector();
    consumer.handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    consumer.start(true).await.unwrap();
    let producer = runtime(&url, "orders", &ch, inline(DispatchTrust::new(TrustMode::Off, Some(&key), &[])), None);
    producer.start(false).await.unwrap();
    let result = producer.publish("orders.placed", pso_json::object! { "orderId" => "o-1" }, PublishOptions::default()).await.unwrap();
    assert_eq!(result.provider, "redis");
    assert!(result.position.as_deref().is_some_and(|p| p.contains('-')), "the stream entry id");
    until("handled", || seen.lock().unwrap().len() == 1).await;
    assert_eq!(seen.lock().unwrap()[0], ("o-1".to_owned(), 1, Some("orders".to_owned())));

    let client = raw(&url);
    let written = entries(&client, &ch).await;
    let names: Vec<&str> = written[0].iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(names, ["envelope", "key", "h:x-pso-signature"], "the entry layout of every runtime");
    assert_eq!(written[0][1].1, "o-1", "the declared key path");

    // the same entry again (a redelivery): the shared store says it was handled
    let envelope = written[0][0].1.clone();
    let signature = written[0][2].1.clone();
    client
        .command(&[b"XADD", ch.as_bytes(), b"*", b"envelope", envelope.as_bytes(), b"h:x-pso-signature", signature.as_bytes()])
        .await
        .unwrap();
    until("duplicate", || consumer.metrics().duplicates == 1).await;
    assert_eq!(seen.lock().unwrap().len(), 1);
    let id = pso_json::parse(&envelope).unwrap().get("id").and_then(Value::as_str).unwrap().to_owned();
    let record = client.command(&[b"GET", format!("pso:idem:billing:{id}").as_bytes()]).await.unwrap();
    assert_eq!(record.as_text(), Some("1"), "the completion record every runtime reads");
    let pending = client.command(&[b"XPENDING", ch.as_bytes(), b"billing"]).await.unwrap();
    assert_eq!(pending.as_array().unwrap()[0], Reply::Integer(0), "everything acknowledged");

    // an unsigned message is refused and dead-lettered
    client.command(&[b"XADD", ch.as_bytes(), b"*", b"envelope", envelope.replace("o-1", "o-2").as_bytes()]).await.unwrap();
    until("refused and dead-lettered", || consumer.metrics().untrusted == 1 && consumer.metrics().dead_lettered == 1).await;
    let dead = entries(&client, &format!("{ch}.dlq")).await;
    assert!(dead[0].iter().any(|(k, v)| k == "h:x-pso-reason" && v == "PSO_DISPATCH_UNTRUSTED:unsigned"), "{dead:?}");
    consumer.stop().await;
    producer.stop().await;
}

/// A Redis that comes back without its data has no groups any more (NOGROUP at every read): deleting the streams does the same to one consumer.
#[tokio::test]
async fn a_consumer_goes_on_after_redis_lost_its_group() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings {
        retry: RetryPolicy::new("delayed", true, 3, 10, 30_000, 2.0, &["200ms".to_owned()]).unwrap(),
        ..DispatchSettings::default()
    };
    let d = runtime(&url, "orders", &ch, settings, None);
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    let handler = move |p: Value, c: pso_dispatch::ConsumeContext| {
        let id = p.get("orderId").and_then(Value::as_str).unwrap_or_default().to_owned();
        sink.lock().unwrap().push((id, c.attempt));
        // every event fails once and comes back through the retry stream
        std::future::ready(if c.attempt == 1 { Err(HandlerError::new("FirstAttempt")) } else { Ok(()) })
    };
    d.handle("orders.placed", HandlerOptions { group: Some("g".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    d.start(true).await.unwrap();
    let client = raw(&url);
    let retry_stream = pso_dispatch::retry::redis_retry_stream(&ch, "g");
    for n in 1..=3 {
        if n > 1 {
            client.command(&[b"DEL", ch.as_bytes(), retry_stream.as_bytes()]).await.unwrap();
        }
        let id = format!("o-{n}");
        d.publish("orders.placed", pso_json::object! { "orderId" => id.as_str() }, PublishOptions::default()).await.unwrap();
        until("handled at the second attempt", || seen.lock().unwrap().contains(&(id.clone(), 2))).await;
    }
    assert_eq!(seen.lock().unwrap().len(), 6);
    d.stop().await;
}

#[tokio::test]
async fn a_failing_handler_ends_in_the_dead_letter_stream() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let d = runtime(&url, "orders", &ch, inline(DispatchTrust::default()), None);
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Err(HandlerError::new("StockUnavailable")) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-3" }, PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    let dead = entries(&raw(&url), &format!("{ch}.dlq")).await;
    let header = |name: &str| dead[0].iter().find(|(k, _)| k == &format!("h:{name}")).map(|(_, v)| v.clone());
    assert_eq!(header("x-pso-reason").as_deref(), Some("handler-failed:StockUnavailable"));
    assert_eq!(header("x-pso-attempts").as_deref(), Some("3"));
    assert_eq!(header("x-pso-original-channel").as_deref(), Some(ch.as_str()));
    d.stop().await;
}

#[tokio::test]
async fn delayed_retries_go_through_the_groups_delay_set_and_retry_stream() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings {
        retry: RetryPolicy::new("delayed", true, 3, 100, 30_000, 2.0, &["200ms".to_owned()]).unwrap(),
        ..DispatchSettings::default()
    };
    let d = runtime(&url, "orders", &ch, settings, None);
    let attempts = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&attempts);
    d.handle("orders.placed", HandlerOptions::default(), move |_, c| {
        sink.lock().unwrap().push(c.attempt);
        std::future::ready(if c.attempt < 3 { Err(HandlerError::new("Unavailable")) } else { Ok(()) })
    })
    .unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-4" }, PublishOptions::default()).await.unwrap();
    until("third attempt succeeded", || d.metrics().consumed == 1).await;
    assert_eq!(*attempts.lock().unwrap(), vec![1, 2, 3]);
    let client = raw(&url);
    let retried = entries(&client, &format!("{ch}:retry:orders")).await;
    assert_eq!(retried.len(), 2, "two redeliveries through the group's retry stream");
    assert!(retried[1].iter().any(|(k, v)| k == "h:x-pso-attempt" && v == "3"));
    assert!(retried[1].iter().any(|(k, v)| k == "h:x-pso-group" && v == "orders"));
    let waiting = client.command(&[b"ZCARD", format!("{ch}:retry:orders:delayed").as_bytes()]).await.unwrap();
    assert_eq!(waiting, Reply::Integer(0), "nothing left in the delay set");
    d.stop().await;
}

#[tokio::test]
async fn entries_left_pending_by_a_crashed_consumer_are_taken_over() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let producer = runtime(&url, "orders", &ch, inline(DispatchTrust::default()), None);
    producer.start(false).await.unwrap();
    let client = raw(&url);
    client.command(&[b"XGROUP", b"CREATE", ch.as_bytes(), b"orders", b"0", b"MKSTREAM"]).await.unwrap();
    producer.publish("orders.placed", pso_json::object! { "orderId" => "o-5" }, PublishOptions::default()).await.unwrap();
    // a consumer reads the entry and dies before acknowledging it
    client.command(&[b"XREADGROUP", b"GROUP", b"orders", b"ghost", b"COUNT", b"1", b"STREAMS", ch.as_bytes(), b">"]).await.unwrap();
    let d = runtime(&url, "orders", &ch, inline(DispatchTrust::default()), Some(Duration::from_millis(300)));
    let (seen, handler) = collector();
    d.handle("orders.placed", HandlerOptions::default(), handler).unwrap();
    d.start(true).await.unwrap();
    until("taken over", || seen.lock().unwrap().len() == 1).await;
    d.stop().await;
    producer.stop().await;
}

#[tokio::test]
async fn consumer_lag_and_dead_letter_depth_come_from_the_broker() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings { backlog_interval: Duration::from_millis(200), ..inline(DispatchTrust::default()) };
    let d = runtime(&url, "orders", &ch, settings, None);
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-6" }, PublishOptions::default()).await.unwrap();
    until("consumed", || d.metrics().consumed == 1).await;
    until("sampled after the event", || d.backlog().is_some_and(|b| b.consumers.first().is_some_and(|c| c.2 == Some(0)))).await;
    let text = d.prometheus();
    assert!(text.contains("pso_dispatch_published_total{service=\"orders\"} 1\n"), "{text}");
    assert!(text.contains("pso_dispatch_consumed_total{service=\"orders\"} 1\n"), "{text}");
    assert!(
        text.contains(&format!(
            "# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{{channel=\"{ch}\",group=\"orders\"}} 0\n"
        )),
        "{text}"
    );
    assert!(text.contains(&format!("pso_dispatch_dead_letter_depth{{channel=\"{ch}.dlq\"}} 0\n")), "{text}");
    d.stop().await;
}
