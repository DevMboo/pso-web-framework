//! Channel events (PSO Channels, through Dispatch): the shared message contract (`support/fixtures/contracts/channels`), what is
//! sent on the in-process transport, and the refusals of every runtime.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::path::PathBuf;
use std::sync::Arc;

use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::channels::{CHANNELS_EVENT, MAX_PAYLOAD_BYTES, message};
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::memory::MemoryTransport;
use pso_dispatch::{Dispatch, DispatchSettings, PublishOptions};
use pso_json::Value;

/// The declaration `pso channels:enable` writes (`dispatch/channels.events.json`).
const DECLARATION: &str = r#"{"events": [{"name": "channels.publish", "version": 1, "channel": "channels-events", "key": "channel",
  "compatibility": "full", "schema": {"type": "object", "required": ["v", "id", "type", "channel", "ts", "source", "payload"],
  "additionalProperties": false, "properties": {"v": {"type": "integer"}, "id": {"type": "string"}, "type": {"type": "string"},
  "channel": {"type": "string"}, "ts": {"type": "string"}, "correlationId": {"type": "string"}, "source": {"type": "string"},
  "payload": {"type": "object"}}}}]}"#;

fn fixtures() -> PathBuf {
    if let Ok(dir) = std::env::var("PSO_FIXTURES") {
        return PathBuf::from(dir);
    }
    let mut dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    loop {
        let candidate = dir.join("support").join("fixtures").join("contracts");
        if candidate.is_dir() {
            return candidate;
        }
        assert!(dir.pop(), "support/fixtures/contracts not found above {}", env!("CARGO_MANIFEST_DIR"));
    }
}

fn contract() -> Value {
    pso_json::parse(&std::fs::read_to_string(fixtures().join("channels").join("envelope.json")).unwrap()).unwrap()
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_else(|| panic!("{key} missing"))
}

fn runtime(shared: &Arc<MemoryTransport>, declared: bool) -> Dispatch {
    let mut registry = EventRegistry::new();
    if declared {
        registry.add_document(&pso_json::parse(DECLARATION).unwrap(), "channels.events.json").unwrap();
    }
    let quiet = Arc::new(Logger::with_sink("test", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())));
    Dispatch::new(
        "recruitment-service",
        DispatchSettings::default(),
        Transport::Memory(Arc::clone(shared)),
        registry,
        Idempotency::memory(),
        quiet,
    )
}

fn payload() -> Value {
    pso_json::object! { "candidateId" => "c1", "status" => "HIRED" }
}

#[test]
fn the_message_is_the_shared_contract() {
    let c = contract();
    let allowed: Vec<&str> = c.get("allowedKeys").and_then(Value::as_array).unwrap().iter().filter_map(Value::as_str).collect();
    for case in c.get("valid").and_then(Value::as_array).unwrap() {
        let e = case.get("envelope").unwrap();
        let correlation = e.get("correlationId").and_then(Value::as_str);
        let m = message(
            text(e, "source"),
            text(e, "channel"),
            text(e, "type"),
            e.get("payload").unwrap().clone(),
            Some(text(e, "id")),
            correlation,
        )
        .unwrap_or_else(|err| panic!("{}: {err}", text(case, "name")));
        let Value::Object(map) = &m else { panic!("not an object") };
        let keys: Vec<&str> = map.keys().collect();
        let expected: Vec<&str> = allowed.iter().copied().filter(|k| *k != "correlationId" || correlation.is_some()).collect();
        assert_eq!(keys, expected, "{}: the keys, in the order of every runtime", text(case, "name"));
        for k in ["id", "type", "channel", "source"] {
            assert_eq!(m.get(k), e.get(k), "{k}");
        }
        assert_eq!(m.get("v").and_then(Value::as_i64), Some(1));
        assert_eq!(m.get("payload"), e.get("payload"));
        let ts = text(&m, "ts");
        assert!(ts.parse::<pso_core::Timestamp>().is_ok() && ts.ends_with('Z') && ts.len() == 24, "{ts}");
    }
    // what a publisher can get wrong in the contract's invalid messages is refused before anything is built
    let refused = |channel: &str, event: &str, id: Option<&str>| {
        message("s-service", channel, event, Value::Object(pso_json::Map::new()), id, None).unwrap_err().code
    };
    assert_eq!(refused("x", "A B", None), "PSO_CHANNEL_INVALID_EVENT", "bad type");
    assert_eq!(refused("x", "a.b", Some("x")), "PSO_CHANNEL_INVALID_EVENT", "short id");
}

