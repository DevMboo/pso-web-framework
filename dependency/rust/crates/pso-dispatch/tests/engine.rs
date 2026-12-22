//! The engine's semantics on the in-process transport: the same cases as the other runtimes' engine tests.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::retry::RetryPolicy;
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::memory::MemoryTransport;
use pso_dispatch::trust::{DispatchTrust, TrustMode};
use pso_dispatch::{Dispatch, DispatchSettings, HandlerError, HandlerOptions, PublishOptions};
use pso_json::Value;

const DECLARATION: &str = r#"{"events": [{"name": "orders.placed", "version": 1, "channel": "orders", "key": "orderId",
  "schema": {"type": "object", "required": ["orderId"], "additionalProperties": false,
             "properties": {"orderId": {"type": "string"}, "total": {"type": "string"}}}}]}"#;

fn registry(extra: &[(&str, Value)]) -> EventRegistry {
    let mut doc = pso_json::parse(DECLARATION).unwrap();
    if let Value::Object(root) = &mut doc
        && let Some(Value::Array(events)) = root.get("events").cloned()
        && let Some(Value::Object(mut event)) = events.into_iter().next()
    {
        for (k, v) in extra {
            event.insert(*k, v.clone());
        }
        root.insert("events", Value::Array(vec![Value::Object(event)]));
    }
    let mut r = EventRegistry::new();
    r.add_document(&doc, "orders.events.json").unwrap();
    r
}

fn settings(trust: DispatchTrust) -> DispatchSettings {
    DispatchSettings { retry: RetryPolicy::new("inline", true, 3, 1, 30_000, 2.0, &[]).unwrap(), trust, ..DispatchSettings::default() }
}

fn quiet() -> Arc<Logger> {
    Arc::new(Logger::with_sink("test", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())))
}

fn runtime(source: &str, trust: DispatchTrust, shared: &Arc<MemoryTransport>, registry: EventRegistry) -> Dispatch {
    Dispatch::new(source, settings(trust), Transport::Memory(Arc::clone(shared)), registry, Idempotency::memory(), quiet())
}

async fn until(what: &str, check: impl Fn() -> bool) {
    for _ in 0..400 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("not reached: {what}");
}

fn payload(order: &str) -> Value {
    pso_json::object! { "orderId" => order, "total" => "12.50" }
}

#[tokio::test]
async fn an_event_is_published_consumed_and_handled_once() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    d.handle("orders.placed", HandlerOptions::default(), move |p, c| {
        let sink = Arc::clone(&sink);
        async move {
            sink.lock().unwrap().push((
                p.get("orderId").and_then(Value::as_str).unwrap().to_owned(),
                c.attempt,
                c.envelope.correlation_id.clone(),
            ));
            Ok(())
        }
    })
    .unwrap();
    d.start(true).await.unwrap();
    let options =
        PublishOptions { id: Some("evt-1".to_owned()), correlation_id: Some("corr-1234".to_owned()), ..PublishOptions::default() };
    let r = d.publish("orders.placed", payload("o-1"), options).await.unwrap();
    assert_eq!((r.provider, r.id.as_str()), ("memory", "evt-1"));
    until("handled", || seen.lock().unwrap().len() == 1).await;
    assert_eq!(seen.lock().unwrap()[0], ("o-1".to_owned(), 1, "corr-1234".to_owned()));
    // the same event id again (a redelivery): handled once
    let body = shared.published()[0].1.clone();
    d.send("orders", &body, None, "evt-1", None).await.unwrap();
    until("duplicate counted", || d.metrics().duplicates == 1).await;
    assert_eq!(seen.lock().unwrap().len(), 1);
    let sent = pso_json::parse_bytes(&body, pso_json::Limits::default()).unwrap();
    assert_eq!(sent.get("source").and_then(Value::as_str), Some("orders"));
    assert_eq!(sent.get("payload"), Some(&payload("o-1").sorted()));
    d.stop().await;
}

#[derive(Debug)]
struct OutOfStock;

impl std::fmt::Display for OutOfStock {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("sku KB-100 has no stock")
    }
}

impl std::error::Error for OutOfStock {}

