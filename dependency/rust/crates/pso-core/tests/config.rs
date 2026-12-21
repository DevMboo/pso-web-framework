//! The configuration: defaults, every problem reported together, production rules, secret files, and refusal of capabilities the
//! experimental runtime does not have yet.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::Path;

use pso_core::config::{Environment, LogFormat, LogLevel, Secret, SslMode, normalize_prefix};
use pso_core::{ConfigError, Settings};

fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect()
}

fn load(pairs: &[(&str, &str)]) -> Result<Settings, ConfigError> {
    Settings::load(&env(pairs), Path::new("does-not-exist"), None)
}

fn problems(pairs: &[(&str, &str)]) -> Vec<String> {
    load(pairs).unwrap_err().problems
}

#[test]
fn defaults() {
    let s = load(&[("PSO_SERVICE_NAME", "billing-api")]).unwrap();
    assert_eq!(s.service, "billing-api");
    assert_eq!(s.environment, Environment::Development);
    assert_eq!((s.host.as_str(), s.port, s.prefix.as_str()), ("0.0.0.0", 8080, ""));
    assert!(s.jwt.is_none() && !s.tls.enabled());
    assert_eq!(s.database.name, "billing_api");
    assert_eq!((s.database.port, s.database.ssl_mode, s.database.pool_size), (5432, SslMode::Prefer, 10));
    assert_eq!((s.rate_limit.enabled, s.rate_limit.limit, s.rate_limit.window_seconds, s.rate_limit.burst), (true, 600, 60, 100));
    assert_eq!((s.log_level, s.log_format), (LogLevel::Info, LogFormat::Json));
    assert_eq!((s.correlation_header.as_str(), s.max_body_bytes), ("X-Correlation-ID", 1_048_576));
}

#[test]
fn jwt_settings() {
    let s = load(&[
        ("PSO_SERVICE_NAME", "billing"),
        ("PSO_JWT_ISSUER", "https://id.example.com"),
        ("PSO_JWT_AUDIENCE", "billing"),
        ("PSO_JWT_JWKS_URI", "https://id.example.com/jwks"),
        ("PSO_JWT_JWKS_PRIVATE_HOSTS", "ID.internal:8443"),
    ])
    .unwrap();
    let jwt = s.jwt.unwrap();
    assert_eq!(jwt.algorithms, ["ES256", "RS256"]);
    assert_eq!((jwt.roles_claim.as_str(), jwt.clock_skew_seconds), ("roles", 30));
    assert_eq!(jwt.private_hosts, ["id.internal:8443"]);
    assert_eq!(jwt.jwks_uri.host, "id.example.com");
    // plain http only on loopback
    assert!(
        load(&[
            ("PSO_SERVICE_NAME", "b"),
            ("PSO_JWT_ISSUER", "i"),
            ("PSO_JWT_AUDIENCE", "a"),
            ("PSO_JWT_JWKS_URI", "http://127.0.0.1:9000/jwks")
        ])
        .is_ok()
    );
}

#[test]
fn every_problem_is_reported_together() {
    let p = problems(&[
        ("PSO_SERVICE_NAME", "Billing"),
        ("PORT", "99999"),
        ("PSO_SERVICE_PREFIX", "/Bad Prefix"),
        ("PSO_TLS_CERT_FILE", "/c.pem"),
        ("PSO_JWT_ISSUER", "https://id"),
        ("PSO_JWT_JWKS_URI", "http://id.example.com/jwks"),
        ("PSO_JWT_ALGORITHMS", "HS256,ES256"),
        ("PSO_JWT_JWKS_PRIVATE_HOSTS", "*.internal"),
        ("PSO_JWT_CLOCK_SKEW_SECONDS", "301"),
        ("PSO_DB_SSLMODE", "maybe"),
        ("PSO_RATE_LIMIT_ENABLED", "perhaps"),
        ("PSO_LOG_FORMAT", "xml"),
        ("PSO_CORS_ALLOWED_ORIGINS", "https://a.example, *"),
    ]);
    let expected = [
        "PSO_SERVICE_NAME must be the kebab-case service name",
        "PORT must be a whole number between 1 and 65535",
        "PSO_SERVICE_PREFIX: invalid prefix \"/Bad Prefix\" (lower-case letters, digits and . _ ~ - separated by /)",
        "PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together",
        "PSO_JWT_AUDIENCE is required when JWT validation is configured",
        "PSO_JWT_ALGORITHMS: \"HS256\" is not allowed (asymmetric only: ES256, ES384, ES512, PS256, PS384, PS512, RS256, RS384, RS512)",
        "PSO_JWT_JWKS_URI: must use https (plain http is accepted only for loopback in development)",
        "PSO_JWT_JWKS_PRIVATE_HOSTS: \"*.internal\" is not host:port (the port is required; no wildcards, schemes or paths)",
        "PSO_JWT_CLOCK_SKEW_SECONDS must be a whole number between 0 and 300",
        "PSO_DB_SSLMODE must be disable, prefer, require, verify-ca or verify-full",
        "PSO_RATE_LIMIT_ENABLED must be true or false",
        "PSO_LOG_FORMAT must be json or text",
        "PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted; list the origins",
    ];
    assert_eq!(p, expected);
}

