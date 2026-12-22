//! The shared Dispatch contracts of every PSO runtime (`support/fixtures/contracts/dispatch`): envelopes and their canonical bytes,
//! signatures, payload schemas, event ownership and delayed redelivery.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use pso_dispatch::envelope::{Envelope, MAX_BYTES, envelope_problems};
use pso_dispatch::events::{EventRegistry, declaration_problems};
use pso_dispatch::retry::{self, RetryPolicy};
use pso_dispatch::schema::Schema;
use pso_dispatch::trust::{DispatchTrust, TrustMode, Verdict, producer_allowed, sign_message};
use pso_json::Value;

/// `PSO_FIXTURES`, or `support/fixtures/contracts` found by walking up from this crate (the layout of the other SDK tests).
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

fn load(name: &str) -> Value {
    let text = std::fs::read_to_string(fixtures().join("dispatch").join(name)).unwrap();
    pso_json::parse(&text).unwrap()
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).unwrap()
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or_else(|| panic!("{key} missing"))
}

fn headers(v: &Value) -> BTreeMap<String, String> {
    v.as_object().unwrap().iter().map(|(k, v)| (k.to_owned(), v.as_str().unwrap().to_owned())).collect()
}

#[test]
fn valid_envelopes_have_exactly_the_canonical_bytes() {
    let doc = load("envelopes.json");
    for case in list(&doc, "valid") {
        let name = text(case, "name");
        let envelope = Envelope::from_wire(case.get("envelope").unwrap()).unwrap_or_else(|e| panic!("{name}: {e}"));
        let bytes = envelope.to_bytes().unwrap();
        assert_eq!(String::from_utf8(bytes.clone()).unwrap(), text(case, "canonical"), "{name}");
        let back = Envelope::parse(&bytes, MAX_BYTES).unwrap();
        assert_eq!(back.to_bytes().unwrap(), bytes, "{name}: parsing and writing again gives the same bytes");
    }
}

#[test]
fn invalid_envelopes_are_refused_with_the_expected_number_of_problems() {
    let doc = load("envelopes.json");
    for case in list(&doc, "invalid") {
        let name = text(case, "name");
        let problems = envelope_problems(case.get("envelope").unwrap());
        let expected = case.get("problemCount").and_then(Value::as_i64).unwrap();
        assert_eq!(i64::try_from(problems.len()).unwrap(), expected, "{name}: {problems:?}");
        let bytes = case.get("envelope").unwrap().to_json_string();
        assert_eq!(Envelope::parse(bytes.as_bytes(), MAX_BYTES).unwrap_err().code, "PSO_DISPATCH_ENVELOPE_INVALID", "{name}");
    }
}

#[test]
fn signatures_are_reproduced_and_verified() {
    let doc = load("signatures.json");
    assert_eq!(text(&doc, "header"), pso_dispatch::trust::SIGNATURE_HEADER);
    for case in list(&doc, "cases") {
        let name = text(case, "name");
        let (key, channel, body, signature) = (text(case, "key"), text(case, "channel"), text(case, "body"), text(case, "signature"));
        assert_eq!(sign_message(key, channel, body.as_bytes()), signature, "{name}");
        let trust = DispatchTrust::new(TrustMode::Required, None, &[("billing", key)]);
        assert_eq!(trust.verify(channel, body.as_bytes(), Some(signature), "billing"), Verdict::Verified, "{name}");
        assert_eq!(
            trust.verify("other.channel", body.as_bytes(), Some(signature), "billing"),
            Verdict::Invalid,
            "{name}: the channel is signed"
        );
        assert_eq!(trust.verify(channel, body.as_bytes(), Some(signature), "orders"), Verdict::UnknownSource, "{name}");
        assert_eq!(trust.verify(channel, body.as_bytes(), None, "billing"), Verdict::Unsigned, "{name}");
        let mut tampered = body.as_bytes().to_vec();
        tampered.push(b' ');
        assert_eq!(trust.verify(channel, &tampered, Some(signature), "billing"), Verdict::Invalid, "{name}");
    }
}

#[test]
fn payloads_are_validated_like_every_other_runtime() {
    let doc = load("schema-cases.json");
    let schema = Schema::new(doc.get("schema").unwrap().clone()).unwrap();
    for case in list(&doc, "cases") {
        let value = case.get("value").unwrap();
        let valid = case.get("valid").and_then(Value::as_bool).unwrap();
        let problems = schema.validate(value);
        assert_eq!(problems.is_empty(), valid, "{}: {problems:?}", value.to_json_string());
    }
}

fn decl_of(v: &Value) -> pso_dispatch::events::EventDecl {
    let mut event = pso_json::Map::new()
        .with("name", Value::from("orders.placed"))
        .with("version", Value::from(1_i64))
        .with("channel", Value::from("orders.events"));
    for (k, x) in v.as_object().unwrap().iter() {
        event.insert(k, x.clone());
    }
    let mut registry = EventRegistry::new();
    let document = pso_json::Map::new().with("events", Value::Array(vec![Value::Object(event)]));
    registry.add_document(&Value::Object(document), "fixture.events.json").unwrap();
    registry.get("orders.placed").unwrap().clone()
}

