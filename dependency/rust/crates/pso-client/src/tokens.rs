//! Service credentials for outbound calls: OAuth 2.0 client credentials (RFC 6749 4.4) and token exchange (RFC 8693), with the rules of
//! every PSO runtime.
//!
//! - The request: `POST` form-urlencoded to `PSO_OAUTH_TOKEN_URI` with the service's client (`PSO_OAUTH_CLIENT_*`, HTTP Basic or in the
//!   form), `Accept: application/json`, no redirect followed, the whole exchange within `PSO_OAUTH_TIMEOUT_MS`, the answer read up to
//!   64 KiB, the endpoint's addresses judged by the address policy (`PSO_OAUTH_PRIVATE_HOSTS` approves a private one).
//! - Tokens are cached under the SHA-256 of (grant, scope, audience, resource, subject token) until `expires_in` minus
//!   `PSO_OAUTH_REFRESH_SKEW_SECONDS`, an exchanged token never beyond the subject token's `exp`; an expired token is never served;
//!   calls that need the same token share one request; a failure is not cached.
//! - A failure has a stable [`TokenFailure::code`] (`timeout`, `network`, `tls`, `dns`, `blocked_address`, `redirect`, `status_<n>`,
//!   `invalid_response`, `token_type`, `too_large`) and, when the endpoint gave a safe one, its OAuth `error`. Neither the secret nor a
//!   token is ever logged or put in an error.

use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_core::config::{OAuthAuthMethod, OAuthSettings, UpstreamAuth, UpstreamSettings};
use pso_json::{Limits, Number, Value};
use tokio::sync::OnceCell;

use crate::connect::{ConnectFailure, Destination, Endpoint};
use crate::transport::{ExchangeFailure, exchange};
use crate::wire::encode_request;

const CLIENT_CREDENTIALS: &str = "client_credentials";
const TOKEN_EXCHANGE: &str = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE: &str = "urn:ietf:params:oauth:token-type:access_token";
const MAX_TOKEN_RESPONSE: usize = 64 * 1024;
const MAX_ACCESS_TOKEN_CHARS: usize = 16_384;
const DEFAULT_LIFETIME_SECONDS: f64 = 60.0;

/// No usable token.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenFailure {
    /// A stable code, for logs and metrics.
    pub code: String,
    /// The endpoint's OAuth `error`, when it is a safe code.
    pub oauth_error: Option<String>,
}

impl TokenFailure {
    fn new(code: impl Into<String>) -> TokenFailure {
        TokenFailure { code: code.into(), oauth_error: None }
    }
}

impl fmt::Display for TokenFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.code)
    }
}

impl std::error::Error for TokenFailure {}

/// The current time in seconds since the epoch (compared with the subject token's `exp`).
pub type Clock = Arc<dyn Fn() -> f64 + Send + Sync>;

type Flight = Arc<OnceCell<Result<String, TokenFailure>>>;

#[derive(Default)]
struct Cache {
    /// key -> (insertion number, served until, token)
    entries: HashMap<String, (u64, f64, String)>,
    order: VecDeque<(u64, String)>,
    next: u64,
}

/// The service's token client.
pub struct ServiceTokens {
    cfg: OAuthSettings,
    endpoint: Endpoint,
    clock: Clock,
    cache: Mutex<Cache>,
    flights: Mutex<HashMap<String, Flight>>,
    requests: AtomicU64,
}

impl fmt::Debug for ServiceTokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ServiceTokens").field("endpoint", &self.endpoint).field("client_id", &self.cfg.client_id).finish_non_exhaustive()
    }
}

fn now_seconds() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

/// `application/x-www-form-urlencoded`: unreserved characters kept, space as `+`, everything else percent-encoded.
pub(crate) fn form_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(char::from(b)),
            b' ' => out.push('+'),
            _ => {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    out
}

/// RFC 6749 2.3.1: both parts form-urlencoded before the Basic encoding.
pub(crate) fn basic_credentials(client_id: &str, secret: &str) -> String {
    format!("Basic {}", pso_core::base64::standard::encode(format!("{}:{}", form_encode(client_id), form_encode(secret)).as_bytes()))
}

/// The `exp` of a JWT subject token, read without verification (the inbound authentication verified it).
fn subject_exp(token: &str) -> Option<f64> {
    let mut parts = token.split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let bytes = pso_core::base64::url::decode(payload).ok()?;
    pso_json::parse_bytes(&bytes, Limits::default()).ok()?.get("exp")?.as_number().map(Number::as_f64)
}

impl ServiceTokens {
    /// The token client of the configuration; the endpoint's authority is read now.
    ///
    /// # Errors
    /// A message naming the file that cannot be used.
    pub fn new(cfg: &OAuthSettings) -> Result<ServiceTokens, String> {
        ServiceTokens::with_clock(cfg, Arc::new(now_seconds))
    }