#[test]
fn production_rules() {
    let p = problems(&[("PSO_SERVICE_NAME", "billing"), ("PSO_ENV", "production")]);
    assert_eq!(p, ["PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production"]);
    let p = problems(&[("PSO_SERVICE_NAME", "billing"), ("PSO_ENV", "staging")]);
    assert_eq!(p, ["PSO_ENV must be development or production"]);
}

#[test]
fn unsupported_capabilities_are_refused_not_ignored() {
    let p = problems(&[
        ("PSO_SERVICE_NAME", "billing"),
        ("PSO_DISPATCH_ENABLED", "true"),
        ("PSO_UPSTREAM_CATALOG", "catalog:8080"),
        ("PSO_JWT_REVOCATION_FILE", "/r.json"),
    ]);
    assert_eq!(
        p,
        [
            "PSO_DISPATCH_ENABLED: Dispatch is not available in the experimental Rust runtime yet",
            "PSO_JWT_REVOCATION_FILE: token revocation is not available in the experimental Rust runtime yet",
            "PSO_UPSTREAM_CATALOG: calling other services (PSO_UPSTREAM_*) is not available in the experimental Rust runtime yet",
        ]
    );
    assert!(load(&[("PSO_SERVICE_NAME", "billing"), ("PSO_DISPATCH_ENABLED", "false")]).is_ok());
    let jwt = [
        ("PSO_SERVICE_NAME", "billing"),
        ("PSO_JWT_ISSUER", "https://idp.test"),
        ("PSO_JWT_AUDIENCE", "pso-api"),
        ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
        ("PSO_JWT_ALGORITHMS", "ES256,ES512"),
    ];
    assert_eq!(problems(&jwt), ["PSO_JWT_ALGORITHMS: ES512 (P-521) is not available in the experimental Rust runtime yet"]);
}

#[test]
fn secret_files() {
    let dir = std::env::temp_dir().join(format!("pso-core-secrets-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("DB_PASSWORD"), "s3cret\n").unwrap();
    let vars = env(&[("PSO_SERVICE_NAME", "billing"), ("PSO_SECRET_FILES", "DB_PASSWORD")]);
    let s = Settings::load(&vars, &dir, None).unwrap();
    assert_eq!(s.database.password.expose(), "s3cret");
    assert_eq!(format!("{:?}", s.database.password), "Secret([REDACTED])", "Debug never shows a secret");
    assert!(!format!("{s:?}").contains("s3cret"), "nor does the Debug form of the settings");

    let vars = env(&[("PSO_SERVICE_NAME", "billing"), ("PSO_SECRET_FILES", "MISSING,bad-name")]);
    let p = Settings::load(&vars, &dir, None).unwrap_err().problems;
    assert_eq!(p.len(), 2);
    assert!(p[0].starts_with("PSO_SECRET_FILES: ") && p[0].ends_with("cannot be read (NotFound)"), "{}", p[0]);
    assert_eq!(p[1], "PSO_SECRET_FILES: \"bad-name\" is not a secret name (letters, digits and _)");
    std::fs::remove_dir_all(&dir).unwrap();
    assert_eq!(format!("{:?}", Secret::default()), "Secret(<empty>)");
}

#[test]
fn prefixes() {
    assert_eq!(normalize_prefix("").unwrap(), "");
    assert_eq!(normalize_prefix("/").unwrap(), "");
    assert_eq!(normalize_prefix("billing").unwrap(), "/billing");
    assert_eq!(normalize_prefix("//billing//v1/").unwrap(), "/billing/v1");
    for bad in ["/Billing", "/a/../b", "/a/./b", "/-a", "/a b", "/a?b"] {
        assert!(normalize_prefix(bad).is_err(), "{bad}");
    }
}

#[test]
fn the_error_lists_every_problem() {
    let err = load(&[("PORT", "0")]).unwrap_err();
    assert_eq!(
        err.to_string(),
        "the configuration is not valid:\n  - PSO_SERVICE_NAME must be the kebab-case service name\n  - PORT must be a whole number between 1 and 65535"
    );
    assert_eq!(load(&[("PSO_SERVICE_NAME", "b"), ("PSO_LOG_LEVEL", "WARNING")]).unwrap().log_level, LogLevel::Warn);
}
