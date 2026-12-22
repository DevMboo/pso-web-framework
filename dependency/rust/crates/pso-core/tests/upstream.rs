//! `PSO_UPSTREAM_<NAME>` and `PSO_OAUTH_*`: the variables, defaults and messages of the other runtimes.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::path::Path;

use pso_core::config::{OAuthAuthMethod, Resilience, UpstreamAuth};
use pso_core::{ConfigError, Settings};

fn load(pairs: &[(&str, &str)]) -> Result<Settings, ConfigError> {
    let mut env: BTreeMap<String, String> = pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    env.insert("PSO_SERVICE_NAME".to_owned(), "orders".to_owned());
    Settings::load(&env, Path::new("does-not-exist"), None)
}

fn problems(pairs: &[(&str, &str)]) -> Vec<String> {
    load(pairs).unwrap_err().problems
}

#[test]
fn an_upstream_is_named_after_its_variable_with_the_defaults_of_every_runtime() {
    let s = load(&[
        ("PSO_UPSTREAM_BILLING_API", "billing:8443"),
        ("PSO_UPSTREAM_BILLING_API_TLS_CA_FILE", "/certs/ca.pem"),
        ("PSO_UPSTREAM_BILLING_API_TLS_CERT_FILE", "/certs/orders.pem"),
        ("PSO_UPSTREAM_BILLING_API_TLS_KEY_FILE", "/certs/orders.key"),
        ("PSO_UPSTREAM_BILLING_API_PREFIX", "billing/"),
        ("PSO_UPSTREAM_CATALOG", "127.0.0.1:8081"),
        ("PSO_UPSTREAM_CATALOG_TLS", "false"),
    ])
    .unwrap();
    assert_eq!(s.upstreams.keys().collect::<Vec<_>>(), ["billing-api", "catalog"]);
    let billing = &s.upstreams["billing-api"];
    assert_eq!((billing.host.as_str(), billing.port, billing.tls, billing.prefix.as_str()), ("billing", 8443, true, "/billing"));
    assert_eq!(billing.cert_file.as_deref(), Some(Path::new("/certs/orders.pem")));
    assert_eq!(billing.auth, UpstreamAuth::None);
    assert_eq!(billing.resilience, Resilience::default());
    assert_eq!((billing.resilience.retry_max_attempts, billing.resilience.circuit_breaker), (2, false));
    assert!(!s.upstreams["catalog"].tls);
    assert!(s.oauth.is_none());
}

#[test]
fn malformed_upstreams_are_reported_by_variable() {
    let p = problems(&[
        ("PSO_UPSTREAM_A", "https://billing:8443"),
        ("PSO_UPSTREAM_B", "billing"),
        ("PSO_UPSTREAM_C", "billing:0"),
        ("PSO_UPSTREAM_D", "d:80"),
        ("PSO_UPSTREAM_D_PREFIX", "../x"),
    ]);
    assert_eq!(
        p,
        [
            "PSO_UPSTREAM_A must be host:port",
            "PSO_UPSTREAM_B must be host:port",
            "PSO_UPSTREAM_C must be host:port",
            "PSO_UPSTREAM_D_PREFIX: invalid prefix \"../x\" (lower-case letters, digits and . _ ~ - separated by /)",
        ]
    );
}

#[test]
fn plain_http_between_services_is_refused_in_production() {
    let p = problems(&[("PSO_ENV", "production"), ("PSO_UPSTREAM_CATALOG", "catalog:8081"), ("PSO_UPSTREAM_CATALOG_TLS", "false")]);
    assert!(p.contains(&"PSO_UPSTREAM_CATALOG_TLS=false is refused in production (service traffic is always TLS)".to_owned()), "{p:?}");
}

