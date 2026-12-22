//! The opt-in checks of a bearer token that already passed local validation: the revocation list (`PSO_JWT_REVOCATION_*`) and RFC 7662
//! introspection (`PSO_JWT_INTROSPECTION_*`). Same variables, defaults, ranges and messages as the other runtimes; a problem names the
//! variable, never a secret value.

use std::net::IpAddr;
use std::path::PathBuf;

use super::upstream::read_secret;
use super::{Reader, Secret, list, truncate};
use crate::address::is_blocked;
use crate::revocation::RevocationList;
use crate::url::{Url, split_host_port};

/// The revocation list file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevocationSettings {
    /// `PSO_JWT_REVOCATION_FILE`, valid at start-up.
    pub file: PathBuf,
    /// `PSO_JWT_REVOCATION_RELOAD_SECONDS`: how often the file is checked for changes (default 5; 1..300).
    pub reload_seconds: u32,
}

/// What a token gets when the introspection endpoint gives no usable answer (`PSO_JWT_INTROSPECTION_ON_FAILURE`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum IntrospectionOnFailure {
    /// Refused with `401` (the default).
    #[default]
    Closed,
    /// Accepted on its local validation alone.
    Open,
}

/// RFC 7662 token introspection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IntrospectionSettings {
    /// `PSO_JWT_INTROSPECTION_URI`.
    pub uri: Url,
    /// `PSO_JWT_INTROSPECTION_CLIENT_ID`.
    pub client_id: String,
    /// `PSO_JWT_INTROSPECTION_CLIENT_SECRET`, or the content of `PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE`.
    pub client_secret: Secret,
    /// The whole request (default 2000; 100..10000).
    pub timeout_ms: u64,
    /// How long an active answer is reused (default 60; 0..3600), never beyond the token's `exp`.
    pub cache_ttl_seconds: u32,
    /// How long an inactive answer is reused (default 300; 0..3600), never beyond the token's `exp`.
    pub negative_cache_ttl_seconds: u32,
    /// The most cached answers (default 10000; 1..100000).
    pub cache_max_entries: usize,
    /// Closed or open.
    pub on_failure: IntrospectionOnFailure,
    /// A private authority of the endpoint.
    pub ca_file: Option<PathBuf>,
    /// `host:port` approvals for an endpoint on a private network.
    pub private_hosts: Vec<String>,
}

/// Reads both checks. `jwt_configured` says whether local validation is configured: neither check works without it.
pub(super) fn read(
    r: &Reader<'_>,
    jwt_configured: bool,
    production: bool,
    p: &mut Vec<String>,
) -> (Option<RevocationSettings>, Option<IntrospectionSettings>) {
    let file = r.get("PSO_JWT_REVOCATION_FILE").map(str::trim).filter(|v| !v.is_empty());
    let reload_seconds = r.int("PSO_JWT_REVOCATION_RELOAD_SECONDS", 5, 1, 300, p);
    let uri = r.get("PSO_JWT_INTROSPECTION_URI").map(str::trim).filter(|v| !v.is_empty());
    if (file.is_some() || uri.is_some()) && !jwt_configured {
        p.push(
            "PSO_JWT_REVOCATION_FILE / PSO_JWT_INTROSPECTION_URI need JWT validation (PSO_JWT_ISSUER, PSO_JWT_AUDIENCE, PSO_JWT_JWKS_URI)"
                .to_owned(),
        );
    }
    let revocation = file.map(|file| {
        if let Err(problem) = RevocationList::read_file(std::path::Path::new(file)) {
            p.push(format!("PSO_JWT_REVOCATION_FILE: {file} {problem}"));
        }
        RevocationSettings { file: PathBuf::from(file), reload_seconds }
    });
    if uri.is_none() {
        for (name, _) in r.env.range("PSO_JWT_INTROSPECTION_".to_owned()..) {
            if !name.starts_with("PSO_JWT_INTROSPECTION_") {
                break;
            }
            if r.get(name).is_some() {
                p.push(format!("{name} has no effect without PSO_JWT_INTROSPECTION_URI"));
            }
        }
    }
    let introspection = uri.and_then(|uri| read_introspection(r, uri, production, p));
    (revocation, introspection)
}

