//! The other services this one calls (`PSO_UPSTREAM_<NAME>`), with their retries, circuit breaker and service credentials, and the
//! service's own client at the identity provider (`PSO_OAUTH_*`). Same variables, defaults and messages as the other runtimes.

use std::collections::BTreeMap;
use std::net::IpAddr;
use std::path::PathBuf;

use super::{Reader, Secret, list, normalize_prefix, truncate};
use crate::address::is_blocked;
use crate::url::{Url, UrlError, is_loopback_host, split_host_port};

/// How an upstream is authenticated (`PSO_UPSTREAM_<NAME>_AUTH`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum UpstreamAuth {
    /// The caller's token, only when the call passes it on (the default).
    #[default]
    None,
    /// A token of the service itself (OAuth 2.0 client credentials, RFC 6749 4.4).
    ClientCredentials,
    /// A token the identity provider issues in exchange for the caller's (RFC 8693).
    TokenExchange,
}

impl UpstreamAuth {
    /// The configuration value.
    pub fn name(self) -> &'static str {
        match self {
            UpstreamAuth::None => "none",
            UpstreamAuth::ClientCredentials => "client-credentials",
            UpstreamAuth::TokenExchange => "token-exchange",
        }
    }
}

/// Outbound retries and the circuit breaker of one upstream (`PSO_UPSTREAM_<NAME>_RETRY_*` and `_CIRCUIT_*`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resilience {
    /// Attempts in all, the first included (1 to 5; 1: no retry).
    pub retry_max_attempts: u32,
    /// The base of the exponential backoff with full jitter.
    pub retry_backoff_ms: u64,
    /// The cap of one backoff delay.
    pub retry_max_backoff_ms: u64,
    /// POST and PATCH are retried only with this and an `Idempotency-Key` header.
    pub retry_non_idempotent: bool,
    /// Whether the circuit breaker is on.
    pub circuit_breaker: bool,
    /// Consecutive failures that open the circuit.
    pub circuit_failure_threshold: u32,
    /// How long the circuit stays open before a probe.
    pub circuit_open_ms: u64,
    /// Concurrent probes when half-open; that many successes close it.
    pub circuit_half_open_probes: u32,
}

impl Default for Resilience {
    fn default() -> Resilience {
        Resilience {
            retry_max_attempts: 2,
            retry_backoff_ms: 100,
            retry_max_backoff_ms: 2000,
            retry_non_idempotent: false,
            circuit_breaker: false,
            circuit_failure_threshold: 5,
            circuit_open_ms: 30_000,
            circuit_half_open_probes: 1,
        }
    }
}

/// Another service of the workspace, called by its name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UpstreamSettings {
    /// The name the code uses (`billing-api` for `PSO_UPSTREAM_BILLING_API`).
    pub name: String,
    /// The host.
    pub host: String,
    /// The port.
    pub port: u16,
    /// TLS (`_TLS`, default true; refused off in production).
    pub tls: bool,
    /// The authority that signed the service's certificate (`_TLS_CA_FILE`; default: the system's).
    pub ca_file: Option<PathBuf>,
    /// This service's client certificate, for mutual TLS (`_TLS_CERT_FILE`).
    pub cert_file: Option<PathBuf>,
    /// Its private key (`_TLS_KEY_FILE`).
    pub key_file: Option<PathBuf>,
    /// The path the service is served under (`_PREFIX`), empty for none.
    pub prefix: String,
    /// The service credentials (`_AUTH`).
    pub auth: UpstreamAuth,
    /// The token request's scope (`_AUTH_SCOPE`).
    pub auth_scope: Option<String>,
    /// The token request's audience (`_AUTH_AUDIENCE`).
    pub auth_audience: Option<String>,
    /// The token request's RFC 8707 resource (`_AUTH_RESOURCE`).
    pub auth_resource: Option<String>,
    /// Retries and the circuit breaker.
    pub resilience: Resilience,
}

/// How the service authenticates to the token endpoint (`PSO_OAUTH_AUTH_METHOD`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OAuthAuthMethod {
    /// HTTP Basic with the client id and secret (the default).
    #[default]
    ClientSecretBasic,
    /// The client id and secret in the form.
    ClientSecretPost,
}