#[tokio::test]
async fn failures_are_retried_then_dead_lettered_with_the_reason() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    let calls = Arc::new(Mutex::new(0));
    let counter = Arc::clone(&calls);
    d.handle("orders.placed", HandlerOptions::default(), move |_, _| {
        let counter = Arc::clone(&counter);
        async move {
            *counter.lock().unwrap() += 1;
            Err::<(), HandlerError>(OutOfStock.into())
        }
    })
    .unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", payload("o-2"), PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    assert_eq!(*calls.lock().unwrap(), 3);
    let dlq: Vec<_> = shared.published().into_iter().filter(|(c, _, _)| c == "orders.dlq").collect();
    let headers = &dlq[0].2;
    assert_eq!(headers.get("x-pso-reason").map(String::as_str), Some("handler-failed:OutOfStock"), "the type name, never the message");
    assert_eq!(headers.get("x-pso-attempts").map(String::as_str), Some("3"));
    assert_eq!(headers.get("x-pso-original-channel").map(String::as_str), Some("orders"));
    assert_eq!(headers.get("x-pso-group").map(String::as_str), Some("orders"));
    assert_eq!(d.metrics().retried, 2);
    d.stop().await;
}

#[tokio::test]
async fn a_panicking_handler_is_a_failure_like_any_other() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    d.handle("orders.placed", HandlerOptions::default(), |p, _| async move {
        assert!(p.get("never").is_some(), "a bug in a handler");
        Ok(())
    })
    .unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", payload("o-9"), PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    let reason = shared.published().into_iter().find(|(c, _, _)| c == "orders.dlq").unwrap().2.get("x-pso-reason").cloned();
    assert_eq!(reason.as_deref(), Some("handler-failed:panic"));
    d.stop().await;
}

#[tokio::test]
async fn the_contract_is_enforced_on_both_sides() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).unwrap();
    d.start(true).await.unwrap();
    let err = d.publish("orders.placed", pso_json::object! { "orderId" => 5_i64 }, PublishOptions::default()).await.unwrap_err();
    assert_eq!(err.code, "PSO_DISPATCH_SCHEMA");
    let err = d.publish("orders.unknown", payload("x"), PublishOptions::default()).await.unwrap_err();
    assert_eq!(err.code, "PSO_DISPATCH_UNKNOWN_EVENT");
    // a producer that bypasses validation: the consumer dead-letters the message unprocessed
    let bad = br#"{"envelopeVersion":1,"id":"x-1","type":"orders.placed","version":1,"source":"rogue","occurredAt":"2026-11-07T12:00:00.000Z","correlationId":"c-123456","contentType":"application/json","payload":{"orderId":5}}"#;
    d.send("orders", bad, None, "x-1", None).await.unwrap();
    until("poison", || d.metrics().poison == 1).await;
    let reason = shared.published().into_iter().find(|(c, _, _)| c == "orders.dlq").unwrap().2.get("x-pso-reason").cloned();
    assert_eq!(reason.as_deref(), Some("PSO_DISPATCH_SCHEMA"));
    d.send("orders", b"not json", None, "x-2", None).await.unwrap();
    until("poison", || d.metrics().poison == 2).await;
    assert!(d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Ok(()) }).is_err(), "no registration after start");
    d.stop().await;
}

#[tokio::test]
async fn required_trust_refuses_unsigned_and_accepts_signed() {
    let key = "k".repeat(40);
    let shared = Arc::new(MemoryTransport::new());
    let consumer = runtime("billing", DispatchTrust::new(TrustMode::Required, None, &[("orders", &key)]), &shared, registry(&[]));
    let got = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&got);
    let options = HandlerOptions { group: Some("billing".to_owned()), ..HandlerOptions::default() };
    consumer
        .handle("orders.placed", options, move |_, c| {
            let sink = Arc::clone(&sink);
            async move {
                sink.lock().unwrap().push(c.verified_source.clone());
                Ok(())
            }
        })
        .unwrap();
    consumer.start(true).await.unwrap();
    let signed = runtime("orders", DispatchTrust::new(TrustMode::Off, Some(&key), &[]), &shared, registry(&[]));
    let unsigned = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    signed.publish("orders.placed", payload("o-3"), PublishOptions::default()).await.unwrap();
    unsigned.publish("orders.placed", payload("o-4"), PublishOptions::default()).await.unwrap();
    until("one accepted, one refused", || *got.lock().unwrap() == vec![Some("orders".to_owned())] && consumer.metrics().untrusted == 1)
        .await;
    consumer.stop().await;
}

