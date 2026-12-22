//! Dispatch over a real `RabbitMQ`: `PSO_TEST_RABBITMQ_URL=amqp://user:password@127.0.0.1:port` (skipped, and said so, when it is not
//! set). The idempotency store is in memory here: the shared store is covered by the Redis tests.
#![allow(clippy::unwrap_used, clippy::panic, clippy::print_stderr)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_amqp::{AmqpUrl, Confirm, Connection, Delivery as AmqpDelivery, FieldValue, Options, Properties};
use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::retry::RetryPolicy;
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::rabbitmq::RabbitTransport;
use pso_dispatch::trust::{DispatchTrust, TrustMode};
use pso_dispatch::{Dispatch, DispatchSettings, HandlerError, HandlerOptions, PublishOptions};
use pso_json::Value;

fn url() -> Option<String> {
    let url = std::env::var("PSO_TEST_RABBITMQ_URL").ok();
    if url.is_none() {
        eprintln!("PSO_TEST_RABBITMQ_URL is not set: the live RabbitMQ Dispatch tests are skipped");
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

fn runtime(url: &str, source: &str, channel: &str, settings: DispatchSettings) -> Dispatch {
    let transport = RabbitTransport::new(url, None, source).unwrap();
    Dispatch::new(source, settings, Transport::Rabbit(transport), registry(channel), Idempotency::memory(), quiet())
}

fn inline(trust: DispatchTrust) -> DispatchSettings {
    DispatchSettings { retry: RetryPolicy::new("inline", true, 3, 10, 30_000, 2.0, &[]).unwrap(), trust, ..DispatchSettings::default() }
}

async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..1000 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("not reached: {what}");
}

async fn raw(url: &str) -> Connection {
    Connection::connect(&AmqpUrl::parse(url).unwrap(), &Options::default()).await.unwrap()
}

/// Takes one message from a queue, as another runtime's consumer would see it.
async fn take(connection: &Connection, queue: &str) -> AmqpDelivery {
    let ch = connection.channel().await.unwrap();
    let (_, mut deliveries) = ch.consume(queue).await.unwrap();
    let got = tokio::time::timeout(Duration::from_secs(5), deliveries.recv()).await.unwrap().unwrap();
    ch.ack(got.delivery_tag).await.unwrap();
    ch.close().await;
    got
}

fn header(delivery: &AmqpDelivery, name: &str) -> Option<String> {
    delivery.properties.headers.as_ref()?.iter().find(|(k, _)| k == name).and_then(|(_, v)| match v {
        FieldValue::LongStr(b) => Some(String::from_utf8_lossy(b).into_owned()),
        _ => None,
    })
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

#[tokio::test]
async fn signed_events_travel_once_through_the_topic_exchange() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let key = "k".repeat(40);
    let consumer = runtime(&url, "billing", &ch, inline(DispatchTrust::new(TrustMode::Required, None, &[("orders", &key)])));
    let (seen, handler) = collector();
    consumer.handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    consumer.start(true).await.unwrap();
    let producer = runtime(&url, "orders", &ch, inline(DispatchTrust::new(TrustMode::Off, Some(&key), &[])));
    producer.start(false).await.unwrap();
    let result = producer.publish("orders.placed", pso_json::object! { "orderId" => "o-1" }, PublishOptions::default()).await.unwrap();
    assert_eq!(result.provider, "rabbitmq");
    assert_eq!(result.acknowledgement, "publisher confirm for a persistent message routed to a durable queue");
    until("handled", || seen.lock().unwrap().len() == 1).await;
    assert_eq!(seen.lock().unwrap()[0], ("o-1".to_owned(), 1, Some("orders".to_owned())));
    assert_eq!(producer.health().await.detail, "connection open");

    // the message as every runtime writes it, read from a queue of our own bound to the same exchange
    let connection = raw(&url).await;
    let probe = connection.channel().await.unwrap();
    probe.confirm_select().await.unwrap();
    let mine = format!("pso.{ch}.probe");
    probe.queue_declare(&mine, Vec::new()).await.unwrap();
    probe.queue_bind(&mine, &format!("pso.{ch}"), "#").await.unwrap();
    producer.publish("orders.placed", pso_json::object! { "orderId" => "o-2" }, PublishOptions::default()).await.unwrap();
    until("handled twice", || seen.lock().unwrap().len() == 2).await;
    let copy = take(&connection, &mine).await;
    assert_eq!(copy.routing_key, "orders.placed", "routing key = event type");
    assert_eq!(copy.exchange, format!("pso.{ch}"));
    assert_eq!(copy.properties.delivery_mode, Some(2));
    assert_eq!(copy.properties.content_type.as_deref(), Some("application/json"));
    let envelope = pso_json::parse(std::str::from_utf8(&copy.body).unwrap()).unwrap();
    let id = envelope.get("id").and_then(Value::as_str).unwrap().to_owned();
    assert_eq!(copy.properties.message_id.as_deref(), Some(id.as_str()));
    let signature = header(&copy, "x-pso-signature").unwrap();
    assert!(signature.starts_with("v1="));

    // the same message again (a redelivery): handled once
    let again = Properties { headers: copy.properties.headers.clone(), ..copy.properties.clone() };
    let sent = probe.publish(&format!("pso.{ch}"), "orders.placed", true, again, &copy.body, Duration::from_secs(5)).await.unwrap();
    assert_eq!(sent, Confirm::Ack);
    until("duplicate", || consumer.metrics().duplicates == 1).await;
    assert_eq!(seen.lock().unwrap().len(), 2);

    // an unsigned message is refused and dead-lettered with the headers of every runtime
    let unsigned = String::from_utf8(copy.body.clone()).unwrap().replace("o-2", "o-9");
    probe
        .publish(&format!("pso.{ch}"), "orders.placed", true, Properties::default(), unsigned.as_bytes(), Duration::from_secs(5))
        .await
        .unwrap();
    until("refused and dead-lettered", || consumer.metrics().untrusted == 1 && consumer.metrics().dead_lettered == 1).await;
    let dead = take(&connection, &format!("pso.{ch}.dlq")).await;
    assert_eq!(dead.routing_key, "dead");
    assert_eq!(header(&dead, "x-pso-reason").as_deref(), Some("PSO_DISPATCH_UNTRUSTED:unsigned"));
    assert_eq!(header(&dead, "x-pso-group").as_deref(), Some("billing"));
    assert_eq!(header(&dead, "x-pso-original-channel").as_deref(), Some(ch.as_str()));
    connection.close().await;
    consumer.stop().await;
    producer.stop().await;
    assert!(!producer.health().await.up);
}

#[tokio::test]
async fn an_event_no_queue_is_bound_to_is_refused() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let producer = runtime(&url, "orders", &ch, inline(DispatchTrust::default()));
    producer.start(false).await.unwrap();
    let refused = producer.publish("orders.placed", pso_json::object! { "orderId" => "o-0" }, PublishOptions::default()).await.unwrap_err();
    assert_eq!(refused.code, "PSO_DISPATCH_UNROUTABLE");
    assert_eq!(producer.metrics().publish_failed, 1);
    // the publisher channel goes on after a return
    let d = runtime(&url, "orders", &ch, inline(DispatchTrust::default()));
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).unwrap();
    d.start(true).await.unwrap();
    producer.publish("orders.placed", pso_json::object! { "orderId" => "o-1" }, PublishOptions::default()).await.unwrap();
    until("consumed", || d.metrics().consumed == 1).await;
    d.stop().await;
    producer.stop().await;
}

