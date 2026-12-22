//! The service configuration, read from the neutral environment the PSO infrastructure engine provides: the same variables, the same
//! defaults and the same messages as the other runtimes (`PSO_SERVICE_NAME`, `PSO_JWT_*`, `PSO_DB_*`, ...).
//!
//! Every problem is collected and reported together when the service starts; a value is never printed, only the variable's name. Secrets
//! never come from a file in the image: `PSO_SECRET_FILES=DB_PASSWORD` reads `/run/secrets/DB_PASSWORD` into the variable `DB_PASSWORD`.
//!
//! Capabilities that the experimental Rust runtime does not have yet (revocation, introspection) are refused when they are configured,
//! never ignored.

use std::collections::BTreeMap;
use std::fmt;
use std::path::{Path, PathBuf};

use crate::url::{Url, split_host_port};

mod telemetry;
mod upstream;

pub use telemetry::{OtlpProtocol, TelemetrySettings};
pub use upstream::{OAuthAuthMethod, OAuthSettings, Resilience, UpstreamAuth, UpstreamSettings};

/// The directory of mounted secret files.
pub const SECRETS_DIR: &str = "/run/secrets";

/// The asymmetric algorithms a token may be signed with.
pub const ASYMMETRIC: [&str; 9] = ["ES256", "ES384", "ES512", "PS256", "PS384", "PS512", "RS256", "RS384", "RS512"];

/// A secret value: its `Debug` form never shows it, so it cannot leak through a log of the settings.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    /// Wraps a secret value.
    pub fn new(value: impl Into<String>) -> Secret {
        Secret(value.into())
    }

    /// The value, for the one place that needs it (a connection handshake).
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// Whether no value was given.
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(if self.0.is_empty() { "Secret(<empty>)" } else { "Secret([REDACTED])" })
    }
}

/// `development` (the default) or `production`, where unsafe settings are refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Environment {
    /// Local development and tests.
    Development,
    /// A deployed service.
    Production,
}

/// Inbound TLS.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TlsSettings {
    /// The certificate chain (PEM).
    pub cert_file: Option<PathBuf>,
    /// The private key (PEM).
    pub key_file: Option<PathBuf>,
    /// The authority of accepted client certificates.
    pub client_ca_file: Option<PathBuf>,
    /// Whether a client certificate is required (mutual TLS).
    pub require_client_certificate: bool,
}

impl TlsSettings {
    /// Whether the service listens with TLS.
    pub fn enabled(&self) -> bool {
        self.cert_file.is_some()
    }
}

/// Bearer token validation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JwtSettings {
    /// The exact `iss` every token must carry.
    pub issuer: String,
    /// The `aud` every token must include.
    pub audience: String,
    /// Where the signing keys come from.
    pub jwks_uri: Url,
    /// The accepted algorithms (asymmetric only).
    pub algorithms: Vec<String>,
    /// A private authority of the identity provider.
    pub ca_file: Option<PathBuf>,
    /// `host:port` approvals for a JWKS endpoint on a private network.
    pub private_hosts: Vec<String>,
    /// The dotted claim path of the roles.
    pub roles_claim: String,
    /// The tolerance on `exp` and `nbf`.
    pub clock_skew_seconds: u32,
}

/// `PSO_DB_SSLMODE`: how the PostgreSQL connection uses TLS.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SslMode {
    /// Never TLS.
    Disable,
    /// TLS when the server offers it, without verifying it.
    Prefer,
    /// TLS always, without verifying the certificate.
    Require,
    /// TLS with a verified certificate chain.
    VerifyCa,
    /// TLS with a verified chain and host name.
    VerifyFull,
}

/// The PostgreSQL connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DatabaseSettings {
    /// The host.
    pub host: String,
    /// The port.
    pub port: u16,
    /// The database name (default: the service name with `_` for `-`).
    pub name: String,
    /// The user.
    pub user: String,
    /// The password (`PSO_DB_PASSWORD`, usually a mounted secret).
    pub password: Secret,
    /// TLS use.
    pub ssl_mode: SslMode,
    /// The most connections the pool opens.
    pub pool_size: u32,
}

/// The token bucket of each client.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RateLimitSettings {
    /// Whether requests are limited.
    pub enabled: bool,
    /// Requests per window.
    pub limit: u32,
    /// The window, in seconds.
    pub window_seconds: u32,
    /// Extra requests a client may make at once.
    pub burst: u32,
    /// Proxies whose `X-Forwarded-For` is believed.
    pub trusted_proxies: Vec<String>,
}