/// The service's own client at the identity provider (`PSO_OAUTH_*`), when an upstream uses service credentials.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OAuthSettings {
    /// The token endpoint.
    pub token_uri: Url,
    /// The client id.
    pub client_id: String,
    /// The client secret (`PSO_OAUTH_CLIENT_SECRET`, or the content of `PSO_OAUTH_CLIENT_SECRET_FILE`).
    pub client_secret: Secret,
    /// How the client authenticates.
    pub auth_method: OAuthAuthMethod,
    /// The whole token request.
    pub timeout_ms: u64,
    /// A cached token is renewed this long before it expires.
    pub refresh_skew_seconds: u64,
    /// The most tokens cached.
    pub cache_max_entries: usize,
    /// A private authority of the token endpoint.
    pub ca_file: Option<PathBuf>,
    /// `host:port` approvals for an endpoint on a private network.
    pub private_hosts: Vec<String>,
}

const MAX_CLIENT_SECRET_BYTES: u64 = 4096;

/// Suffixes of `PSO_UPSTREAM_<NAME>_*` variables that configure an upstream, never an upstream themselves.
const TLS_SUFFIXES: [&str; 5] = ["_TLS", "_PREFIX", "_TLS_CA_FILE", "_TLS_CERT_FILE", "_TLS_KEY_FILE"];
const AUTH_SUFFIXES: [&str; 4] = ["_AUTH", "_AUTH_SCOPE", "_AUTH_AUDIENCE", "_AUTH_RESOURCE"];
const RESILIENCE_SUFFIXES: [&str; 8] = [
    "_RETRY_MAX_ATTEMPTS",
    "_RETRY_BACKOFF_MS",
    "_RETRY_MAX_BACKOFF_MS",
    "_RETRY_NON_IDEMPOTENT",
    "_CIRCUIT_BREAKER",
    "_CIRCUIT_FAILURE_THRESHOLD",
    "_CIRCUIT_OPEN_MS",
    "_CIRCUIT_HALF_OPEN_PROBES",
];