#[test]
fn event_ownership_is_decided_like_every_other_runtime() {
    let doc = load("producers.json");
    for case in list(&doc, "cases") {
        let decl = decl_of(case.get("decl").unwrap());
        let allowed = producer_allowed(text(case, "self"), &decl, text(case, "source"));
        assert_eq!(allowed, case.get("allowed").and_then(Value::as_bool).unwrap(), "{}", text(case, "name"));
    }
    for case in list(&doc, "invalidDeclarations") {
        let problems = declaration_problems(&[case.get("event").unwrap().clone()], "");
        assert!(!problems.is_empty(), "{} must be refused", text(case, "name"));
    }
}

fn policy_of(retry: &Value, mode: &str) -> Result<RetryPolicy, pso_dispatch::DispatchError> {
    let num = |k: &str, d: f64| retry.get(k).and_then(Value::as_number).map_or(d, pso_json::Number::as_f64);
    let delays: Vec<String> =
        retry.get("delays").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    RetryPolicy::new(
        mode,
        retry.get("enabled").and_then(Value::as_bool).unwrap_or(true),
        num("maxAttempts", 3.0) as u32,
        num("initialDelayMs", 1000.0) as u64,
        num("maxDelayMs", 30_000.0) as u64,
        num("multiplier", 2.0),
        &delays,
    )
}

#[test]
fn delayed_redelivery_follows_the_shared_rules() {
    let doc = load("delayed-retry.json");
    for case in list(&doc, "names") {
        let (channel, group) = (text(case, "channel"), text(case, "group"));
        let delay = u64::try_from(case.get("delayMs").and_then(Value::as_i64).unwrap()).unwrap();
        let redis = case.get("redis").unwrap();
        assert_eq!(retry::redis_delayed_key(channel, group), text(redis, "delayed"));
        assert_eq!(retry::redis_retry_stream(channel, group), text(redis, "stream"));
        let rabbit = case.get("rabbitmq").unwrap();
        assert_eq!(retry::rabbitmq_retry_queue(text(case, "rabbitmqPrefix"), channel, group, delay), text(rabbit, "retryQueue"));
        let kafka = case.get("kafka").unwrap();
        assert_eq!(retry::kafka_retry_topic(channel, group, delay), text(kafka, "topic"));
        assert_eq!(retry::kafka_retry_group(group), text(kafka, "consumerGroup"));
    }
    for case in list(&doc, "schedules") {
        let name = text(case, "name");
        let policy = policy_of(case.get("retry").unwrap(), "delayed").unwrap_or_else(|e| panic!("{name}: {e}"));
        let expected: Vec<u64> = list(case, "delaysAfterAttempt").iter().map(|v| u64::try_from(v.as_i64().unwrap()).unwrap()).collect();
        let actual: Vec<u64> = if policy.enabled { (1..policy.max_attempts).map(|n| policy.delay_for(n)).collect() } else { Vec::new() };
        assert_eq!(actual, expected, "{name}: delays");
        let tiers: Vec<u64> = list(case, "tiers").iter().map(|v| u64::try_from(v.as_i64().unwrap()).unwrap()).collect();
        assert_eq!(policy.tiers(), tiers, "{name}: tiers");
    }
    for case in list(&doc, "attempts") {
        let max = u32::try_from(case.get("maxAttempts").and_then(Value::as_i64).unwrap()).unwrap();
        let expected = u32::try_from(case.get("attempt").and_then(Value::as_i64).unwrap()).unwrap();
        assert_eq!(
            retry::attempt_of(&headers(case.get("headers").unwrap()), text(case, "group"), max),
            expected,
            "{}",
            case.to_json_string()
        );
    }
    for case in list(&doc, "retryHeaders") {
        let num = |k: &str| u64::try_from(case.get(k).and_then(Value::as_i64).unwrap()).unwrap();
        let scheduled = retry::retry_headers(
            &headers(case.get("original").unwrap()),
            text(case, "channel"),
            text(case, "group"),
            u32::try_from(num("nextAttempt")).unwrap(),
            num("nowMs"),
            num("delayMs"),
        );
        assert_eq!(scheduled, headers(case.get("scheduled").unwrap()));
    }
    let config = doc.get("config").unwrap();
    for case in list(config, "valid") {
        assert!(policy_of(case, text(case, "mode")).is_ok(), "{}", case.to_json_string());
    }
    for case in list(config, "invalid") {
        let err = policy_of(case, text(case, "mode")).unwrap_err();
        assert_eq!(err.code, "PSO_DISPATCH_RETRY", "{}", text(case, "reason"));
    }
}
