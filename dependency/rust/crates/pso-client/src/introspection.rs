//! RFC 7662 token introspection, the check after local validation that a token is still active at the identity provider, with the
//! rules of every PSO runtime:
//!
//! - The request: `POST` form-urlencoded (`token`, `token_type_hint=access_token`) to `PSO_JWT_INTROSPECTION_URI` with the service's
//!   client in HTTP Basic (RFC 6749 2.3.1), `Accept: application/json`, no redirect followed, the whole exchange within
//!   `PSO_JWT_INTROSPECTION_TIMEOUT_MS`, the answer read up to 64 KiB, the endpoint's addresses judged by the address policy
//!   (`PSO_JWT_INTROSPECTION_PRIVATE_HOSTS` approves a private one).
//! - The answer must be `200` with a JSON object holding a boolean `active`. An active answer for another `sub` than the token's is
//!   treated as inactive.
//! - Answers are cached under the SHA-256 of the token (never the token itself): active ones for `_CACHE_TTL_SECONDS`, inactive ones for
//!   `_NEGATIVE_CACHE_TTL_SECONDS`, never beyond the token's `exp` (nor, for an active one, the answer's `exp`); a token without a
//!   numeric `exp` is not cached. A failure is never cached.
//! - Without a usable answer the token is refused (`_ON_FAILURE=closed`, the default) or accepted on its local validation (`open`).
//!   Neither the token nor the client secret is ever logged.

use std::collections::{HashMap, VecDeque};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_core::config::{IntrospectionOnFailure, IntrospectionSettings};
use pso_core::log::Logger;
use pso_json::{Limits, Number, Value};

use crate::connect::{ConnectFailure, Destination, Endpoint};
use crate::tokens::{Clock, basic_credentials, form_encode};
use crate::transport::{ExchangeFailure, exchange};
use crate::wire::encode_request;

const MAX_ANSWER_BYTES: usize = 64 * 1024;
const LOGGER: &str = "pso.security";

/// Why a token is refused after introspection. The caller only gets the ordinary `401`; the reason is for the log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The identity provider answered that the token is not active.
    Inactive,
    /// No usable answer, and `PSO_JWT_INTROSPECTION_ON_FAILURE=closed`.
    Unavailable,
}

impl Refusal {
    /// `inactive` or `introspection_unavailable`.
    pub fn reason(self) -> &'static str {
        match self {
            Refusal::Inactive => "inactive",
            Refusal::Unavailable => "introspection_unavailable",
        }
    }
}

#[derive(Default)]
struct Cache {
    /// key -> (insertion number, served until, active)
    entries: HashMap<String, (u64, f64, bool)>,
    order: VecDeque<(u64, String)>,
    next: u64,
}

/// The introspection client of the configuration.
pub struct Introspector {
    cfg: IntrospectionSettings,
    endpoint: Endpoint,
    authorization: String,
    clock: Clock,
    logger: Option<Arc<Logger>>,
    cache: Mutex<Cache>,
    requests: AtomicU64,
}

impl std::fmt::Debug for Introspector {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Introspector").field("endpoint", &self.endpoint).field("client_id", &self.cfg.client_id).finish_non_exhaustive()
    }
}

fn now_seconds() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

fn number(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_number).map(Number::as_f64).filter(|n| n.is_finite())
}

impl Introspector {
    /// The client of the configured endpoint; the endpoint's authority is read now, so a missing file fails the start.
    ///
    /// # Errors
    /// A message naming the file that cannot be used.
    pub fn new(cfg: &IntrospectionSettings, logger: Option<Arc<Logger>>) -> Result<Introspector, String> {
        Introspector::with_clock(cfg, logger, Arc::new(now_seconds))
    }

