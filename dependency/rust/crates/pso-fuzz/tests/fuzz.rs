//! Every parser of the Rust SDK under PSO's own fuzzer, on every `cargo test`. The run is the same each time (a fixed seed);
//! `PSO_FUZZ_SEED=random` explores, `PSO_FUZZ_ITERATIONS` or `PSO_FUZZ_SECONDS` (per target) make it longer. A failure prints the
//! shrunk input and the seed that reproduces it.
#![allow(clippy::panic)]

use pso_fuzz::targets;
use pso_fuzz::{Options, run};

fn fuzz(name: &str) {
    let options = Options::from_env();
    let Some(target) = targets::all().into_iter().find(|t| t.name == name) else { panic!("no target {name}") };
    let report = match run(&target, &options, &targets::regressions(name)) {
        Ok(report) => report,
        Err(failure) => panic!("{failure}"),
    };
    assert!(report.outcomes > 1, "{name}: the run saw a single outcome, so the target is not reaching the parser ({report:?})");
}

#[test]
fn http_head() {
    fuzz("http_head");
}

#[test]
fn chunked() {
    fuzz("chunked");
}

#[test]
fn json() {
    fuzz("json");
}

#[test]
fn base64() {
    fuzz("base64");
}

#[test]
fn jwt() {
    fuzz("jwt");
}

#[test]
fn jwks() {
    fuzz("jwks");
}

#[test]
fn config() {
    fuzz("config");
}

#[test]
fn every_target_has_a_test() {
    let names: Vec<&str> = targets::all().iter().map(|t| t.name).collect();
    assert_eq!(
        names,
        ["http_head", "chunked", "json", "base64", "jwt", "jwks", "config", "envelope", "resp", "regex", "amqp", "kafka", "http_response"]
    );
}

/// The seeds reach what each parser accepts, not only its refusals: a valid token is accepted behind its signature, a valid head
/// and configuration are accepted, a JWKS key is kept.
#[test]
fn the_seeds_reach_the_accepting_paths() {
    let label = |name: &str, input: &[u8]| {
        let target = targets::all().into_iter().find(|t| t.name == name).map(|t| t.check);
        target.map(|check| check(input))
    };
    let first = |name: &str| targets::all().into_iter().find(|t| t.name == name).map_or_else(Vec::new, |t| t.seeds[0].clone());
    let jwt = label("jwt", &first("jwt"));
    assert_eq!(jwt, Some(Ok("mode 2 accepted".to_owned())));
    let head = label("http_head", &first("http_head"));
    assert!(matches!(&head, Some(Ok(l)) if l.starts_with("accepted GET Http11 none")), "{head:?}");
    let config = label("config", &first("config"));
    assert!(matches!(&config, Some(Ok(l)) if l.starts_with("loaded")), "{config:?}");
    let json = label("json", &first("json"));
    assert!(matches!(&json, Some(Ok(l)) if l.starts_with("accepted an object")), "{json:?}");
    let jwks = label("jwks", &first("jwks"));
    assert_eq!(jwks, Some(Ok("kept 1".to_owned())));
    let kafka: Vec<_> =
        targets::all().into_iter().find(|t| t.name == "kafka").map_or_else(Vec::new, |t| t.seeds.iter().map(|s| (t.check)(s)).collect());
    let expected =
        ["1 records", "1 records", "record with 1 headers", "record with 0 headers", "fetch read", "subscription read", "assignment read"];
    assert_eq!(kafka, expected.map(|l| Ok(l.to_owned())));
    let responses: Vec<_> = targets::all()
        .into_iter()
        .find(|t| t.name == "http_response")
        .map_or_else(Vec::new, |t| t.seeds.iter().map(|s| (t.check)(s)).collect());
    let expected = [
        "200 2 bytes reusable",
        "200 3 bytes reusable",
        "201 1 bytes reusable",
        "200 13 bytes",
        "200 0 bytes reusable",
        "204 0 bytes",
        "404 0 bytes",
    ];
    assert_eq!(responses, expected.map(|l| Ok(l.to_owned())));
}

#[test]
fn envelope() {
    fuzz("envelope");
}

#[test]
fn resp() {
    fuzz("resp");
}

#[test]
fn regex() {
    fuzz("regex");
}

#[test]
fn amqp() {
    fuzz("amqp");
}

#[test]
fn kafka() {
    fuzz("kafka");
}

#[test]
fn http_response() {
    fuzz("http_response");
}