#[test]
fn every_refusal_has_its_code_and_no_content() {
    let m = |channel: &str, event: &str, payload: Value| message("svc-a", channel, event, payload, None, None);
    let secret = "Sk_live_should_never_be_echoed";
    for (channel, event, payload, code) in [
        ("candidate.{candidateId}", "candidate.updated", payload(), "PSO_CHANNEL_INVALID_CHANNEL"),
        ("Candidate.c1", "candidate.updated", payload(), "PSO_CHANNEL_INVALID_CHANNEL"),
        (secret, "candidate.updated", payload(), "PSO_CHANNEL_INVALID_CHANNEL"),
        ("candidate.c1", "Candidate Updated", payload(), "PSO_CHANNEL_INVALID_EVENT"),
        ("candidate.c1", "candidate.updated", Value::from(secret), "PSO_CHANNEL_INVALID_PAYLOAD"),
        ("candidate.c1", "candidate.updated", Value::Array(vec![]), "PSO_CHANNEL_INVALID_PAYLOAD"),
        ("candidate.c1", "candidate.updated", Value::Null, "PSO_CHANNEL_INVALID_PAYLOAD"),
    ] {
        let e = m(channel, event, payload).unwrap_err();
        assert_eq!(e.code, code, "{channel} {event}");
        assert!(!e.message.contains(secret), "{}", e.message);
    }
    // the limit counts the compact JSON bytes of the payload (UTF-8): 32 KiB passes, one byte more does not
    let fill = |n: usize| pso_json::object! { "x" => "a".repeat(n) };
    let overhead = fill(0).to_json_string().len();
    assert!(m("candidate.c1", "candidate.updated", fill(MAX_PAYLOAD_BYTES - overhead)).is_ok());
    let e = m("candidate.c1", "candidate.updated", fill(MAX_PAYLOAD_BYTES - overhead + 1)).unwrap_err();
    assert_eq!((e.code, e.message.as_str()), ("PSO_CHANNEL_PAYLOAD_TOO_LARGE", "the payload exceeds 32768 bytes"));
    let multibyte = pso_json::object! { "x" => "é".repeat(MAX_PAYLOAD_BYTES / 2) };
    assert_eq!(m("candidate.c1", "candidate.updated", multibyte).unwrap_err().code, "PSO_CHANNEL_PAYLOAD_TOO_LARGE");
    // an unusable correlation id is left out of the message, never refused
    let odd = message("svc-a", "candidate.c1", "a.b", payload(), None, Some("has space")).unwrap();
    assert!(odd.get("correlationId").is_none());
    let generated = text(&odd, "id");
    assert_eq!(generated.len(), 36, "a random UUID: {generated}");
}

#[tokio::test]
async fn publish_channel_sends_the_message_as_the_channels_publish_event() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime(&shared, true);
    let options = PublishOptions {
        id: Some("evt-0001-aaaaaaaa".to_owned()),
        correlation_id: Some("corr-12345678".to_owned()),
        ..PublishOptions::default()
    };
    let id = d.publish_channel("candidate.c1", "candidate.updated", payload(), options).await.unwrap();
    assert_eq!(id, "evt-0001-aaaaaaaa");
    let sent = shared.published();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "channels-events", "the declared Dispatch channel");
    let envelope = pso_json::parse_bytes(&sent[0].1, pso_json::Limits::default()).unwrap();
    assert_eq!(text(&envelope, "type"), CHANNELS_EVENT);
    assert_eq!(text(&envelope, "source"), "recruitment-service", "the orchestrator checks the channel's publishers against it");
    assert_eq!(text(&envelope, "correlationId"), "corr-12345678");
    assert_ne!(text(&envelope, "id"), "evt-0001-aaaaaaaa", "the envelope has an id of its own");
    let m = envelope.get("payload").unwrap();
    assert_eq!(
        (text(m, "id"), text(m, "type"), text(m, "channel"), text(m, "source"), text(m, "correlationId")),
        ("evt-0001-aaaaaaaa", "candidate.updated", "candidate.c1", "recruitment-service", "corr-12345678")
    );
    assert_eq!(m.get("payload"), Some(&payload().sorted()));
    // a refused message sends nothing
    let e = d.publish_channel("candidate.{id}", "candidate.updated", payload(), PublishOptions::default()).await.unwrap_err();
    assert_eq!(e.code, "PSO_CHANNEL_INVALID_CHANNEL");
    assert_eq!(shared.published().len(), 1);
}

#[tokio::test]
async fn an_undeclared_channels_event_is_a_transport_refusal_that_says_what_to_do() {
    let shared = Arc::new(MemoryTransport::new());
    let d = runtime(&shared, false);
    let e = d.publish_channel("candidate.c1", "candidate.updated", payload(), PublishOptions::default()).await.unwrap_err();
    assert_eq!(e.code, "PSO_CHANNEL_TRANSPORT");
    assert!(e.message.contains("PSO_DISPATCH_UNKNOWN_EVENT") && e.message.contains("pso channels:enable"), "{}", e.message);
    assert_eq!(shared.published().len(), 0);
}