    /// The same with another clock (tests).
    ///
    /// # Errors
    /// A message naming the file that cannot be used.
    pub fn with_clock(cfg: &OAuthSettings, clock: Clock) -> Result<ServiceTokens, String> {
        let url = &cfg.token_uri;
        let endpoint = Endpoint::new(Destination {
            host: &url.host,
            port: url.effective_port(),
            tls: url.scheme == "https",
            ca_file: cfg.ca_file.as_deref(),
            client_identity: None,
            setting: "PSO_OAUTH",
            address_policy: Some(cfg.private_hosts.clone()),
        })?;
        Ok(ServiceTokens {
            cfg: cfg.clone(),
            endpoint,
            clock,
            cache: Mutex::new(Cache::default()),
            flights: Mutex::new(HashMap::new()),
            requests: AtomicU64::new(0),
        })
    }

    /// Token requests sent so far.
    pub fn requests(&self) -> u64 {
        self.requests.load(Ordering::Relaxed)
    }

    /// Tokens cached.
    pub fn cache_size(&self) -> usize {
        self.cache.lock().map_or(0, |c| c.entries.len())
    }

    /// The token to send to `upstream`; `subject` is the caller's token (required with token exchange).
    ///
    /// # Errors
    /// [`TokenFailure`].
    pub async fn token_for(&self, upstream: &UpstreamSettings, subject: Option<&str>) -> Result<String, TokenFailure> {
        let exchange = upstream.auth == UpstreamAuth::TokenExchange;
        if exchange && subject.is_none_or(str::is_empty) {
            return Err(TokenFailure::new("subject_token_missing"));
        }
        let grant = if exchange { TOKEN_EXCHANGE } else { CLIENT_CREDENTIALS };
        let mut form: Vec<(&str, &str)> = vec![("grant_type", grant)];
        if let (true, Some(s)) = (exchange, subject) {
            form.push(("subject_token", s));
            form.push(("subject_token_type", ACCESS_TOKEN_TYPE));
        }
        for (name, value) in [("audience", &upstream.auth_audience), ("resource", &upstream.auth_resource), ("scope", &upstream.auth_scope)]
        {
            if let Some(v) = value {
                form.push((name, v));
            }
        }
        let text = |v: &Option<String>| Value::from(v.as_deref().unwrap_or_default());
        let canonical = Value::Array(vec![
            Value::from(grant),
            text(&upstream.auth_scope),
            text(&upstream.auth_audience),
            text(&upstream.auth_resource),
            Value::from(if exchange { subject.unwrap_or_default() } else { "" }),
        ]);
        let digest = ring::digest::digest(&ring::digest::SHA256, pso_json::to_string(&canonical).as_bytes());
        let key = digest.as_ref().iter().fold(String::with_capacity(64), |mut key, b| {
            let _ = write!(key, "{b:02x}");
            key
        });
        let cap = if exchange { subject.and_then(subject_exp) } else { None };
        if let Some(hit) = self.cached(&key) {
            return Ok(hit);
        }
        let flight = {
            let mut flights = self.flights.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            Arc::clone(flights.entry(key.clone()).or_default())
        };
        let outcome = flight
            .get_or_init(|| async {
                match self.cached(&key) {
                    Some(hit) => Ok(hit),
                    None => self.obtain(&key, &form, cap).await,
                }
            })
            .await
            .clone();
        let mut flights = self.flights.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if flights.get(&key).is_some_and(|f| Arc::ptr_eq(f, &flight)) {
            flights.remove(&key);
        }
        outcome
    }

    fn cached(&self, key: &str) -> Option<String> {
        let now = (self.clock)();
        let mut cache = self.cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let (_, until, token) = cache.entries.get(key)?;
        if now >= *until {
            cache.entries.remove(key); // never served stale
            return None;
        }
        Some(token.clone())
    }

    fn store(&self, key: &str, token: &str, lifetime: f64, now: f64) {
        let skew = Duration::from_secs(self.cfg.refresh_skew_seconds).as_secs_f64();
        if lifetime <= skew {
            return; // used for this call only
        }
        let mut cache = self.cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.entries.remove(key);
        if cache.entries.len() >= self.cfg.cache_max_entries {
            cache.entries.retain(|_, (_, until, _)| *until > now);
            while cache.entries.len() >= self.cfg.cache_max_entries {
                let Some((n, oldest)) = cache.order.pop_front() else { break };
                if cache.entries.get(&oldest).is_some_and(|(m, _, _)| *m == n) {
                    cache.entries.remove(&oldest);
                }
            }
        }
        cache.next += 1;
        let n = cache.next;
        cache.order.push_back((n, key.to_owned()));
        cache.entries.insert(key.to_owned(), (n, now + lifetime - skew, token.to_owned()));
        if cache.order.len() > 2 * self.cfg.cache_max_entries {
            let Cache { entries, order, .. } = &mut *cache;
            order.retain(|(n, k)| entries.get(k).is_some_and(|(m, _, _)| m == n));
        }
    }

