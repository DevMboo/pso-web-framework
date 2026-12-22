//! The shared JWT contract of every PSO runtime (`support/fixtures/contracts/jwt/cases.json`) and the algorithm cases of this runtime
//! (`tests/algorithms.json`, made by `gen-algorithms.mjs`): every verdict must match.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::path::PathBuf;
use std::sync::Arc;

use pso_core::config::JwtSettings;
use pso_core::url::Url;
use pso_http::access::BoxFuture;
use pso_json::Value;
use pso_security::jwks::{JwksCache, JwksSource};
use pso_security::{JwtVerifier, KeySource};

struct Offline;

impl JwksSource for Offline {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err("offline".to_owned()) })
    }
}

fn shared(rel: &str) -> Value {
    let mut dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let path = loop {
        let candidate = dir.join("support/fixtures/contracts").join(rel);
        if candidate.is_file() {
            break candidate;
        }
        assert!(dir.pop(), "support/fixtures/contracts/{rel} not found");
    };
    pso_json::parse(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn local(file: &str) -> Value {
    pso_json::parse(&std::fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join(file)).unwrap()).unwrap()
}

fn text(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap().to_owned()
}

fn verifier(doc: &Value, algorithms: Vec<String>) -> JwtVerifier {
    let settings = JwtSettings {
        issuer: text(doc, "issuer"),
        audience: text(doc, "audience"),
        jwks_uri: Url::parse("https://idp.test/jwks").unwrap(),
        algorithms,
        ca_file: None,
        private_hosts: Vec::new(),
        roles_claim: "roles".to_owned(),
        clock_skew_seconds: 30,
        revocation: None,
        introspection: None,
    };
    let cache = JwksCache::new(Arc::new(Offline), None);
    assert!(cache.load(doc.get("jwks").unwrap()) > 0);
    let keys: Arc<dyn KeySource> = Arc::new(cache);
    JwtVerifier::new(settings, keys)
}

#[tokio::test]
async fn the_shared_jwt_cases_have_the_same_verdicts() {
    let doc = shared("jwt/cases.json");
    let algorithms = doc.get("algorithms").and_then(Value::as_array).unwrap().iter().map(|a| a.as_str().unwrap().to_owned()).collect();
    let verifier = verifier(&doc, algorithms);
    let cases = doc.get("cases").and_then(Value::as_array).unwrap();
    assert!(cases.len() >= 18);
    for case in cases {
        let result = verifier.verify(&text(case, "token")).await;
        assert_eq!(result.is_ok(), case.get("authenticated").and_then(Value::as_bool).unwrap(), "{}: {result:?}", text(case, "name"));
    }
    let valid = verifier.verify(&text(&cases[0], "token")).await.unwrap();
    assert_eq!(valid.subject, "user-1");
    assert_eq!(valid.issuer, "https://idp.test");
    assert_eq!(valid.scopes, ["customers:read"]);
    assert_eq!(valid.roles, ["admin"]);
}

#[tokio::test]
async fn every_supported_algorithm_verifies_and_confusion_is_refused() {
    let doc = local("algorithms.json");
    let all: Vec<String> = pso_security::jwk::SUPPORTED.iter().map(|a| (*a).to_owned()).collect();
    let verifier = verifier(&doc, all);
    for case in doc.get("cases").and_then(Value::as_array).unwrap() {
        let result = verifier.verify(&text(case, "token")).await;
        assert_eq!(result.is_ok(), case.get("authenticated").and_then(Value::as_bool).unwrap(), "{}: {result:?}", text(case, "name"));
    }
}

#[tokio::test]
async fn an_algorithm_outside_the_allow_list_is_refused_even_with_a_valid_signature() {
    let doc = local("algorithms.json");
    let verifier = verifier(&doc, vec!["ES256".to_owned()]);
    for case in doc.get("cases").and_then(Value::as_array).unwrap() {
        if text(case, "alg") != "ES256" {
            assert!(verifier.verify(&text(case, "token")).await.is_err(), "{}", text(case, "name"));
        }
    }
}