fn is_key(key: &str) -> bool {
    !key.is_empty() && key.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// `PSO_UPSTREAM_<NAME>` and its policy variables, and `PSO_OAUTH_*` when an upstream needs them.
pub(super) fn read(r: &Reader<'_>, production: bool, p: &mut Vec<String>) -> (BTreeMap<String, UpstreamSettings>, Option<OAuthSettings>) {
    let mut upstreams = BTreeMap::new();
    for (name, value) in r.env {
        let Some(key) = name.strip_prefix("PSO_UPSTREAM_") else { continue };
        let policy = TLS_SUFFIXES.iter().chain(&AUTH_SUFFIXES).chain(&RESILIENCE_SUFFIXES).any(|s| key.ends_with(s));
        if !is_key(key) || policy || value.is_empty() {
            continue;
        }
        if let Some(upstream) = read_upstream(r, key, value, production, p) {
            upstreams.insert(upstream.name.clone(), upstream);
        }
    }
    for (name, value) in r.env {
        let Some(key) = name.strip_prefix("PSO_UPSTREAM_") else { continue };
        if value.is_empty() {
            continue;
        }
        for (suffixes, what) in [
            (&RESILIENCE_SUFFIXES[..], "the _RETRY_* and _CIRCUIT_* suffixes are upstream policy variables, not upstream names"),
            (
                &AUTH_SUFFIXES[..],
                "the suffixes _AUTH, _AUTH_SCOPE, _AUTH_AUDIENCE and _AUTH_RESOURCE are upstream policy variables, not upstream names",
            ),
        ] {
            let Some(owner) = suffixes.iter().find_map(|s| key.strip_suffix(s)) else { continue };
            if is_key(owner) && r.get(&format!("PSO_UPSTREAM_{owner}")).is_none() {
                p.push(format!("{name} applies to PSO_UPSTREAM_{owner}, which is not configured ({what})"));
            }
        }
    }
    let with_auth: Vec<&UpstreamSettings> = upstreams.values().filter(|u| u.auth != UpstreamAuth::None).collect();
    let oauth = read_oauth(r, &with_auth, production, p);
    (upstreams, oauth)
}

fn read_upstream(r: &Reader<'_>, key: &str, value: &str, production: bool, p: &mut Vec<String>) -> Option<UpstreamSettings> {
    let var = format!("PSO_UPSTREAM_{key}");
    let host_port = value.trim().rsplit_once(':').and_then(|(host, port)| {
        let host_ok = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-');
        let port = (port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())).then(|| port.parse::<u16>().ok()).flatten();
        port.filter(|n| *n > 0 && host_ok).map(|n| (host.to_owned(), n))
    });
    let Some((host, port)) = host_port else {
        p.push(format!("{var} must be host:port"));
        return None;
    };
    let tls = r.get(&format!("{var}_TLS")).is_none_or(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"));
    if !tls && production {
        p.push(format!("{var}_TLS=false is refused in production (service traffic is always TLS)"));
    }
    let prefix = normalize_prefix(r.get(&format!("{var}_PREFIX")).unwrap_or_default()).unwrap_or_else(|why| {
        p.push(format!("{var}_PREFIX: {why}"));
        String::new()
    });
    let (auth, auth_scope, auth_audience, auth_resource) = read_auth(r, key, &host, tls, p);
    Some(UpstreamSettings {
        name: key.to_ascii_lowercase().replace('_', "-"),
        host,
        port,
        tls,
        ca_file: r.get(&format!("{var}_TLS_CA_FILE")).map(PathBuf::from),
        cert_file: r.get(&format!("{var}_TLS_CERT_FILE")).map(PathBuf::from),
        key_file: r.get(&format!("{var}_TLS_KEY_FILE")).map(PathBuf::from),
        prefix,
        auth,
        auth_scope,
        auth_audience,
        auth_resource,
        resilience: read_resilience(r, key, p),
    })
}

fn read_resilience(r: &Reader<'_>, key: &str, p: &mut Vec<String>) -> Resilience {
    let v = format!("PSO_UPSTREAM_{key}_");
    let backoff = r.int(&format!("{v}RETRY_BACKOFF_MS"), 100, 1, 60_000, p);
    let max_backoff = r.int(&format!("{v}RETRY_MAX_BACKOFF_MS"), 2000, 1, 60_000, p);
    if max_backoff < backoff {
        p.push(format!("{v}RETRY_MAX_BACKOFF_MS must be at least {v}RETRY_BACKOFF_MS ({backoff})"));
    }
    Resilience {
        retry_max_attempts: r.int(&format!("{v}RETRY_MAX_ATTEMPTS"), 2, 1, 5, p),
        retry_backoff_ms: backoff,
        retry_max_backoff_ms: max_backoff,
        retry_non_idempotent: r.strict_flag(&format!("{v}RETRY_NON_IDEMPOTENT"), false, p),
        circuit_breaker: r.strict_flag(&format!("{v}CIRCUIT_BREAKER"), false, p),
        circuit_failure_threshold: r.int(&format!("{v}CIRCUIT_FAILURE_THRESHOLD"), 5, 1, 1000, p),
        circuit_open_ms: r.int(&format!("{v}CIRCUIT_OPEN_MS"), 30_000, 100, 3_600_000, p),
        circuit_half_open_probes: r.int(&format!("{v}CIRCUIT_HALF_OPEN_PROBES"), 1, 1, 100, p),
    }
}

type Auth = (UpstreamAuth, Option<String>, Option<String>, Option<String>);

fn read_auth(r: &Reader<'_>, key: &str, host: &str, tls: bool, p: &mut Vec<String>) -> Auth {
    let var = format!("PSO_UPSTREAM_{key}_AUTH");
    let modes = [
        ("none", UpstreamAuth::None),
        ("client-credentials", UpstreamAuth::ClientCredentials),
        ("token-exchange", UpstreamAuth::TokenExchange),
    ];
    let raw = r.get(&var).map(|v| v.trim().to_ascii_lowercase()).filter(|v| !v.is_empty());
    let mode = match raw {
        None => Some(UpstreamAuth::None),
        Some(text) => modes.iter().find(|(name, _)| *name == text).map(|(_, mode)| *mode),
    };
    if mode.is_none() {
        p.push(format!("{var} must be none, client-credentials or token-exchange"));
    }
    let value = |suffix: &str| r.get(&format!("{var}{suffix}")).map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned);
    let (scope, audience, resource) = (value("_SCOPE"), value("_AUDIENCE"), value("_RESOURCE"));
    let scope_token = |t: &str| !t.is_empty() && t.bytes().all(|b| b == 0x21 || (0x23..=0x5b).contains(&b) || (0x5d..=0x7e).contains(&b));
    if scope.as_deref().is_some_and(|s| !s.split(' ').all(scope_token)) {
        p.push(format!("{var}_SCOPE must be space-separated scope tokens (visible ASCII, no \" or \\)"));
    }
    if audience.as_deref().is_some_and(|a| a.chars().count() > 256 || a.chars().any(char::is_control)) {
        p.push(format!("{var}_AUDIENCE must be 1 to 256 characters without control characters"));
    }
    if let Some(problem) = resource.as_deref().and_then(resource_problem) {
        p.push(format!("{var}_RESOURCE {problem}"));
    }
    if mode == Some(UpstreamAuth::None) {
        for (suffix, value) in [("_SCOPE", &scope), ("_AUDIENCE", &audience), ("_RESOURCE", &resource)] {
            if value.is_some() {
                p.push(format!("{var}{suffix} has no effect without {var}"));
            }
        }
    }
    if let Some(m) = mode.filter(|m| *m != UpstreamAuth::None && !tls && !is_loopback_host(host)) {
        p.push(format!(
            "{var}={} needs TLS to {host}: a service token never travels in clear text between hosts (PSO_UPSTREAM_{key}_TLS=false is \
             accepted with service credentials only for a loopback host)",
            m.name()
        ));
    }
    (mode.unwrap_or_default(), scope, audience, resource)
}

