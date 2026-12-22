//! The shared contracts of every PSO runtime (`support/fixtures/contracts`): the problem catalog, the correlation id rule and the token
//! revocation list.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::path::PathBuf;

use pso_core::correlation::{accept_correlation_id, is_safe_correlation_id};
use pso_core::problem::{CONTENT_TYPE, FieldProblem, KINDS, Kind, Problem};
use pso_core::revocation::RevocationList;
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

fn load(rel: &str) -> Value {
    let text = std::fs::read_to_string(fixtures().join(rel)).unwrap();
    pso_json::parse(&text).unwrap()
}

#[test]
fn the_revocation_list_gives_every_case_its_verdict() {
    let contract = load("revocation/cases.json");
    let list = RevocationList::parse(pso_json::to_string(contract.get("list").unwrap()).as_bytes()).unwrap();
    let cases = contract.get("cases").and_then(Value::as_array).unwrap();
    assert!(cases.len() >= 12);
    for case in cases {
        let name = case.get("name").and_then(Value::as_str).unwrap();
        let expected = case.get("revoked").and_then(Value::as_bool).unwrap();
        assert_eq!(list.revoked(case.get("claims").unwrap()), expected, "{name}");
    }
    for case in contract.get("invalid").and_then(Value::as_array).unwrap() {
        let name = case.get("name").and_then(Value::as_str).unwrap();
        let content = case.get("content").and_then(Value::as_str).unwrap();
        assert!(RevocationList::parse(content.as_bytes()).is_err(), "{name}");
    }
}

#[test]
fn the_catalog_is_the_shared_one() {
    let catalog = load("problem/catalog.json");
    assert_eq!(catalog.get("contentType").and_then(Value::as_str), Some(CONTENT_TYPE));
    let kinds = catalog.get("kinds").and_then(Value::as_array).unwrap();
    assert_eq!(kinds.len(), KINDS.len(), "the same number of kinds");
    for (expected, kind) in kinds.iter().zip(KINDS) {
        let text = |k: &str| expected.get(k).and_then(Value::as_str).unwrap();
        assert_eq!(kind.legacy, text("legacy"));
        assert_eq!(i64::from(kind.status), expected.get("status").and_then(Value::as_i64).unwrap(), "{}", kind.legacy);
        assert_eq!(kind.code, text("code"));
        assert_eq!(kind.slug, text("slug"));
        assert_eq!(kind.title, text("title"));
        assert_eq!(kind.detail, text("detail"));
        assert_eq!(kind.type_uri(), catalog.get("type").and_then(Value::as_str).unwrap().replace("<slug>", kind.slug));
    }
}

#[test]
fn bodies_follow_the_shared_member_order() {
    let catalog = load("problem/catalog.json");
    let order: Vec<&str> = catalog.get("members").and_then(Value::as_array).unwrap().iter().map(|m| m.as_str().unwrap()).collect();
    let problem = Problem::validation(vec![FieldProblem::new("price", "must be at least 0")]).detail("The product is not valid.");
    let body = problem.body("abcd1234", Some("/products?x=1"));
    let keys: Vec<&str> = body.as_object().unwrap().keys().collect();
    assert_eq!(keys, order, "every member, in the shared order");
    assert_eq!(
        body.to_json_string(),
        concat!(
            r#"{"type":"urn:pso:problem:validation-failed","title":"Validation failed","status":400,"detail":"The product is not valid.","#,
            r#""instance":"/products","code":"PSO_VALIDATION_FAILED","correlationId":"abcd1234","#,
            r#""errors":[{"field":"price","message":"must be at least 0"}],"error":"validation_failed"}"#
        )
    );
    // without instance and errors, the remaining members keep their order
    let plain = Problem::not_found().body("abcd1234", None);
    let keys: Vec<&str> = plain.as_object().unwrap().keys().collect();
    assert_eq!(keys, ["type", "title", "status", "detail", "code", "correlationId", "error"]);
}

#[test]
fn status_fallbacks() {
    assert_eq!(Kind::for_status(404).legacy, "not_found");
    assert_eq!(Kind::for_status(405).legacy, "method_not_allowed");
    assert_eq!(Kind::for_status(418).legacy, "bad_request");
    assert_eq!(Kind::for_status(599).legacy, "internal_error");
    assert_eq!(Problem::named("no_such_kind").kind().legacy, "internal_error");
}

#[test]
fn instance_is_a_safe_path() {
    assert_eq!(pso_core::problem::instance_of("/a b/é?q=1").as_deref(), Some("/a%20b/%C3%A9"));
    assert_eq!(pso_core::problem::instance_of("?only=query"), None);
    assert_eq!(pso_core::problem::instance_of(&"/x".repeat(400)).map(|s| s.len()), Some(512));
}

#[test]
fn correlation_ids_follow_the_shared_rule() {
    let http = load("conformance/http.json");
    let cases = http.get("correlation").and_then(|c| c.get("cases")).and_then(Value::as_array).unwrap();
    assert!(cases.len() >= 8, "the fixture lists the correlation cases");
    for case in cases {
        let name = case.get("name").and_then(Value::as_str).unwrap();
        let incoming = case.get("incoming").and_then(Value::as_str);
        let propagated = case.get("propagated").and_then(Value::as_bool).unwrap();
        let accepted = accept_correlation_id(incoming).unwrap();
        assert_eq!(incoming == Some(accepted.as_str()), propagated, "{name}");
        assert!(is_safe_correlation_id(&accepted), "{name}: the id answered is always safe");
    }
}
