//! The keys of the identity provider: fetched on first use, refreshed on an unknown key id (at most every 30 s) and every hour.
//!
//! One fetch runs at a time; requests that wait for it then read its result instead of fetching again. A failed fetch keeps the keys
//! already known (a provider that is briefly down does not log every user out). While no key was ever loaded, retries are spaced by
//! one second instead of thirty, so a service that started before its provider recovers quickly without hammering it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

use pso_core::log::Logger;
use pso_http::access::BoxFuture;
use pso_json::Value;

use crate::jwk::Jwk;
use crate::jwt::KeySource;

/// Where a JWKS document comes from (the HTTPS endpoint, or a fixed document in tests).
pub trait JwksSource: Send + Sync {
    /// Fetches the document.
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>>;
}

const REFRESH_EVERY_MS: f64 = 3_600_000.0;
const RETRY_AFTER_MS: f64 = 30_000.0;
const RETRY_EMPTY_AFTER_MS: f64 = 1_000.0;

#[derive(Default)]
struct State {
    keys: HashMap<String, Arc<Jwk>>,
    loaded_at: Option<f64>,
    last_try: Option<f64>,
}

/// The cached keys of one JWKS endpoint.
pub struct JwksCache {
    source: Arc<dyn JwksSource>,
    state: Mutex<State>,
    fetching: tokio::sync::Mutex<()>,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    logger: Option<Arc<Logger>>,
}

impl std::fmt::Debug for JwksCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JwksCache").finish_non_exhaustive()
    }
}

impl JwksCache {
    /// A cache on the monotonic clock.
    pub fn new(source: Arc<dyn JwksSource>, logger: Option<Arc<Logger>>) -> JwksCache {
        let start = Instant::now();
        JwksCache::with_clock(source, logger, Box::new(move || start.elapsed().as_secs_f64() * 1000.0))
    }

    /// A cache on a clock in milliseconds (tests).
    pub fn with_clock(source: Arc<dyn JwksSource>, logger: Option<Arc<Logger>>, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> JwksCache {
        JwksCache { source, state: Mutex::new(State::default()), fetching: tokio::sync::Mutex::new(()), clock, logger }
    }

    /// Replaces the keys with those of `document`: signing keys (`use` absent or `sig`) with a key id, of a type this runtime verifies.
    /// Returns how many keys were kept.
    pub fn load(&self, document: &Value) -> usize {
        let mut keys = HashMap::new();
        for key in document.get("keys").and_then(Value::as_array).unwrap_or_default() {
            if key.get("use").is_some_and(|u| u.as_str() != Some("sig")) {
                continue;
            }
            if let Ok(jwk) = Jwk::parse(key) {
                keys.insert(jwk.kid().to_owned(), Arc::new(jwk));
            }
        }
        let count = keys.len();
        let mut state = self.lock();
        state.keys = keys;
        state.loaded_at = Some((self.clock)());
        count
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The key with this id, fetching the document when the key is unknown or the keys are an hour old.
    pub async fn key(&self, kid: &str) -> Option<Arc<Jwk>> {
        if let Some(key) = self.fresh(kid) {
            return Some(key);
        }
        let _one_at_a_time = self.fetching.lock().await;
        if let Some(key) = self.fresh(kid) {
            return Some(key); // fetched by the request we waited for
        }
        let now = (self.clock)();
        let may_try = {
            let mut state = self.lock();
            let wait = if state.keys.is_empty() { RETRY_EMPTY_AFTER_MS } else { RETRY_AFTER_MS };
            let may = state.last_try.is_none_or(|t| now - t >= wait);
            if may {
                state.last_try = Some(now);
            }
            may
        };
        if may_try {
            match self.source.fetch().await {
                Ok(document) => {
                    self.load(&document);
                }
                Err(why) => {
                    if let Some(logger) = &self.logger {
                        logger.warn("pso.security", "the JWKS could not be fetched", &[("error", Value::String(why))]);
                    }
                }
            }
        }
        self.lock().keys.get(kid).cloned()
    }

    fn fresh(&self, kid: &str) -> Option<Arc<Jwk>> {
        let state = self.lock();
        let fresh = state.loaded_at.is_some_and(|t| (self.clock)() - t <= REFRESH_EVERY_MS);
        if fresh { state.keys.get(kid).cloned() } else { None }
    }
}

impl KeySource for JwksCache {
    fn key<'a>(&'a self, kid: &'a str) -> BoxFuture<'a, Option<Arc<Jwk>>> {
        Box::pin(JwksCache::key(self, kid))
    }
}