/// RFC 8707: an absolute URI without a fragment.
fn resource_problem(resource: &str) -> Option<&'static str> {
    let scheme = resource.split_once(':').map_or("", |(s, _)| s);
    let scheme_ok = scheme.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
        && scheme.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'.' || b == b'-');
    if !scheme_ok || resource.len() <= scheme.len() + 1 || resource.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        Some("must be an absolute URI (RFC 8707)")
    } else if resource.contains('#') {
        Some("must not contain a fragment (RFC 8707)")
    } else {
        None
    }
}

fn read_oauth(r: &Reader<'_>, with_auth: &[&UpstreamSettings], production: bool, p: &mut Vec<String>) -> Option<OAuthSettings> {
    let uri = r.get("PSO_OAUTH_TOKEN_URI").map(str::trim).filter(|v| !v.is_empty());
    let cache_max_entries = r.int("PSO_OAUTH_CACHE_MAX_ENTRIES", 1000, 1, 100_000, p);
    if uri.is_none() && with_auth.is_empty() {
        return None;
    }
    if uri.is_none() {
        for u in with_auth {
            let key = u.name.to_ascii_uppercase().replace('-', "_");
            p.push(format!(
                "PSO_UPSTREAM_{key}_AUTH={}: {} uses service credentials but PSO_OAUTH_TOKEN_URI is not configured",
                u.auth.name(),
                u.name
            ));
        }
    }
    let private_hosts: Vec<String> =
        r.get("PSO_OAUTH_PRIVATE_HOSTS").map_or_else(Vec::new, list).iter().map(|h| h.to_ascii_lowercase()).collect();
    for h in &private_hosts {
        if !matches!(split_host_port(h), Ok((_, Some(_)))) {
            p.push(format!(
                "PSO_OAUTH_PRIVATE_HOSTS: \"{}\" is not host:port (the port is required; no wildcards, schemes or paths)",
                truncate(h, 80)
            ));
        }
    }
    let token_uri = uri.and_then(|raw| match token_uri(raw, &private_hosts, production) {
        Ok(url) => Some(url),
        Err(why) => {
            p.push(format!("PSO_OAUTH_TOKEN_URI: {why}"));
            None
        }
    });
    let client_id = r.get("PSO_OAUTH_CLIENT_ID").map_or("", str::trim).to_owned();
    if client_id.is_empty() {
        p.push("PSO_OAUTH_CLIENT_ID is required for service credentials".to_owned());
    } else if client_id.chars().count() > 256 || client_id.chars().any(char::is_control) {
        p.push("PSO_OAUTH_CLIENT_ID must be 1 to 256 characters without control characters".to_owned());
    }
    let client_secret = read_secret(
        r,
        "PSO_OAUTH_CLIENT_SECRET",
        "PSO_OAUTH_CLIENT_SECRET_FILE",
        "PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required for service credentials",
        p,
    );
    let methods = [("client_secret_basic", OAuthAuthMethod::ClientSecretBasic), ("client_secret_post", OAuthAuthMethod::ClientSecretPost)];
    let auth_method =
        r.choice("PSO_OAUTH_AUTH_METHOD", OAuthAuthMethod::ClientSecretBasic, &methods, "client_secret_basic or client_secret_post", p);
    let timeout_ms = r.int("PSO_OAUTH_TIMEOUT_MS", 3000, 100, 30_000, p);
    let refresh_skew_seconds = r.int("PSO_OAUTH_REFRESH_SKEW_SECONDS", 30, 0, 300, p);
    Some(OAuthSettings {
        token_uri: token_uri?,
        client_id,
        client_secret,
        auth_method,
        timeout_ms,
        refresh_skew_seconds,
        cache_max_entries,
        ca_file: r.get("PSO_OAUTH_CA_FILE").map(str::trim).filter(|v| !v.is_empty()).map(PathBuf::from),
        private_hosts,
    })
}