    async fn obtain(&self, key: &str, form: &[(&str, &str)], cap: Option<f64>) -> Result<String, TokenFailure> {
        let now = (self.clock)();
        let (token, expires_in) = self.call(form).await?;
        let lifetime = cap.map_or(expires_in, |exp| expires_in.min(exp - now));
        self.store(key, &token, lifetime, now);
        Ok(token)
    }

    async fn call(&self, form: &[(&str, &str)]) -> Result<(String, f64), TokenFailure> {
        self.requests.fetch_add(1, Ordering::Relaxed);
        let limit = Duration::from_millis(self.cfg.timeout_ms);
        let (status, body) = tokio::time::timeout(limit, self.post(form, limit)).await.map_err(|_| TokenFailure::new("timeout"))??;
        if status != 200 {
            if (300..400).contains(&status) {
                return Err(TokenFailure::new("redirect"));
            }
            let oauth_error = body
                .and_then(|b| pso_json::parse_bytes(&b, Limits::default()).ok())
                .and_then(|doc| doc.get("error").and_then(Value::as_str).map(str::to_owned))
                .filter(|e| (1..=64).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)));
            return Err(TokenFailure { code: format!("status_{status}"), oauth_error });
        }
        let body = body.ok_or_else(|| TokenFailure::new("too_large"))?;
        let doc = pso_json::parse_bytes(&body, Limits::default()).map_err(|_| TokenFailure::new("invalid_response"))?;
        let token = doc.get("access_token").and_then(Value::as_str).unwrap_or_default();
        if token.is_empty() || token.len() > MAX_ACCESS_TOKEN_CHARS || !token.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
            return Err(TokenFailure::new("invalid_response"));
        }
        if !doc.get("token_type").and_then(Value::as_str).is_some_and(|t| t.eq_ignore_ascii_case("bearer")) {
            return Err(TokenFailure::new("token_type"));
        }
        let expires_in = match doc.get("expires_in") {
            None | Some(Value::Null) => DEFAULT_LIFETIME_SECONDS,
            Some(v) => v
                .as_number()
                .map(Number::as_f64)
                .filter(|n| n.is_finite() && *n > 0.0)
                .ok_or_else(|| TokenFailure::new("invalid_response"))?,
        };
        Ok((token.to_owned(), expires_in))
    }

    /// The status, and the body when it fits in the limit.
    async fn post(&self, form: &[(&str, &str)], limit: Duration) -> Result<(u16, Option<Vec<u8>>), TokenFailure> {
        let mut fields: Vec<(&str, &str)> = form.to_vec();
        let mut headers = vec![
            ("Content-Type".to_owned(), "application/x-www-form-urlencoded".to_owned()),
            ("Accept".to_owned(), "application/json".to_owned()),
            ("Connection".to_owned(), "close".to_owned()),
        ];
        match self.cfg.auth_method {
            OAuthAuthMethod::ClientSecretPost => {
                fields.push(("client_id", &self.cfg.client_id));
                fields.push(("client_secret", self.cfg.client_secret.expose()));
            }
            OAuthAuthMethod::ClientSecretBasic => {
                headers.push(("Authorization".to_owned(), basic_credentials(&self.cfg.client_id, self.cfg.client_secret.expose())));
            }
        }
        let body: Vec<String> = fields.iter().map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v))).collect();
        let body = body.join("&");
        let request =
            encode_request("POST", &self.cfg.token_uri.path_and_query, &self.endpoint.authority(), &headers, Some(body.as_bytes()));
        let mut stream = self.endpoint.connect(limit).await.map_err(|e| {
            TokenFailure::new(match e {
                ConnectFailure::Timeout => "timeout",
                ConnectFailure::Dns => "dns",
                ConnectFailure::Unavailable => "network",
                ConnectFailure::Tls => "tls",
                ConnectFailure::Blocked => "blocked_address",
            })
        })?;
        match exchange(&mut stream, &request, false, MAX_TOKEN_RESPONSE, limit).await {
            Ok(answer) => Ok((answer.head.status, Some(answer.body))),
            Err(ExchangeFailure::TooLarge { status: Some(status) }) => Ok((status, None)),
            Err(ExchangeFailure::Timeout { .. }) => Err(TokenFailure::new("timeout")),
            Err(_) => Err(TokenFailure::new("network")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encoding_and_basic_credentials_follow_rfc_6749() {
        assert_eq!(form_encode("a b&c=d/é~"), "a+b%26c%3Dd%2F%C3%A9~");
        // "my client:s3 cret" -> "my+client:s3+cret"
        assert_eq!(
            basic_credentials("my client", "s3 cret"),
            format!("Basic {}", pso_core::base64::standard::encode(b"my+client:s3+cret"))
        );
    }

    #[test]
    fn the_subject_tokens_exp_is_read_without_verification() {
        let payload = pso_core::base64::url::encode(br#"{"sub":"u","exp":1766300000}"#);
        assert_eq!(subject_exp(&format!("h.{payload}.s")), Some(1_766_300_000.0));
        assert_eq!(subject_exp("not-a-jwt"), None);
        assert_eq!(subject_exp(&format!("h.{payload}.s.x")), None);
    }
}