#[tokio::test]
async fn a_signed_event_from_a_service_that_does_not_publish_it_is_refused() {
    let keys = [("orders", "o".repeat(40)), ("catalog", "c".repeat(40)), ("billing", "b".repeat(40))];
    let shared = Arc::new(MemoryTransport::new());
    let got = Arc::new(Mutex::new(Vec::new()));
    let mut consumers = Vec::new();
    for (group, from) in [("undeclared", None), ("declared", Some("orders"))] {
        let mut extra = vec![("publish", Value::Bool(false))];
        if let Some(from) = from {
            extra.push(("from", Value::from(from)));
        }
        let trust_keys: Vec<(&str, &str)> = keys.iter().map(|(s, k)| (*s, k.as_str())).collect();
        let c = runtime("catalog", DispatchTrust::new(TrustMode::Required, Some(&keys[1].1), &trust_keys), &shared, registry(&extra));
        let sink = Arc::clone(&got);
        let options = HandlerOptions { group: Some(group.to_owned()), ..HandlerOptions::default() };
        c.handle("orders.placed", options, move |_, ctx| {
            let sink = Arc::clone(&sink);
            async move {
                sink.lock().unwrap().push((ctx.group.clone(), ctx.verified_source.clone().unwrap_or_default()));
                Ok(())
            }
        })
        .unwrap();
        c.start(true).await.unwrap();
        consumers.push(c);
    }
    for (source, key) in &keys {
        let publisher = runtime(source, DispatchTrust::new(TrustMode::Off, Some(key), &[]), &shared, registry(&[]));
        publisher.publish("orders.placed", payload(source), PublishOptions::default()).await.unwrap();
    }
    until("ownership enforced", || consumers.iter().map(|c| c.metrics().untrusted).sum::<u64>() == 3 && got.lock().unwrap().len() == 3)
        .await;
    let mut seen = got.lock().unwrap().clone();
    seen.sort();
    let expected: Vec<(String, String)> = [("declared", "orders"), ("undeclared", "billing"), ("undeclared", "orders")]
        .iter()
        .map(|(a, b)| ((*a).to_owned(), (*b).to_owned()))
        .collect();
    assert_eq!(seen, expected);
    for c in consumers {
        c.stop().await;
    }
}

#[tokio::test]
async fn delayed_retries_carry_the_attempt_and_end_in_the_dead_letter_channel() {
    let shared = Arc::new(MemoryTransport::new());
    let s = DispatchSettings {
        retry: RetryPolicy::new("delayed", true, 3, 100, 30_000, 2.0, &["100ms".to_owned()]).unwrap(),
        ..DispatchSettings::default()
    };
    let d = Dispatch::new("orders", s, Transport::Memory(Arc::clone(&shared)), registry(&[]), Idempotency::memory(), quiet());
    let attempts = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&attempts);
    d.handle("orders.placed", HandlerOptions::default(), move |_, c| {
        let sink = Arc::clone(&sink);
        async move {
            sink.lock().unwrap().push(c.attempt);
            Err(HandlerError::new("Unavailable"))
        }
    })
    .unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", payload("o-5"), PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    assert_eq!(*attempts.lock().unwrap(), vec![1, 2, 3]);
    d.stop().await;
}

