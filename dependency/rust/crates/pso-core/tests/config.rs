//! The configuration: defaults, every problem reported together, production rules, secret files, the token checks, and refusal of
//! capabilities the experimental runtime does not have.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::Path;

use pso_core::config::{Environment, IntrospectionOnFailure, LogFormat, LogLevel, Secret, SslMode, normalize_prefix};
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
    // Dispatch is read by pso-dispatch (DispatchSettings), not refused here
    assert!(load(&[("PSO_SERVICE_NAME", "billing"), ("PSO_DISPATCH_ENABLED", "true")]).is_ok());
    let jwt = [
        ("PSO_SERVICE_NAME", "billing"),
        ("PSO_JWT_ISSUER", "https://idp.test"),
        ("PSO_JWT_AUDIENCE", "pso-api"),
        ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
        ("PSO_JWT_ALGORITHMS", "ES256,ES512"),
    ];
    assert_eq!(problems(&jwt), ["PSO_JWT_ALGORITHMS: ES512 (P-521) is not available in the experimental Rust runtime yet"]);
}

const JWT: [(&str, &str); 4] = [
    ("PSO_SERVICE_NAME", "billing"),
    ("PSO_JWT_ISSUER", "https://idp.test"),
    ("PSO_JWT_AUDIENCE", "pso-api"),
    ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
];

fn with_jwt(extra: &[(&'static str, &'static str)]) -> Vec<(&'static str, &'static str)> {
    JWT.iter().chain(extra).copied().collect()
}

#[test]
fn token_checks_need_jwt_validation_and_a_valid_revocation_file() {
    let p = problems(&[("PSO_SERVICE_NAME", "billing"), ("PSO_JWT_REVOCATION_FILE", "/r.json")]);
    assert_eq!(
        p,
        [
            "PSO_JWT_REVOCATION_FILE / PSO_JWT_INTROSPECTION_URI need JWT validation (PSO_JWT_ISSUER, PSO_JWT_AUDIENCE, PSO_JWT_JWKS_URI)",
            "PSO_JWT_REVOCATION_FILE: /r.json cannot be read (NotFound)",
        ]
    );
    let dir = std::env::temp_dir().join(format!("pso-core-revocation-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let good = dir.join("good.json");
    std::fs::write(&good, r#"{"jti":["a"],"subjects":[{"sub":"u","issuedBefore":"2025-12-20T00:00:00Z"}]}"#).unwrap();
    let bad = dir.join("bad.json");
    std::fs::write(&bad, r#"{"jti":["a"],"users":[]}"#).unwrap();
    let good_path: &'static str = Box::leak(good.display().to_string().into_boxed_str());
    let bad_path: &'static str = Box::leak(bad.display().to_string().into_boxed_str());

    let s = load(&with_jwt(&[("PSO_JWT_REVOCATION_FILE", good_path), ("PSO_JWT_REVOCATION_RELOAD_SECONDS", "30")])).unwrap();
    let revocation = s.jwt.unwrap().revocation.unwrap();
    assert_eq!((revocation.file, revocation.reload_seconds), (good.clone(), 30));
    assert_eq!(
        problems(&with_jwt(&[("PSO_JWT_REVOCATION_FILE", bad_path), ("PSO_JWT_REVOCATION_RELOAD_SECONDS", "0")])),
        [
            "PSO_JWT_REVOCATION_RELOAD_SECONDS must be a whole number between 1 and 300".to_owned(),
            format!(
                "PSO_JWT_REVOCATION_FILE: {bad_path} is not a valid revocation list (only the keys \"jti\" and \"subjects\" are allowed)"
            ),
        ]
    );
    let missing = dir.join("missing.json").display().to_string();
    let missing: &'static str = Box::leak(missing.into_boxed_str());
    assert_eq!(
        problems(&with_jwt(&[("PSO_JWT_REVOCATION_FILE", missing)])),
        [format!("PSO_JWT_REVOCATION_FILE: {missing} cannot be read (NotFound)")]
    );
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn introspection_settings_have_the_defaults_and_rules_of_every_runtime() {
    let s = load(&with_jwt(&[
        ("PSO_JWT_INTROSPECTION_URI", "http://127.0.0.1:9100/introspect"),
        ("PSO_JWT_INTROSPECTION_CLIENT_ID", "billing"),
        ("PSO_JWT_INTROSPECTION_CLIENT_SECRET", "s3cr3t-value"),
    ]))
    .unwrap();
    let i = s.jwt.unwrap().introspection.unwrap();
    assert_eq!((i.uri.host.as_str(), i.client_id.as_str(), i.client_secret.expose()), ("127.0.0.1", "billing", "s3cr3t-value"));
    assert_eq!((i.timeout_ms, i.cache_ttl_seconds, i.negative_cache_ttl_seconds, i.cache_max_entries), (2000, 60, 300, 10_000));
    assert_eq!(i.on_failure, IntrospectionOnFailure::Closed);
    assert!(!format!("{i:?}").contains("s3cr3t-value"), "the secret never shows in Debug");

    let p = problems(&with_jwt(&[
        ("PSO_JWT_INTROSPECTION_URI", "http://idp.example/introspect"),
        ("PSO_JWT_INTROSPECTION_CLIENT_SECRET", "s3cr3t-value"),
        ("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", "/run/secrets/x"),
        ("PSO_JWT_INTROSPECTION_ON_FAILURE", "maybe"),
        ("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "50"),
    ]));
    assert_eq!(
        p,
        [
            "PSO_JWT_INTROSPECTION_URI: must use https (plain http is accepted only for a loopback host outside production)",
            "PSO_JWT_INTROSPECTION_CLIENT_ID is required when PSO_JWT_INTROSPECTION_URI is set",
            "PSO_JWT_INTROSPECTION_CLIENT_SECRET and PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE are exclusive: set only one",
            "PSO_JWT_INTROSPECTION_ON_FAILURE must be closed or open",
            "PSO_JWT_INTROSPECTION_TIMEOUT_MS must be a whole number between 100 and 10000",
        ]
    );
    assert!(p.iter().all(|m| !m.contains("s3cr3t-value")), "a problem never shows a secret");

    let p = problems(&with_jwt(&[
        ("PSO_ENV", "production"),
        ("PSO_JWT_INTROSPECTION_URI", "https://10.0.0.5/introspect"),
        ("PSO_JWT_INTROSPECTION_CLIENT_ID", "billing"),
        ("PSO_JWT_INTROSPECTION_CLIENT_SECRET", "x"),
    ]));
    assert_eq!(
        p,
        ["PSO_JWT_INTROSPECTION_URI: the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: \
          PSO_JWT_INTROSPECTION_PRIVATE_HOSTS = host:port)"]
    );
    assert!(
        load(&with_jwt(&[
            ("PSO_JWT_INTROSPECTION_URI", "https://10.0.0.5/introspect"),
            ("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS", "10.0.0.5:443"),
            ("PSO_JWT_INTROSPECTION_CLIENT_ID", "billing"),
            ("PSO_JWT_INTROSPECTION_CLIENT_SECRET", "x"),
            ("PSO_JWT_INTROSPECTION_ON_FAILURE", "OPEN"),
        ]))
        .is_ok_and(|s| s.jwt.unwrap().introspection.unwrap().on_failure == IntrospectionOnFailure::Open)
    );
    assert_eq!(
        problems(&with_jwt(&[("PSO_JWT_INTROSPECTION_CLIENT_ID", "billing")])),
        ["PSO_JWT_INTROSPECTION_CLIENT_ID has no effect without PSO_JWT_INTROSPECTION_URI"]
    );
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