#[tokio::test]
async fn a_failing_handler_ends_in_the_dead_letter_queue() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let d = runtime(&url, "orders", &ch, inline(DispatchTrust::default()));
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Err(HandlerError::new("StockUnavailable")) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-3" }, PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    let connection = raw(&url).await;
    let dead = take(&connection, &format!("pso.{ch}.dlq")).await;
    assert_eq!(header(&dead, "x-pso-reason").as_deref(), Some("handler-failed:StockUnavailable"));
    assert_eq!(header(&dead, "x-pso-attempts").as_deref(), Some("3"));
    connection.close().await;
    d.stop().await;
}

#[tokio::test]
async fn delayed_retries_go_through_the_groups_ttl_queues() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings {
        retry: RetryPolicy::new("delayed", true, 3, 100, 30_000, 2.0, &["200ms".to_owned()]).unwrap(),
        ..DispatchSettings::default()
    };
    let d = runtime(&url, "orders", &ch, settings);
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
    assert!(started.elapsed() >= Duration::from_millis(400), "two waits of 200 ms in the delay queue");
    // the delay queue exists with the name every runtime uses, and is empty
    let connection = raw(&url).await;
    let probe = connection.channel().await.unwrap();
    assert_eq!(probe.queue_depth(&format!("pso.{ch}.orders.retry.200")).await.unwrap(), 0);
    connection.close().await;
    d.stop().await;
}

#[tokio::test]
async fn backlog_and_dead_letter_depth_come_from_passive_declares() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let settings = DispatchSettings { backlog_interval: Duration::from_millis(200), ..inline(DispatchTrust::default()) };
    let d = runtime(&url, "orders", &ch, settings);
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", pso_json::object! { "orderId" => "o-6" }, PublishOptions::default()).await.unwrap();
    until("consumed", || d.metrics().consumed == 1).await;
    until("sampled after the event", || d.backlog().is_some_and(|b| b.consumers.first().is_some_and(|c| c.2 == Some(0)))).await;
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

#[tokio::test]
async fn messages_published_while_a_consumer_is_down_wait_in_its_queue() {
    let Some(url) = url() else { return };
    let ch = channel("orders");
    let first = runtime(&url, "billing", &ch, inline(DispatchTrust::default()));
    first
        .handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, |_, _| async { Ok(()) })
        .unwrap();
    first.start(true).await.unwrap();
    first.stop().await;
    let producer = runtime(&url, "orders", &ch, inline(DispatchTrust::default()));
    producer.start(false).await.unwrap();
    for n in 0..5 {
        producer.publish("orders.placed", pso_json::object! { "orderId" => format!("o-{n}") }, PublishOptions::default()).await.unwrap();
    }
    let again = runtime(&url, "billing", &ch, inline(DispatchTrust::default()));
    let (seen, handler) = collector();
    again.handle("orders.placed", HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() }, handler).unwrap();
    again.start(true).await.unwrap();
    until("all five", || seen.lock().unwrap().len() == 5).await;
    again.stop().await;
    producer.stop().await;
}