#[test]
fn retries_and_the_circuit_breaker_are_read_and_bounded() {
    let s = load(&[
        ("PSO_UPSTREAM_BILLING", "billing:8443"),
        ("PSO_UPSTREAM_BILLING_RETRY_MAX_ATTEMPTS", "4"),
        ("PSO_UPSTREAM_BILLING_RETRY_BACKOFF_MS", "50"),
        ("PSO_UPSTREAM_BILLING_RETRY_MAX_BACKOFF_MS", "800"),
        ("PSO_UPSTREAM_BILLING_RETRY_NON_IDEMPOTENT", "TRUE"),
        ("PSO_UPSTREAM_BILLING_CIRCUIT_BREAKER", "true"),
        ("PSO_UPSTREAM_BILLING_CIRCUIT_FAILURE_THRESHOLD", "3"),
        ("PSO_UPSTREAM_BILLING_CIRCUIT_OPEN_MS", "1000"),
        ("PSO_UPSTREAM_BILLING_CIRCUIT_HALF_OPEN_PROBES", "2"),
    ])
    .unwrap();
    let r = &s.upstreams["billing"].resilience;
    assert_eq!((r.retry_max_attempts, r.retry_backoff_ms, r.retry_max_backoff_ms, r.retry_non_idempotent), (4, 50, 800, true));
    assert_eq!((r.circuit_breaker, r.circuit_failure_threshold, r.circuit_open_ms, r.circuit_half_open_probes), (true, 3, 1000, 2));
    let p = problems(&[
        ("PSO_UPSTREAM_BILLING", "billing:8443"),
        ("PSO_UPSTREAM_BILLING_RETRY_MAX_ATTEMPTS", "6"),
        ("PSO_UPSTREAM_BILLING_RETRY_BACKOFF_MS", "500"),
        ("PSO_UPSTREAM_BILLING_RETRY_MAX_BACKOFF_MS", "100"),
        ("PSO_UPSTREAM_BILLING_CIRCUIT_BREAKER", "yes"),
        ("PSO_UPSTREAM_SHIPPING_CIRCUIT_BREAKER", "true"),
    ]);
    assert_eq!(
        p,
        [
            "PSO_UPSTREAM_BILLING_RETRY_MAX_BACKOFF_MS must be at least PSO_UPSTREAM_BILLING_RETRY_BACKOFF_MS (500)",
            "PSO_UPSTREAM_BILLING_RETRY_MAX_ATTEMPTS must be a whole number between 1 and 5",
            "PSO_UPSTREAM_BILLING_CIRCUIT_BREAKER must be true or false",
            "PSO_UPSTREAM_SHIPPING_CIRCUIT_BREAKER applies to PSO_UPSTREAM_SHIPPING, which is not configured (the _RETRY_* and _CIRCUIT_* \
             suffixes are upstream policy variables, not upstream names)",
        ]
    );
}

const OAUTH: [(&str, &str); 3] =
    [("PSO_OAUTH_TOKEN_URI", "https://idp.test/oauth/token"), ("PSO_OAUTH_CLIENT_ID", "orders"), ("PSO_OAUTH_CLIENT_SECRET", "s3cret")];

#[test]
fn service_credentials_need_the_token_endpoint_and_the_client() {
    let mut pairs = vec![
        ("PSO_UPSTREAM_BILLING", "billing:8443"),
        ("PSO_UPSTREAM_BILLING_AUTH", "Client-Credentials"),
        ("PSO_UPSTREAM_BILLING_AUTH_SCOPE", "billing:read billing:write"),
        ("PSO_UPSTREAM_BILLING_AUTH_AUDIENCE", "billing-api"),
        ("PSO_UPSTREAM_BILLING_AUTH_RESOURCE", "https://billing.test/"),
    ];
    pairs.extend(OAUTH);
    let s = load(&pairs).unwrap();
    let billing = &s.upstreams["billing"];
    assert_eq!(billing.auth, UpstreamAuth::ClientCredentials);
    assert_eq!(billing.auth_scope.as_deref(), Some("billing:read billing:write"));
    let oauth = s.oauth.unwrap();
    assert_eq!((oauth.client_id.as_str(), oauth.client_secret.expose()), ("orders", "s3cret"));
    assert_eq!(
        (oauth.auth_method, oauth.timeout_ms, oauth.refresh_skew_seconds, oauth.cache_max_entries),
        (OAuthAuthMethod::ClientSecretBasic, 3000, 30, 1000)
    );
    assert!(!format!("{oauth:?}").contains("s3cret"), "the secret never shows");

    let p = problems(&[("PSO_UPSTREAM_BILLING", "billing:8443"), ("PSO_UPSTREAM_BILLING_AUTH", "token-exchange")]);
    assert_eq!(
        p,
        [
            "PSO_UPSTREAM_BILLING_AUTH=token-exchange: billing uses service credentials but PSO_OAUTH_TOKEN_URI is not configured",
            "PSO_OAUTH_CLIENT_ID is required for service credentials",
            "PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required for service credentials",
        ]
    );
}

#[test]
fn upstream_credential_policies_are_checked() {
    let mut pairs = vec![
        ("PSO_UPSTREAM_A", "a:80"),
        ("PSO_UPSTREAM_A_AUTH", "basic"),
        ("PSO_UPSTREAM_B", "b:80"),
        ("PSO_UPSTREAM_B_AUTH_SCOPE", "x\"y"),
        ("PSO_UPSTREAM_C", "c:80"),
        ("PSO_UPSTREAM_C_TLS", "false"),
        ("PSO_UPSTREAM_C_AUTH", "client-credentials"),
        ("PSO_UPSTREAM_C_AUTH_RESOURCE", "https://c.test/#x"),
        ("PSO_UPSTREAM_D_AUTH", "client-credentials"),
    ];
    pairs.extend(OAUTH);
    assert_eq!(
        problems(&pairs),
        [
            "PSO_UPSTREAM_A_AUTH must be none, client-credentials or token-exchange",
            "PSO_UPSTREAM_B_AUTH_SCOPE must be space-separated scope tokens (visible ASCII, no \" or \\)",
            "PSO_UPSTREAM_B_AUTH_SCOPE has no effect without PSO_UPSTREAM_B_AUTH",
            "PSO_UPSTREAM_C_AUTH_RESOURCE must not contain a fragment (RFC 8707)",
            "PSO_UPSTREAM_C_AUTH=client-credentials needs TLS to c: a service token never travels in clear text between hosts \
             (PSO_UPSTREAM_C_TLS=false is accepted with service credentials only for a loopback host)",
            "PSO_UPSTREAM_D_AUTH applies to PSO_UPSTREAM_D, which is not configured (the suffixes _AUTH, _AUTH_SCOPE, _AUTH_AUDIENCE and \
             _AUTH_RESOURCE are upstream policy variables, not upstream names)",
        ]
    );
    // a loopback host may receive a service token over plain http (development)
    let mut local =
        vec![("PSO_UPSTREAM_C", "127.0.0.1:8081"), ("PSO_UPSTREAM_C_TLS", "false"), ("PSO_UPSTREAM_C_AUTH", "client-credentials")];
    local.extend(OAUTH);
    assert!(load(&local).is_ok());
}