/// How log lines are written.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogFormat {
    /// One JSON object per line.
    Json,
    /// Plain text for a terminal.
    Text,
}

/// The lowest level written.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum LogLevel {
    /// Diagnostics.
    Debug,
    /// Normal operation.
    Info,
    /// Something unexpected that the service handled.
    Warn,
    /// A failure.
    Error,
}

impl LogLevel {
    /// The name written in log lines.
    pub fn name(self) -> &'static str {
        match self {
            LogLevel::Debug => "debug",
            LogLevel::Info => "info",
            LogLevel::Warn => "warn",
            LogLevel::Error => "error",
        }
    }
}

/// The whole configuration of a service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settings {
    /// The kebab-case service name.
    pub service: String,
    /// Development or production.
    pub environment: Environment,
    /// The listening address.
    pub host: String,
    /// The listening port.
    pub port: u16,
    /// The endpoint prefix the service applies itself (`/billing`), empty for none.
    pub prefix: String,
    /// Inbound TLS.
    pub tls: TlsSettings,
    /// Bearer token validation, when configured.
    pub jwt: Option<JwtSettings>,
    /// The database.
    pub database: DatabaseSettings,
    /// Rate limiting.
    pub rate_limit: RateLimitSettings,
    /// The lowest log level written.
    pub log_level: LogLevel,
    /// The log line format.
    pub log_format: LogFormat,
    /// The correlation id header.
    pub correlation_header: String,
    /// The largest request body accepted.
    pub max_body_bytes: usize,
    /// Origins allowed by CORS.
    pub cors_origins: Vec<String>,
    /// The other services this one calls, by name (`PSO_UPSTREAM_<NAME>`).
    pub upstreams: BTreeMap<String, UpstreamSettings>,
    /// The service's own client at the identity provider (`PSO_OAUTH_*`), when an upstream uses service credentials.
    pub oauth: Option<OAuthSettings>,
    /// Trace and log export over OTLP (`OTEL_*`, `PSO_OTEL_*`).
    pub telemetry: TelemetrySettings,
}

impl Settings {
    /// Whether this is a production service.
    pub fn production(&self) -> bool {
        self.environment == Environment::Production
    }

    /// Reads the process environment and the mounted secret files.
    ///
    /// # Errors
    /// A [`ConfigError`] listing every problem.
    pub fn from_env(default_service: Option<&str>) -> Result<Settings, ConfigError> {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        Settings::load(&env, Path::new(SECRETS_DIR), default_service)
    }

    /// Reads `env` and the secret files under `secrets_dir`.
    ///
    /// # Errors
    /// A [`ConfigError`] listing every problem.
    pub fn load(env: &BTreeMap<String, String>, secrets_dir: &Path, default_service: Option<&str>) -> Result<Settings, ConfigError> {
        let mut problems = Vec::new();
        let mut e = env.clone();
        for (name, value) in read_secret_files(env, secrets_dir, &mut problems) {
            if e.get(&name).is_none_or(String::is_empty) {
                e.insert(name, value);
            }
        }
        let r = Reader { env: &e };
        let p = &mut problems;

        let service = r.get("PSO_SERVICE_NAME").or(default_service).unwrap_or_default().to_owned();
        if !is_kebab(&service) {
            p.push("PSO_SERVICE_NAME must be the kebab-case service name".to_owned());
        }
        let environments = [("development", Environment::Development), ("production", Environment::Production)];
        let environment = r.choice("PSO_ENV", Environment::Development, &environments, "development or production", p);
        let production = environment == Environment::Production;
        let port = r.int("PORT", 8080, 1, 65535, p);
        let prefix = match normalize_prefix(r.get("PSO_SERVICE_PREFIX").unwrap_or_default()) {
            Ok(prefix) => prefix,
            Err(why) => {
                p.push(format!("PSO_SERVICE_PREFIX: {why}"));
                String::new()
            }
        };

        let tls = read_tls(&r, p);
        let jwt = read_jwt(&r, production, p);
        read_unsupported(&r, p);
        let (upstreams, oauth) = upstream::read(&r, production, p);
        let telemetry = telemetry::read(&r, &service, production, p);

        let database = read_database(&r, &service, p);
        let rate_limit = RateLimitSettings {
            enabled: r.flag("PSO_RATE_LIMIT_ENABLED", true, p),
            limit: r.int("PSO_RATE_LIMIT_LIMIT", 600, 1, 1_000_000, p),
            window_seconds: r.int("PSO_RATE_LIMIT_WINDOW_SECONDS", 60, 1, 86_400, p),
            burst: r.int("PSO_RATE_LIMIT_BURST", 100, 0, 1_000_000, p),
            trusted_proxies: r.list("PSO_RATE_LIMIT_TRUSTED_PROXIES"),
        };
        let (log_level, log_format) = read_logging(&r, p);
        let cors_origins = r.list("PSO_CORS_ALLOWED_ORIGINS");
        if cors_origins.iter().any(|o| o == "*") {
            p.push("PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted; list the origins".to_owned());
        }
        let correlation_header = r.get("PSO_CORRELATION_HEADER").unwrap_or("X-Correlation-ID").to_owned();
        if !is_token(&correlation_header) {
            p.push("PSO_CORRELATION_HEADER must be a header name".to_owned());
        }
        let max_body_bytes: u32 = r.int("PSO_HTTP_MAX_BODY_BYTES", 1_048_576, 1, 1_073_741_824, p);

        if !problems.is_empty() {
            return Err(ConfigError { problems });
        }
        Ok(Settings {
            service,
            environment,
            host: r.get("HOST").unwrap_or("0.0.0.0").to_owned(),
            port,
            prefix,
            tls,
            jwt,
            database,
            rate_limit,
            log_level,
            log_format,
            correlation_header,
            max_body_bytes: usize::try_from(max_body_bytes).unwrap_or(usize::MAX),
            cors_origins,
            upstreams,
            oauth,
            telemetry,
        })
    }
}