    /// The same on another wall clock, in seconds since the epoch (tests).
    ///
    /// # Errors
    /// A message naming the file that cannot be used.
    pub fn with_clock(cfg: &IntrospectionSettings, logger: Option<Arc<Logger>>, clock: Clock) -> Result<Introspector, String> {
        let url = &cfg.uri;
        let endpoint = Endpoint::new(Destination {
            host: &url.host,
            port: url.effective_port(),
            tls: url.scheme == "https",
            ca_file: cfg.ca_file.as_deref(),
            client_identity: None,
            setting: "PSO_JWT_INTROSPECTION",
            address_policy: Some(cfg.private_hosts.clone()),
        })
        .map_err(|e| e.replace("PSO_JWT_INTROSPECTION_TLS_CA_FILE", "PSO_JWT_INTROSPECTION_CA_FILE"))?;
        Ok(Introspector {
            authorization: basic_credentials(&cfg.client_id, cfg.client_secret.expose()),
            cfg: cfg.clone(),
            endpoint,
            clock,
            logger,
            cache: Mutex::new(Cache::default()),
            requests: AtomicU64::new(0),
        })
    }

    /// Introspection requests sent so far.
    pub fn requests(&self) -> u64 {
        self.requests.load(Ordering::Relaxed)
    }

    /// The number of cached answers.
    pub fn cache_size(&self) -> usize {
        self.cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner).entries.len()
    }

    /// Checks `token` (whose `claims` passed local validation): a cached answer, otherwise one request.
    ///
    /// # Errors
    /// The [`Refusal`] of a token that must get `401`.
    pub async fn check(&self, token: &str, claims: &Value) -> Result<(), Refusal> {
        let digest = ring::digest::digest(&ring::digest::SHA256, token.as_bytes());
        let key = digest.as_ref().iter().fold(String::with_capacity(64), |mut key, b| {
            let _ = write!(key, "{b:02x}");
            key
        });
        match self.cached(&key) {
            Some(true) => return Ok(()),
            Some(false) => return Err(Refusal::Inactive),
            None => {}
        }
        let (active, answer_exp) = match self.introspect(token, claims).await {
            Ok(answer) => answer,
            Err(code) => {
                let open = self.cfg.on_failure == IntrospectionOnFailure::Open;
                if let Some(logger) = &self.logger {
                    let message = if open {
                        "token introspection failed; PSO_JWT_INTROSPECTION_ON_FAILURE=open accepts the locally validated token"
                    } else {
                        "token introspection failed; the token is refused (PSO_JWT_INTROSPECTION_ON_FAILURE=closed)"
                    };
                    logger.warn(LOGGER, message, &[("error", Value::from(code))]);
                }
                return if open { Ok(()) } else { Err(Refusal::Unavailable) };
            }
        };
        let now = (self.clock)();
        self.store(&key, active, self.cache_ttl(active, number(claims.get("exp")), answer_exp, now), now);
        if active { Ok(()) } else { Err(Refusal::Inactive) }
    }

    /// How long an answer may be served: never beyond the token's `exp` (nor the answer's `exp` for an active one); nothing is cached
    /// for a token without a numeric `exp`.
    pub fn cache_ttl(&self, active: bool, token_exp: Option<f64>, answer_exp: Option<f64>, now: f64) -> f64 {
        let ttl = f64::from(if active { self.cfg.cache_ttl_seconds } else { self.cfg.negative_cache_ttl_seconds });
        let mut ttl = token_exp.map_or(0.0, |exp| ttl.min(exp - now));
        if active && let Some(exp) = answer_exp {
            ttl = ttl.min(exp - now);
        }
        ttl
    }

    fn cached(&self, key: &str) -> Option<bool> {
        let now = (self.clock)();
        let mut cache = self.cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let (_, until, active) = *cache.entries.get(key)?;
        if until <= now {
            cache.entries.remove(key);
            return None;
        }
        Some(active)
    }

    fn store(&self, key: &str, active: bool, ttl: f64, now: f64) {
        if ttl <= 0.0 {
            return;
        }
        let max = self.cfg.cache_max_entries;
        let mut cache = self.cache.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.entries.remove(key);
        if cache.entries.len() >= max {
            cache.entries.retain(|_, (_, until, _)| *until > now);
            while cache.entries.len() >= max {
                let Some((n, oldest)) = cache.order.pop_front() else { break };
                if cache.entries.get(&oldest).is_some_and(|(m, _, _)| *m == n) {
                    cache.entries.remove(&oldest);
                }
            }
        }
        cache.next += 1;
        let n = cache.next;
        cache.order.push_back((n, key.to_owned()));
        cache.entries.insert(key.to_owned(), (n, now + ttl, active));
        if cache.order.len() > 2 * max {
            let Cache { entries, order, .. } = &mut *cache;
            order.retain(|(n, k)| entries.get(k).is_some_and(|(m, _, _)| m == n));
        }
    }

    /// One request: whether the token is active, and the answer's `exp`. A failure is a stable code (`timeout`, `dns`, `network`, `tls`,
    /// `blocked_address`, `redirect`, `status_<n>`, `too_large`, `invalid_response`).
    ///
    /// # Errors
    /// The failure code.
    pub async fn introspect(&self, token: &str, claims: &Value) -> Result<(bool, Option<f64>), String> {
        self.requests.fetch_add(1, Ordering::Relaxed);
        let limit = Duration::from_millis(self.cfg.timeout_ms);
        let (status, body) = tokio::time::timeout(limit, self.post(token, limit)).await.map_err(|_| "timeout".to_owned())??;
        if status != 200 {
            return Err(if (300..400).contains(&status) { "redirect".to_owned() } else { format!("status_{status}") });
        }
        let body = body.ok_or_else(|| "too_large".to_owned())?;
        let doc = pso_json::parse_bytes(&body, Limits::default()).map_err(|_| "invalid_response".to_owned())?;
        let active = doc.as_object().and_then(|o| o.get("active")).and_then(Value::as_bool).ok_or_else(|| "invalid_response".to_owned())?;
        if active
            && let Some(sub) = doc.get("sub").and_then(Value::as_str)
            && Some(sub) != claims.get("sub").and_then(Value::as_str)
        {
            if let Some(logger) = &self.logger {
                logger.warn(LOGGER, "token introspection answered for another subject: the token is treated as inactive", &[]);
            }
            return Ok((false, None));
        }
        Ok((active, number(doc.get("exp"))))
    }

    /// The status, and the body when it fits in the limit.
    async fn post(&self, token: &str, limit: Duration) -> Result<(u16, Option<Vec<u8>>), String> {
        let headers = vec![
            ("Content-Type".to_owned(), "application/x-www-form-urlencoded".to_owned()),
            ("Accept".to_owned(), "application/json".to_owned()),
            ("Authorization".to_owned(), self.authorization.clone()),
            ("Connection".to_owned(), "close".to_owned()),
        ];
        let body = format!("token={}&token_type_hint=access_token", form_encode(token));
        let request = encode_request("POST", &self.cfg.uri.path_and_query, &self.endpoint.authority(), &headers, Some(body.as_bytes()));
        let mut stream = self.endpoint.connect(limit).await.map_err(|e| {
            match e {
                ConnectFailure::Timeout => "timeout",
                ConnectFailure::Dns => "dns",
                ConnectFailure::Unavailable => "network",
                ConnectFailure::Tls => "tls",
                ConnectFailure::Blocked => "blocked_address",
            }
            .to_owned()
        })?;
        match exchange(&mut stream, &request, false, MAX_ANSWER_BYTES, limit).await {
            Ok(answer) => Ok((answer.head.status, Some(answer.body))),
            Err(ExchangeFailure::TooLarge { status: Some(status) }) => Ok((status, None)),
            Err(ExchangeFailure::Timeout { .. }) => Err("timeout".to_owned()),
            Err(_) => Err("network".to_owned()),
        }
    }
}