#[test]
fn the_token_endpoint_follows_the_address_policy() {
    let with = |uri: &'static str, extra: &[(&'static str, &'static str)]| {
        let mut pairs = vec![("PSO_OAUTH_TOKEN_URI", uri), ("PSO_OAUTH_CLIENT_ID", "orders"), ("PSO_OAUTH_CLIENT_SECRET", "s")];
        pairs.extend_from_slice(extra);
        load(&pairs).err().map(|e| e.problems)
    };
    let one = |uri: &'static str| with(uri, &[]).map(|p| p.join("|"));
    assert_eq!(one("http://idp.test/token").as_deref(), Some("PSO_OAUTH_TOKEN_URI: the token endpoint must use https"));
    assert_eq!(one("http://127.0.0.1:9000/token"), None, "loopback over http in development");
    assert_eq!(
        with("http://localhost:9000/token", &[("PSO_ENV", "production")]).unwrap().last().map(String::as_str),
        Some("PSO_OAUTH_TOKEN_URI: http to loopback is a development-only exception and is disabled in production")
    );
    assert_eq!(
        one("https://u:p@idp.test/token").as_deref(),
        Some("PSO_OAUTH_TOKEN_URI: credentials in the URL are not allowed (use the client id and the client secret)")
    );
    assert_eq!(one("https://idp.test/token#f").as_deref(), Some("PSO_OAUTH_TOKEN_URI: a fragment is not allowed"));
    let blocked = "PSO_OAUTH_TOKEN_URI: the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: \
                   PSO_OAUTH_PRIVATE_HOSTS = host:port)";
    assert_eq!(one("https://10.0.0.5/token").as_deref(), Some(blocked));
    assert_eq!(one("https://169.254.169.254/token").as_deref(), Some(blocked));
    assert_eq!(with("https://10.0.0.5/token", &[("PSO_OAUTH_PRIVATE_HOSTS", "10.0.0.5:443")]), None);
    assert_eq!(
        with("https://idp.test/token", &[("PSO_OAUTH_PRIVATE_HOSTS", "10.0.0.5"), ("PSO_OAUTH_AUTH_METHOD", "private_key_jwt")]).unwrap(),
        [
            "PSO_OAUTH_PRIVATE_HOSTS: \"10.0.0.5\" is not host:port (the port is required; no wildcards, schemes or paths)",
            "PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post",
        ]
    );
}

#[test]
fn the_client_secret_comes_from_one_place() {
    let dir = std::env::temp_dir().join(format!("pso-oauth-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("secret");
    std::fs::write(&file, "  from-file\n").unwrap();
    let path = file.to_str().unwrap();
    let base = [("PSO_OAUTH_TOKEN_URI", "https://idp.test/token"), ("PSO_OAUTH_CLIENT_ID", "orders")];
    let mut pairs = base.to_vec();
    pairs.push(("PSO_OAUTH_CLIENT_SECRET_FILE", path));
    assert_eq!(load(&pairs).unwrap().oauth.unwrap().client_secret.expose(), "from-file");
    pairs.push(("PSO_OAUTH_CLIENT_SECRET", "inline"));
    assert_eq!(problems(&pairs), ["PSO_OAUTH_CLIENT_SECRET and PSO_OAUTH_CLIENT_SECRET_FILE are exclusive: set only one"]);
    std::fs::write(&file, " \n").unwrap();
    let mut empty = base.to_vec();
    empty.push(("PSO_OAUTH_CLIENT_SECRET_FILE", path));
    assert_eq!(problems(&empty), [format!("PSO_OAUTH_CLIENT_SECRET_FILE: {path} is empty")]);
    std::fs::write(&file, "x".repeat(4097)).unwrap();
    assert_eq!(problems(&empty), [format!("PSO_OAUTH_CLIENT_SECRET_FILE: {path} is larger than 4 KiB")]);
    std::fs::remove_dir_all(&dir).unwrap();
}