fn read_tls(r: &Reader<'_>, p: &mut Vec<String>) -> TlsSettings {
    let tls = TlsSettings {
        cert_file: r.get("PSO_TLS_CERT_FILE").map(PathBuf::from),
        key_file: r.get("PSO_TLS_KEY_FILE").map(PathBuf::from),
        client_ca_file: r.get("PSO_TLS_CLIENT_CA_FILE").map(PathBuf::from),
        require_client_certificate: matches!(
            r.get("PSO_TLS_CLIENT_AUTH").map(str::to_ascii_lowercase).as_deref(),
            Some("require" | "need" | "required")
        ),
    };
    if tls.cert_file.is_some() != tls.key_file.is_some() {
        p.push("PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together".to_owned());
    }
    if tls.require_client_certificate && tls.client_ca_file.is_none() {
        p.push("PSO_TLS_CLIENT_AUTH=require needs PSO_TLS_CLIENT_CA_FILE (the authority of the accepted client certificates)".to_owned());
    }
    tls
}

fn read_database(r: &Reader<'_>, service: &str, p: &mut Vec<String>) -> DatabaseSettings {
    const MODES: [(&str, SslMode); 5] = [
        ("disable", SslMode::Disable),
        ("prefer", SslMode::Prefer),
        ("require", SslMode::Require),
        ("verify-ca", SslMode::VerifyCa),
        ("verify-full", SslMode::VerifyFull),
    ];
    DatabaseSettings {
        host: r.get("PSO_DB_HOST").unwrap_or("localhost").to_owned(),
        port: r.int("PSO_DB_PORT", 5432, 1, 65535, p),
        name: r.get("PSO_DB_NAME").map_or_else(|| service.replace('-', "_"), str::to_owned),
        user: r.get("PSO_DB_USER").unwrap_or_default().to_owned(),
        password: Secret::new(r.get("PSO_DB_PASSWORD").or_else(|| r.get("DB_PASSWORD")).unwrap_or_default()),
        ssl_mode: r.choice("PSO_DB_SSLMODE", SslMode::Prefer, &MODES, "disable, prefer, require, verify-ca or verify-full", p),
        pool_size: r.int("PSO_DB_POOL_SIZE", 10, 1, 1000, p),
    }
}

fn read_logging(r: &Reader<'_>, p: &mut Vec<String>) -> (LogLevel, LogFormat) {
    const LEVELS: [(&str, LogLevel); 5] = [
        ("debug", LogLevel::Debug),
        ("info", LogLevel::Info),
        ("warn", LogLevel::Warn),
        ("warning", LogLevel::Warn),
        ("error", LogLevel::Error),
    ];
    const FORMATS: [(&str, LogFormat); 2] = [("json", LogFormat::Json), ("text", LogFormat::Text)];
    (
        r.choice("PSO_LOG_LEVEL", LogLevel::Info, &LEVELS, "debug, info, warn or error", p),
        r.choice("PSO_LOG_FORMAT", LogFormat::Json, &FORMATS, "json or text", p),
    )
}

