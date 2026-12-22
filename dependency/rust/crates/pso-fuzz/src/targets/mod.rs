//! The parsers under test. Each function takes the raw input, runs the parser, and returns an outcome label or the broken property;
//! [`all`] gives each one with its seeds and dictionary, for the engine. The libFuzzer harness calls the same functions.

pub mod amqp;
pub mod client;
pub mod config;
pub mod dispatch;
pub mod http;
pub mod json;
pub mod jwt;
pub mod kafka;

use crate::engine::Target;

/// Every target, in a fixed order.
pub fn all() -> Vec<Target> {
    vec![
        Target { name: "http_head", seeds: http::head_seeds(), dictionary: http::DICTIONARY, check: http::http_head, max_len: 24 * 1024 },
        Target { name: "chunked", seeds: http::chunked_seeds(), dictionary: http::DICTIONARY, check: http::chunked, max_len: 8 * 1024 },
        Target { name: "json", seeds: json::json_seeds(), dictionary: json::DICTIONARY, check: json::json, max_len: 16 * 1024 },
        Target { name: "base64", seeds: json::base64_seeds(), dictionary: &[], check: json::base64, max_len: 4 * 1024 },
        Target { name: "jwt", seeds: jwt::jwt_seeds(), dictionary: jwt::DICTIONARY, check: jwt::jwt, max_len: 8 * 1024 },
        Target { name: "jwks", seeds: jwt::jwks_seeds(), dictionary: jwt::DICTIONARY, check: jwt::jwks, max_len: 16 * 1024 },
        Target { name: "config", seeds: config::config_seeds(), dictionary: config::DICTIONARY, check: config::config, max_len: 4 * 1024 },
        Target {
            name: "envelope",
            seeds: dispatch::envelope_seeds(),
            dictionary: dispatch::ENVELOPE_DICTIONARY,
            check: dispatch::envelope,
            max_len: 16 * 1024,
        },
        Target {
            name: "resp",
            seeds: dispatch::resp_seeds(),
            dictionary: dispatch::RESP_DICTIONARY,
            check: dispatch::resp,
            max_len: 8 * 1024,
        },
        Target {
            name: "regex",
            seeds: dispatch::regex_seeds(),
            dictionary: dispatch::REGEX_DICTIONARY,
            check: dispatch::regex,
            max_len: 2 * 1024,
        },
        Target { name: "amqp", seeds: amqp::seeds(), dictionary: amqp::DICTIONARY, check: amqp::amqp, max_len: 8 * 1024 },
        Target { name: "kafka", seeds: kafka::seeds(), dictionary: kafka::DICTIONARY, check: kafka::kafka, max_len: 8 * 1024 },
        Target {
            name: "http_response",
            seeds: client::seeds(),
            dictionary: client::DICTIONARY,
            check: client::http_response,
            max_len: 8 * 1024,
        },
    ]
}

/// The inputs kept in `regressions/<target>/`: each one broke a property once, and is replayed before every run.
pub fn regressions(target: &str) -> Vec<Vec<u8>> {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("regressions").join(target);
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<_> =
        entries.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.extension().is_some_and(|x| x == "bin")).collect();
    files.sort();
    files.iter().filter_map(|p| std::fs::read(p).ok()).collect()
}
