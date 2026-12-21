//! The shared contracts of every PSO runtime (`support/fixtures/contracts`): rate limiting, the client address behind proxies, the
//! authorization decision, and every problem name the pipeline uses.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use pso_core::problem::Kind;
use pso_http::access::{Principal, Requirement};
use pso_http::ratelimit::{Cidr, RatePolicy, TokenBuckets, client_address};
use pso_json::Value;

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

fn load(rel: &str) -> Value {
    pso_json::parse(&std::fs::read_to_string(fixtures().join(rel)).unwrap()).unwrap()
}

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap().to_owned()
}

fn int(v: &Value, k: &str) -> u32 {
    u32::try_from(v.get(k).and_then(Value::as_i64).unwrap()).unwrap()
}

fn strings(v: &Value, k: &str) -> Vec<String> {
    v.get(k).and_then(Value::as_array).map_or_else(Vec::new, |a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

#[test]
fn rate_limit_buckets_follow_the_contract() {
    let contract = load("ratelimit/contract.json");
    for case in contract.get("bucket").and_then(Value::as_array).unwrap() {
        let name = text(case, "name");
        let p = case.get("policy").unwrap();
        let policy = RatePolicy { limit: int(p, "limit"), window_seconds: int(p, "windowSeconds"), burst: int(p, "burst") };
        let now = Arc::new(AtomicU64::new(0));
        let clock = Arc::clone(&now);
        #[allow(clippy::cast_precision_loss)]
        let buckets = TokenBuckets::with_clock(100, Box::new(move || clock.load(Ordering::SeqCst) as f64));
        for (i, step) in case.get("steps").and_then(Value::as_array).unwrap().iter().enumerate() {
            now.store(u64::try_from(step.get("t").and_then(Value::as_i64).unwrap()).unwrap(), Ordering::SeqCst);
            let decision = buckets.check(&text(step, "key"), policy);
            let at = format!("{name}, step {i}");
            assert_eq!(decision.allowed, step.get("allowed").and_then(Value::as_bool).unwrap(), "{at}");
            assert_eq!(decision.limit, policy.limit, "{at}");
            if step.get("remaining").is_some() {
                assert_eq!(decision.remaining, int(step, "remaining"), "{at}");
            }
            if step.get("retryAfter").is_some() {
                assert_eq!(decision.retry_after, int(step, "retryAfter"), "{at}");
            }
        }
    }
}

#[test]
fn the_client_address_follows_the_contract() {
    let contract = load("ratelimit/contract.json");
    let section = contract.get("clientAddress").unwrap();
    let trusted: Vec<Cidr> = strings(section, "trustedProxies").iter().map(|t| Cidr::parse(t).unwrap()).collect();
    for case in section.get("cases").and_then(Value::as_array).unwrap() {
        let name = text(case, "name");
        let proxies = if case.get("trusted").and_then(Value::as_bool) == Some(false) { &[][..] } else { &trusted[..] };
        let peer: IpAddr = text(case, "peer").parse().unwrap();
        let forwarded = strings(case, "xff");
        let forwarded: Vec<&str> = forwarded.iter().map(String::as_str).collect();
        assert_eq!(client_address(peer, &forwarded, proxies), text(case, "expect"), "{name}");
    }
}

#[test]
fn the_authorization_decision_follows_the_contract() {
    let contract = load("conformance/http.json");
    let cases = contract.get("authorization").and_then(|a| a.get("cases")).and_then(Value::as_array).unwrap();
    assert!(cases.len() > 3);
    for case in cases {
        let name = text(case, "name");
        let r = case.get("requirement").unwrap();
        let p = case.get("principal").unwrap();
        let requirement = Requirement { scopes: strings(r, "scopes"), roles: strings(r, "roles") };
        let principal = Principal {
            subject: "user-1".to_owned(),
            issuer: "https://issuer.test".to_owned(),
            scopes: strings(p, "scopes"),
            roles: strings(p, "roles"),
            claims: Value::Null,
        };
        assert_eq!(requirement.allows(&principal), case.get("allowed").and_then(Value::as_bool).unwrap(), "{name}");
    }
}

#[test]
fn every_problem_the_pipeline_names_is_in_the_catalog() {
    // Problem::named falls back to internal_error: a misspelt name would answer 500 instead of the right status
    let mut sources = String::new();
    for file in ["app.rs", "server.rs", "request.rs"] {
        sources.push_str(&std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src").join(file)).unwrap());
    }
    let mut names = 0;
    for piece in sources.split("Problem::named(\"").skip(1) {
        let name = &piece[..piece.find('"').unwrap()];
        assert!(Kind::by_legacy(name).is_some(), "\"{name}\" is not in the problem catalog");
        names += 1;
    }
    assert!(names >= 5, "the pipeline names its problems");
}