fn read_jwt(r: &Reader<'_>, production: bool, p: &mut Vec<String>) -> Option<JwtSettings> {
    let (issuer, audience, jwks) = (r.get("PSO_JWT_ISSUER"), r.get("PSO_JWT_AUDIENCE"), r.get("PSO_JWT_JWKS_URI"));
    if issuer.is_none() && audience.is_none() && jwks.is_none() {
        if production {
            p.push("PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production".to_owned());
        }
        return None;
    }
    for (name, value) in [("PSO_JWT_ISSUER", issuer), ("PSO_JWT_AUDIENCE", audience), ("PSO_JWT_JWKS_URI", jwks)] {
        if value.is_none() {
            p.push(format!("{name} is required when JWT validation is configured"));
        }
    }
    let mut algorithms = r.list("PSO_JWT_ALGORITHMS");
    if algorithms.is_empty() {
        algorithms = vec!["ES256".to_owned(), "RS256".to_owned()];
    }
    for a in &algorithms {
        if !ASYMMETRIC.contains(&a.as_str()) {
            p.push(format!("PSO_JWT_ALGORITHMS: \"{}\" is not allowed (asymmetric only: {})", truncate(a, 20), ASYMMETRIC.join(", ")));
        } else if a == "ES512" {
            // the verification library (ring) has no P-521: refused at start rather than failing every token
            p.push("PSO_JWT_ALGORITHMS: ES512 (P-521) is not available in the experimental Rust runtime yet".to_owned());
        }
    }
    let jwks_uri = jwks.and_then(|raw| match jwks_problem(raw) {
        Ok(url) => Some(url),
        Err(why) => {
            p.push(format!("PSO_JWT_JWKS_URI: {why}"));
            None
        }
    });
    let private_hosts: Vec<String> = r.list("PSO_JWT_JWKS_PRIVATE_HOSTS").into_iter().map(|h| h.to_ascii_lowercase()).collect();
    for h in &private_hosts {
        if !matches!(split_host_port(h), Ok((_, Some(_)))) {
            p.push(format!(
                "PSO_JWT_JWKS_PRIVATE_HOSTS: \"{}\" is not host:port (the port is required; no wildcards, schemes or paths)",
                truncate(h, 80)
            ));
        }
    }
    let clock_skew_seconds = r.int("PSO_JWT_CLOCK_SKEW_SECONDS", 30, 0, 300, p);
    Some(JwtSettings {
        issuer: issuer?.to_owned(),
        audience: audience?.to_owned(),
        jwks_uri: jwks_uri?,
        algorithms,
        ca_file: r.get("PSO_JWT_JWKS_CA_FILE").map(PathBuf::from),
        private_hosts,
        roles_claim: r.get("PSO_JWT_ROLES_CLAIM").unwrap_or("roles").to_owned(),
        clock_skew_seconds,
    })
}

/// https is required except on loopback (development); credentials in the URL are never allowed.
fn jwks_problem(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|e| e.to_string())?;
    if url.has_credentials {
        return Err("credentials in the URL are not allowed".to_owned());
    }
    if url.scheme == "https" || url.is_loopback() {
        Ok(url)
    } else {
        Err("must use https (plain http is accepted only for loopback in development)".to_owned())
    }
}

/// Settings of capabilities the experimental Rust runtime does not have yet.
fn read_unsupported(r: &Reader<'_>, p: &mut Vec<String>) {
    const LATER: &str = "is not available in the experimental Rust runtime yet";
    let mut flagged = |name: &str, what: &str| p.push(format!("{name}: {what} {LATER}"));
    if r.get("PSO_JWT_REVOCATION_FILE").is_some() {
        flagged("PSO_JWT_REVOCATION_FILE", "token revocation");
    }
    if r.get("PSO_JWT_INTROSPECTION_URI").is_some() {
        flagged("PSO_JWT_INTROSPECTION_URI", "token introspection");
    }
}

/// The configuration problems, all of them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfigError {
    /// One sentence per problem; they name variables, never values.
    pub problems: Vec<String>,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "the configuration is not valid:")?;
        for problem in &self.problems {
            write!(f, "\n  - {problem}")?;
        }
        Ok(())
    }
}

impl std::error::Error for ConfigError {}

