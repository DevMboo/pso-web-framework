//! Rate limiting with the token-bucket rules shared by every runtime (`support/fixtures/contracts/ratelimit/contract.json`).
//!
//! A policy allows `limit` requests per `window_seconds` with bursts of `burst`. The client is the peer address or, when the peer is a
//! trusted proxy, the rightmost address of `X-Forwarded-For` that is not itself a trusted proxy (a value the client prepended is never
//! used). Buckets live in process memory, with a bounded number of keys (the least recently used is evicted).

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::Instant;

/// A rate policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RatePolicy {
    /// Requests per window.
    pub limit: u32,
    /// The window, in seconds.
    pub window_seconds: u32,
    /// The bucket size: requests a client may make at once.
    pub burst: u32,
}

impl RatePolicy {
    fn refill_per_ms(self) -> f64 {
        f64::from(self.limit) / (f64::from(self.window_seconds) * 1000.0)
    }
}

/// The answer for one request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Decision {
    /// Whether the request may proceed.
    pub allowed: bool,
    /// The policy limit (`RateLimit-Limit`).
    pub limit: u32,
    /// Whole tokens left after this request.
    pub remaining: u32,
    /// Seconds until a token is available (`Retry-After`), when refused.
    pub retry_after: u32,
}

struct Bucket {
    tokens: f64,
    at_ms: f64,
    used: u64,
}

/// The buckets of every client.
pub struct TokenBuckets {
    max_keys: usize,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    state: Mutex<(HashMap<String, Bucket>, u64)>,
}

impl std::fmt::Debug for TokenBuckets {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenBuckets").field("max_keys", &self.max_keys).finish_non_exhaustive()
    }
}

impl TokenBuckets {
    /// Buckets on the monotonic clock, at most `max_keys` clients.
    pub fn new(max_keys: usize) -> TokenBuckets {
        let start = Instant::now();
        TokenBuckets::with_clock(max_keys, Box::new(move || start.elapsed().as_secs_f64() * 1000.0))
    }

    /// Buckets on a clock in milliseconds (tests).
    pub fn with_clock(max_keys: usize, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> TokenBuckets {
        TokenBuckets { max_keys: max_keys.max(1), clock, state: Mutex::new((HashMap::new(), 0)) }
    }

    /// Takes a token from the bucket of `key`.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    pub fn check(&self, key: &str, policy: RatePolicy) -> Decision {
        let now = (self.clock)();
        let mut guard = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let (buckets, tick) = &mut *guard;
        *tick += 1;
        if !buckets.contains_key(key) && buckets.len() >= self.max_keys {
            // evict the least recently used client
            if let Some(oldest) = buckets.iter().min_by_key(|(_, b)| b.used).map(|(k, _)| k.clone()) {
                buckets.remove(&oldest);
            }
        }
        let burst = f64::from(policy.burst);
        let bucket = buckets.entry(key.to_owned()).or_insert(Bucket { tokens: burst, at_ms: now, used: 0 });
        bucket.tokens = burst.min(bucket.tokens + (now - bucket.at_ms).max(0.0) * policy.refill_per_ms());
        bucket.at_ms = now;
        bucket.used = *tick;
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            Decision { allowed: true, limit: policy.limit, remaining: bucket.tokens.floor() as u32, retry_after: 0 }
        } else {
            let seconds = ((1.0 - bucket.tokens) / policy.refill_per_ms() / 1000.0).ceil();
            Decision { allowed: false, limit: policy.limit, remaining: 0, retry_after: seconds.max(1.0).min(f64::from(u32::MAX)) as u32 }
        }
    }
}

/// An address range in CIDR form (`10.0.0.0/8`, `::1`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cidr {
    network: IpAddr,
    prefix: u8,
}

impl Cidr {
    /// Reads `address[/prefix]`; host bits are ignored (`10.1.2.3/8` is `10.0.0.0/8`).
    pub fn parse(text: &str) -> Option<Cidr> {
        let (addr, prefix) = match text.trim().split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (text.trim(), None),
        };
        let network = normalize(addr.parse().ok()?);
        let max = if network.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            None => max,
            Some(p) => p.parse::<u8>().ok().filter(|p| *p <= max)?,
        };
        Some(Cidr { network, prefix })
    }

    /// Whether `ip` lies in the range.
    pub fn contains(&self, ip: IpAddr) -> bool {
        match (self.network, normalize(ip)) {
            (IpAddr::V4(n), IpAddr::V4(a)) => mask_eq(u128::from(u32::from(n)), u128::from(u32::from(a)), self.prefix, 32),
            (IpAddr::V6(n), IpAddr::V6(a)) => mask_eq(u128::from(n), u128::from(a), self.prefix, 128),
            _ => false,
        }
    }
}

fn mask_eq(network: u128, address: u128, prefix: u8, bits: u8) -> bool {
    if prefix == 0 {
        return true;
    }
    let shift = u32::from(bits - prefix);
    (network >> shift) == (address >> shift)
}

/// An IPv4-mapped IPv6 address as IPv4.
fn normalize(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 @ IpAddr::V4(_) => v4,
    }
}

fn parse_ip(text: &str) -> Option<IpAddr> {
    let t = text.trim();
    let t = t.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(t);
    t.parse().ok().map(normalize)
}

/// The client identity of a request: the peer, or the forwarded client when the peer is a trusted proxy.
pub fn client_address(peer: IpAddr, forwarded_for: &[&str], trusted: &[Cidr]) -> String {
    let peer = normalize(peer);
    let is_trusted = |ip: IpAddr| trusted.iter().any(|c| c.contains(ip));
    if trusted.is_empty() || !is_trusted(peer) {
        return peer.to_string();
    }
    let chain: Vec<&str> = forwarded_for.iter().flat_map(|line| line.split(',')).collect();
    for raw in chain.iter().rev() {
        match parse_ip(raw) {
            None => return peer.to_string(), // garbage never selects an identity
            Some(ip) if !is_trusted(ip) => return ip.to_string(),
            Some(_) => {}
        }
    }
    peer.to_string()
}