#[test]
fn settings_follow_the_shared_rules() {
    use std::collections::BTreeMap;
    let env = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<BTreeMap<_, _>>();
    let off = DispatchSettings::from_env(&env(&[]), "orders", true).unwrap();
    assert!(!off.enabled);
    let problems =
        DispatchSettings::from_env(&env(&[("PSO_DISPATCH_ENABLED", "true"), ("PSO_DISPATCH_PROVIDER", "redis")]), "orders", true)
            .unwrap_err();
    assert!(problems.iter().any(|p| p.contains("PSO_DISPATCH_REDIS_URL")), "{problems:?}");
    assert!(problems.iter().any(|p| p.contains("publisher authentication")), "{problems:?}");
    let ok = DispatchSettings::from_env(
        &env(&[
            ("PSO_DISPATCH_ENABLED", "true"),
            ("PSO_DISPATCH_PROVIDER", "redis"),
            ("PSO_DISPATCH_REDIS_URL", "redis://:pw@redis:6379"),
            ("PSO_DISPATCH_TRUST_MODE", "required"),
            ("PSO_DISPATCH_SIGNING_KEY", &"s".repeat(32)),
            ("PSO_DISPATCH_TRUST_KEY_USERS_SERVICE", &"u".repeat(32)),
            ("PSO_DISPATCH_RETRY_MODE", "delayed"),
            ("PSO_DISPATCH_RETRY_DELAYS", "5s,30s"),
        ]),
        "orders",
        true,
    )
    .unwrap();
    assert!(ok.trust.signs() && ok.trust.has_keys() && ok.retry.delayed());
    assert_eq!(ok.idempotency_store, pso_dispatch::settings::IdempotencyStore::Redis);
    for (name, value) in [
        ("PSO_DISPATCH_PROVIDER", "kafka"),
        ("PSO_DISPATCH_PROVIDER", "rabbitmq"),
        ("PSO_DISPATCH_PROVIDER", "nats"),
        ("PSO_DISPATCH_SIGNING_KEY", "short"),
        ("PSO_DISPATCH_RETRY_DELAYS", "50ms"),
        ("PSO_DISPATCH_BACKLOG_INTERVAL", "2h"),
    ] {
        let mut pairs = vec![("PSO_DISPATCH_ENABLED", "true"), ("PSO_DISPATCH_PROVIDER", "memory"), ("PSO_DISPATCH_RETRY_MODE", "delayed")];
        pairs.retain(|(k, _)| *k != name);
        pairs.push((name, value));
        assert!(DispatchSettings::from_env(&env(&pairs), "orders", false).is_err(), "{name}={value} must be refused");
    }
    let rabbit = DispatchSettings::from_env(
        &env(&[("PSO_DISPATCH_ENABLED", "true"), ("PSO_DISPATCH_PROVIDER", "rabbitmq"), ("RABBITMQ_URL", "amqp://u:p@broker/%2F")]),
        "orders",
        false,
    )
    .unwrap();
    assert_eq!((rabbit.provider.as_str(), rabbit.rabbitmq_url.as_str()), ("rabbitmq", "amqp://u:p@broker/%2F"));
    assert_eq!(rabbit.idempotency_store, pso_dispatch::settings::IdempotencyStore::Memory);
    let wrong = env(&[("PSO_DISPATCH_ENABLED", "true"), ("PSO_DISPATCH_PROVIDER", "rabbitmq"), ("RABBITMQ_URL", "http://broker")]);
    let problems = DispatchSettings::from_env(&wrong, "orders", false).unwrap_err();
    assert!(problems.iter().any(|p| p.starts_with("PSO_DISPATCH_RABBITMQ_URL:")), "{problems:?}");
    let kafka = DispatchSettings::from_env(
        &env(&[
            ("PSO_DISPATCH_ENABLED", "true"),
            ("PSO_DISPATCH_PROVIDER", "kafka"),
            ("KAFKA_BROKERS", "kafka-1:9092, kafka-2:9092"),
            ("PSO_DISPATCH_KAFKA_SSL", "true"),
            ("PSO_DISPATCH_KAFKA_CA_FILE", "/run/ca.pem"),
        ]),
        "orders",
        false,
    )
    .unwrap();
    assert_eq!((kafka.provider.as_str(), kafka.kafka.brokers.as_str()), ("kafka", "kafka-1:9092, kafka-2:9092"));
    assert!(kafka.kafka.tls);
    assert_eq!(kafka.kafka.ca_file.as_deref(), Some("/run/ca.pem"));
    for (brokers, expected) in
        [("", "PSO_DISPATCH_KAFKA_BROKERS (or KAFKA_BROKERS) is required"), ("kafka://broker:9092", "PSO_DISPATCH_KAFKA_BROKERS:")]
    {
        let mut pairs = vec![("PSO_DISPATCH_ENABLED", "true"), ("PSO_DISPATCH_PROVIDER", "kafka")];
        if !brokers.is_empty() {
            pairs.push(("PSO_DISPATCH_KAFKA_BROKERS", brokers));
        }
        let problems = DispatchSettings::from_env(&env(&pairs), "orders", false).unwrap_err();
        assert!(problems.iter().any(|p| p.starts_with(expected)), "{brokers}: {problems:?}");
    }
}