fn read_introspection(r: &Reader<'_>, raw: &str, production: bool, p: &mut Vec<String>) -> Option<IntrospectionSettings> {
    let private_hosts: Vec<String> =
        r.get("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS").map_or_else(Vec::new, list).iter().map(|h| h.to_ascii_lowercase()).collect();
    for h in &private_hosts {
        if !matches!(split_host_port(h), Ok((_, Some(_)))) {
            p.push(format!(
                "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS: \"{}\" is not host:port (the port is required; no wildcards, schemes or paths)",
                truncate(h, 80)
            ));
        }
    }
    let uri = match introspection_uri(raw, &private_hosts, production) {
        Ok(url) => Some(url),
        Err(why) => {
            p.push(format!("PSO_JWT_INTROSPECTION_URI: {why}"));
            None
        }
    };
    let client_id = r.get("PSO_JWT_INTROSPECTION_CLIENT_ID").map_or("", str::trim).to_owned();
    if client_id.is_empty() {
        p.push("PSO_JWT_INTROSPECTION_CLIENT_ID is required when PSO_JWT_INTROSPECTION_URI is set".to_owned());
    }
    let client_secret = read_secret(
        r,
        "PSO_JWT_INTROSPECTION_CLIENT_SECRET",
        "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE",
        "PSO_JWT_INTROSPECTION_CLIENT_SECRET or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE is required when PSO_JWT_INTROSPECTION_URI is set",
        p,
    );
    let modes = [("closed", IntrospectionOnFailure::Closed), ("open", IntrospectionOnFailure::Open)];
    let on_failure = r.choice("PSO_JWT_INTROSPECTION_ON_FAILURE", IntrospectionOnFailure::Closed, &modes, "closed or open", p);
    let ca_file = r.get("PSO_JWT_INTROSPECTION_CA_FILE").map(str::trim).filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(ca) = &ca_file
        && !ca.is_file()
    {
        p.push(format!("PSO_JWT_INTROSPECTION_CA_FILE: {} does not exist", ca.display()));
    }
    let timeout_ms = r.int("PSO_JWT_INTROSPECTION_TIMEOUT_MS", 2000, 100, 10_000, p);
    let cache_ttl_seconds = r.int("PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", 60, 0, 3600, p);
    let negative_cache_ttl_seconds = r.int("PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", 300, 0, 3600, p);
    let cache_max_entries = r.int("PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", 10_000, 1, 100_000, p);
    Some(IntrospectionSettings {
        uri: uri?,
        client_id,
        client_secret,
        timeout_ms,
        cache_ttl_seconds,
        negative_cache_ttl_seconds,
        cache_max_entries,
        on_failure,
        ca_file,
        private_hosts,
    })
}

/// https; plain http only for a loopback host outside production; no credentials; a literal private, link-local, metadata or
/// otherwise blocked address only when its `host:port` is approved.
fn introspection_uri(raw: &str, private_hosts: &[String], production: bool) -> Result<Url, &'static str> {
    let url = Url::parse(raw).map_err(|_| "must be an absolute http(s) URL")?;
    if url.has_credentials {
        return Err("credentials in the URL are not allowed");
    }
    if url.scheme == "http" {
        if !url.is_loopback() {
            return Err("must use https (plain http is accepted only for a loopback host outside production)");
        }
        if production {
            return Err("plain http is refused in production (use https)");
        }
    }
    if let Ok(ip) = url.host.parse::<IpAddr>() {
        let port = url.effective_port();
        let approval = if ip.is_ipv6() { format!("[{}]:{port}", url.host) } else { format!("{}:{port}", url.host) };
        if !ip.is_loopback() && is_blocked(ip) && !private_hosts.contains(&approval) {
            return Err("the host is a private, link-local, metadata or otherwise blocked address (approve it explicitly: \
                        PSO_JWT_INTROSPECTION_PRIVATE_HOSTS = host:port)");
        }
    }
    Ok(url)
}