/// `PSO_SECRET_FILES=DB_PASSWORD,REDIS_URL`: the file `<dir>/<NAME>` becomes the variable `<NAME>` (surrounding white space removed).
pub fn read_secret_files(env: &BTreeMap<String, String>, dir: &Path, problems: &mut Vec<String>) -> Vec<(String, String)> {
    let names = env.get("PSO_SECRET_FILES").map_or_else(Vec::new, |v| list(v));
    let mut out = Vec::new();
    for name in names {
        let valid = name.bytes().next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_');
        if !valid {
            problems.push(format!("PSO_SECRET_FILES: \"{}\" is not a secret name (letters, digits and _)", truncate(&name, 40)));
            continue;
        }
        let file = dir.join(&name);
        match std::fs::read_to_string(&file) {
            Ok(value) => out.push((name, value.trim().to_owned())),
            Err(e) => problems.push(format!("PSO_SECRET_FILES: {} cannot be read ({:?})", file.display(), e.kind())),
        }
    }
    out
}

/// The endpoint prefix in canonical form (`/billing`), or `""` for none.
///
/// # Errors
/// A sentence saying why the prefix is not valid.
pub fn normalize_prefix(raw: &str) -> Result<String, String> {
    let mut collapsed = String::new();
    for c in raw.trim().chars() {
        if !(c == '/' && collapsed.ends_with('/')) {
            collapsed.push(c);
        }
    }
    let trimmed = collapsed.trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    let prefixed = if trimmed.starts_with('/') { trimmed.to_owned() } else { format!("/{trimmed}") };
    let valid = prefixed.split('/').skip(1).all(|segment| {
        segment != "."
            && segment != ".."
            && segment.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && segment.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._~-".contains(&b))
    });
    if valid {
        Ok(prefixed)
    } else {
        Err(format!("invalid prefix \"{}\" (lower-case letters, digits and . _ ~ - separated by /)", truncate(raw, 80)))
    }
}

struct Reader<'a> {
    env: &'a BTreeMap<String, String>,
}

impl Reader<'_> {
    /// The value, `None` when unset or empty.
    fn get(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|v| !v.is_empty())
    }

    fn list(&self, name: &str) -> Vec<String> {
        self.get(name).map_or_else(Vec::new, list)
    }

    /// One of `choices` (compared without case), or `default` when unset.
    fn choice<T: Copy>(&self, name: &str, default: T, choices: &[(&str, T)], allowed: &str, p: &mut Vec<String>) -> T {
        let Some(raw) = self.get(name) else { return default };
        if let Some((_, value)) = choices.iter().find(|(text, _)| text.eq_ignore_ascii_case(raw)) {
            return *value;
        }
        p.push(format!("{name} must be {allowed}"));
        default
    }

    /// Exactly `true` or `false` (without case), as the upstream policy variables of every runtime.
    fn strict_flag(&self, name: &str, default: bool, p: &mut Vec<String>) -> bool {
        match self.get(name).map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            None | Some("") => default,
            Some("true") => true,
            Some("false") => false,
            Some(_) => {
                p.push(format!("{name} must be true or false"));
                default
            }
        }
    }

    fn flag(&self, name: &str, default: bool, p: &mut Vec<String>) -> bool {
        let Some(raw) = self.get(name) else { return default };
        truthy(raw).unwrap_or_else(|| {
            p.push(format!("{name} must be true or false"));
            default
        })
    }

    fn int<T: TryFrom<i64> + Copy>(&self, name: &str, default: T, lo: i64, hi: i64, p: &mut Vec<String>) -> T {
        let Some(raw) = self.get(name).map(str::trim) else { return default };
        let parsed = (raw.len() <= 12).then(|| raw.parse::<i64>().ok()).flatten().filter(|n| (lo..=hi).contains(n));
        if let Some(value) = parsed.and_then(|n| T::try_from(n).ok()) {
            return value;
        }
        p.push(format!("{name} must be a whole number between {lo} and {hi}"));
        default
    }
}

fn list(value: &str) -> Vec<String> {
    value.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

fn truthy(value: &str) -> Option<bool> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1" | "true" | "yes" | "on" => Some(true),
        "0" | "false" | "no" | "off" => Some(false),
        _ => None,
    }
}

fn is_kebab(name: &str) -> bool {
    let mut parts = name.split('-');
    let first_ok = parts.next().is_some_and(|p| {
        p.bytes().next().is_some_and(|b| b.is_ascii_lowercase()) && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    });
    first_ok && parts.all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// An HTTP header name (RFC 9110 token).
fn is_token(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

fn truncate(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}