#[tokio::test]
async fn publish_and_each_attempt_are_spans_of_one_trace() {
    use pso_core::trace::{AttributeValue, Queue, SpanData, SpanKind, Tracer};
    fn attr<'a>(span: &'a SpanData, key: &str) -> Option<&'a AttributeValue> {
        span.attributes.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    let spans = Arc::new(Queue::new(32));
    d.set_tracer(Tracer::recording(Arc::clone(&spans)));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&seen);
    d.handle("orders.placed", HandlerOptions::default(), move |_, c| {
        let sink = Arc::clone(&sink);
        async move {
            sink.lock().unwrap().push((c.traceparent.clone(), c.publish_options()));
            if c.attempt < 3 { Err(HandlerError::new("out_of_stock")) } else { Ok(()) }
        }
    })
    .unwrap();
    d.start(true).await.unwrap();
    let request = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    let options = PublishOptions {
        id: Some("evt-9".to_owned()),
        correlation_id: Some("corr-1234".to_owned()),
        traceparent: Some(request.to_owned()),
        trace_state: Some("vendor=1".to_owned()),
        ..PublishOptions::default()
    };
    d.publish("orders.placed", payload("o-9"), options).await.unwrap();
    until("handled on the third attempt", || seen.lock().unwrap().len() == 3).await;
    until("spans recorded", || spans.len() == 4).await;
    d.stop().await;

    let recorded = spans.drain(10);
    let producer = &recorded[0];
    assert_eq!((producer.name.as_str(), producer.kind), ("orders publish", SpanKind::Producer));
    assert_eq!(producer.trace_id, "0af7651916cd43dd8448eb211c80319c");
    assert_eq!(producer.parent_span_id.as_deref(), Some("b7ad6b7169203331"));
    assert_eq!(attr(producer, "messaging.system"), Some(&AttributeValue::from("pso-dispatch")));
    assert_eq!(attr(producer, "messaging.message.id"), Some(&AttributeValue::from("evt-9")));
    let sent = pso_json::parse_bytes(&shared.published()[0].1, pso_json::Limits::default()).unwrap();
    let trace = sent.get("trace").unwrap();
    assert_eq!(
        trace.get("traceparent").and_then(Value::as_str),
        Some(format!("00-{}-{}-01", producer.trace_id, producer.span_id).as_str()),
        "the envelope carries the producer span"
    );
    assert_eq!(trace.get("tracestate").and_then(Value::as_str), Some("vendor=1"));

    let outcomes: Vec<(Option<&AttributeValue>, Option<&AttributeValue>, bool)> =
        recorded[1..].iter().map(|s| (attr(s, "pso.dispatch.attempt"), attr(s, "pso.dispatch.outcome"), s.error)).collect();
    assert_eq!(
        outcomes,
        [
            (Some(&AttributeValue::Int(1)), Some(&AttributeValue::from("retry")), true),
            (Some(&AttributeValue::Int(2)), Some(&AttributeValue::from("retry")), true),
            (Some(&AttributeValue::Int(3)), Some(&AttributeValue::from("ack")), false),
        ]
    );
    let seen = seen.lock().unwrap();
    for (consumer, (traceparent, options)) in recorded[1..].iter().zip(seen.iter()) {
        assert_eq!(consumer.name, "orders process");
        assert_eq!(consumer.kind, SpanKind::Consumer);
        assert_eq!(consumer.parent_span_id.as_deref(), Some(producer.span_id.as_str()), "a child of the producer span");
        assert_eq!(consumer.trace_state.as_deref(), Some("vendor=1"));
        assert_eq!(attr(consumer, "messaging.consumer.group.name"), Some(&AttributeValue::from("orders")));
        assert_eq!(*traceparent, format!("00-{}-{}-01", consumer.trace_id, consumer.span_id), "the handler sees its attempt's span");
        assert_eq!(options.causation_id.as_deref(), Some("evt-9"));
        assert_eq!(options.correlation_id.as_deref(), Some("corr-1234"));
        assert_eq!(options.traceparent.as_deref(), Some(traceparent.as_str()));
    }
    assert_eq!(attr(&recorded[1], "error.type"), Some(&AttributeValue::from("out_of_stock")));
}

#[tokio::test]
async fn the_last_failed_attempt_records_the_dead_letter_and_a_refused_publish_is_an_error_span() {
    use pso_core::trace::{AttributeValue, Queue, Tracer};
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime("orders", DispatchTrust::default(), &shared, registry(&[]));
    let spans = Arc::new(Queue::new(32));
    d.set_tracer(Tracer::recording(Arc::clone(&spans)));
    d.handle("orders.placed", HandlerOptions::default(), |_, _| async { Err(HandlerError::new("broken")) }).unwrap();
    d.start(true).await.unwrap();
    d.publish("orders.placed", payload("o-1"), PublishOptions::default()).await.unwrap();
    until("dead-lettered", || d.metrics().dead_lettered == 1).await;
    until("spans recorded", || spans.len() == 4).await;
    let refused = d.publish("orders.placed", pso_json::object! { "nope" => 1_i64 }, PublishOptions::default()).await;
    assert!(refused.is_err());
    d.stop().await;
    let recorded = spans.drain(10);
    assert_eq!(
        recorded[3].attributes.iter().find(|(k, _)| k == "pso.dispatch.outcome").map(|(_, v)| v),
        Some(&AttributeValue::from("dead_letter"))
    );
    let failed = &recorded[4];
    assert_eq!(failed.name, "orders publish");
    assert!(failed.error);
    assert!(failed.attributes.contains(&("error.type".to_owned(), AttributeValue::from("PSO_DISPATCH_SCHEMA"))));
    assert_eq!(failed.parent_span_id, None, "no trace was passed: a new one starts");
}