/// Absolute, no credentials, no fragment; https, or http to a loopback host outside production; a literal private, link-local, metadata
/// or otherwise blocked address only with https and an approved `host:port`.
fn token_uri(raw: &str, private_hosts: &[String], production: bool) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|e| match e {
        UrlError::InvalidCharacter | UrlError::InvalidPort => "not a valid URL",
        UrlError::NotAbsolute | UrlError::UnsupportedScheme | UrlError::InvalidHost => "must be an absolute http(s) URL",
    })?;
    if url.has_credentials {
        return Err("credentials in the URL are not allowed (use the client id and the client secret)");
    }
    if raw.contains('#') {
        return Err("a fragment is not allowed");
    }
    if url.scheme == "http" {
        if !url.is_loopback() {
            return Err("the token endpoint must use https");
        }
        if production {
            return Err("http to loopback is a development-only exception and is disabled in production");
        }
    }
    if let Ok(ip) = url.host.parse::<IpAddr>() {
        let port = url.port.unwrap_or(443);
        let approval = if ip.is_ipv6() { format!("[{}]:{port}", url.host) } else { format!("{}:{port}", url.host) };
        if !ip.is_loopback() && is_blocked(ip) && !(url.scheme == "https" && private_hosts.contains(&approval)) {
            return Err("the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: \
                        PSO_OAUTH_PRIVATE_HOSTS = host:port)");
        }
    }
    Ok(url)
}

/// A client secret given inline (`inline_var`) or as a file (`file_var`, at most 4 KiB, trimmed): exactly one of the two.
pub(super) fn read_secret(r: &Reader<'_>, inline_var: &str, file_var: &str, missing: &str, p: &mut Vec<String>) -> Secret {
    let inline = r.get(inline_var).unwrap_or_default();
    let file = r.get(file_var).map_or("", str::trim);
    let var = file_var;
    if !inline.is_empty() && !file.is_empty() {
        p.push(format!("{inline_var} and {file_var} are exclusive: set only one"));
        return Secret::default();
    }
    if file.is_empty() {
        if inline.trim().is_empty() {
            p.push(missing.to_owned());
        }
        return Secret::new(inline.trim());
    }
    let path = std::path::Path::new(file);
    let problem = match std::fs::metadata(path) {
        Err(_) => Some("does not exist".to_owned()),
        Ok(meta) if !meta.is_file() => Some("is not a regular file".to_owned()),
        Ok(meta) if meta.len() > MAX_CLIENT_SECRET_BYTES => Some("is larger than 4 KiB".to_owned()),
        Ok(_) => match std::fs::read(path).map(String::from_utf8) {
            Ok(Ok(text)) if text.trim().is_empty() => Some("is empty".to_owned()),
            Ok(Ok(text)) => return Secret::new(text.trim()),
            Ok(Err(_)) => Some("cannot be read (UnicodeDecodeError)".to_owned()),
            Err(e) => Some(format!("cannot be read ({:?})", e.kind())),
        },
    };
    if let Some(why) = problem {
        p.push(format!("{var}: {file} {why}"));
    }
    Secret::default()
}
