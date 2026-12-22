//! Retries and the circuit breaker of outbound calls, with the semantics of every PSO runtime (`PSO_UPSTREAM_<NAME>_RETRY_*` and
//! `_CIRCUIT_*`, [`pso_core::config::Resilience`]):
//!
//! - retried: GET, HEAD, OPTIONS, PUT and DELETE; POST and PATCH only with `RETRY_NON_IDEMPOTENT=true` **and** an `Idempotency-Key`
//!   header; only a transient failure (no connection, a timeout or a broken connection before an answer, a `502`, `503` or `504`);
//!   the wait is drawn with full jitter, `uniform(0, min(MAX_BACKOFF, BACKOFF * 2^(n-1)))`, and replaced by a readable `Retry-After` of a
//!   `502`, `503` or `504`; one deadline bounds the call, so a retry whose wait would end after it is not started;
//! - the circuit breaker (opt-in), one per upstream: every attempt is recorded (a failure is no answer, a TLS failure or a status of
//!   500 or more); `FAILURE_THRESHOLD` failures in a row open it; while open a call fails at once, sending nothing; after `OPEN_MS` the
//!   next call half-opens it (`HALF_OPEN_PROBES` concurrent probes: that many successes close it, a failure opens it again).

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use pso_core::config::Resilience;

const ALWAYS_RETRYABLE: [&str; 5] = ["GET", "HEAD", "OPTIONS", "PUT", "DELETE"];
const KEYED_RETRYABLE: [&str; 2] = ["POST", "PATCH"];
/// The answers that may be retried.
pub const TRANSIENT_STATUS: [u16; 3] = [502, 503, 504];

/// Whether a call may be attempted more than once.
pub fn retry_eligible(method: &str, has_idempotency_key: bool, cfg: &Resilience) -> bool {
    ALWAYS_RETRYABLE.contains(&method) || (KEYED_RETRYABLE.contains(&method) && cfg.retry_non_idempotent && has_idempotency_key)
}

/// The wait after `attempts_made` attempts (1-based): full jitter over the capped exponential backoff.
pub fn backoff(attempts_made: u32, cfg: &Resilience) -> Duration {
    let exponent = attempts_made.saturating_sub(1).min(32);
    let cap = cfg.retry_max_backoff_ms.min(cfg.retry_backoff_ms.saturating_mul(1u64 << exponent));
    Duration::from_millis(random_below(cap.saturating_add(1)))
}

/// A uniform number in `0..bound` from the system's random source (0 when it is unavailable: no wait is better than no call).
fn random_below(bound: u64) -> u64 {
    let mut bytes = [0u8; 8];
    if bound == 0 || ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes).is_err() {
        return 0;
    }
    u64::from_le_bytes(bytes) % bound
}

/// `Retry-After` as a wait: delta-seconds or an HTTP date (IMF-fixdate, RFC 850 or asctime); `None` when it cannot be read.
pub fn parse_retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    let v = value.trim();
    if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
        return v.parse::<u64>().ok().map(Duration::from_secs);
    }
    let when = http_date(v)?;
    let now = now.duration_since(UNIX_EPOCH).ok()?.as_secs();
    Some(Duration::from_secs(when.saturating_sub(now)))
}

const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/// Seconds since the epoch of an HTTP date (RFC 9110 5.6.7).
fn http_date(text: &str) -> Option<u64> {
    let parts: Vec<&str> = text.split_ascii_whitespace().collect();
    let (day, month, year, time) = match parts.as_slice() {
        // Sun, 06 Nov 1994 08:49:37 GMT, or asctime: Sun Nov  6 08:49:37 1994
        [_, d, m, y, t, "GMT"] | [_, m, d, t, y] => (*d, *m, (*y).parse::<i64>().ok()?, *t),
        // Sunday, 06-Nov-94 08:49:37 GMT
        [_, dmy, t, "GMT"] => {
            let mut it = dmy.split('-');
            let (d, m, y) = (it.next()?, it.next()?, it.next()?.parse::<i64>().ok()?);
            (
                d,
                m,
                if y < 50 {
                    2000 + y
                } else if y < 100 {
                    1900 + y
                } else {
                    y
                },
                *t,
            )
        }
        _ => return None,
    };
    let month = i64::try_from(MONTHS.iter().position(|m| *m == month)?).ok()? + 1;
    let day = day.parse::<i64>().ok().filter(|d| (1..=31).contains(d))?;
    let hms: Vec<i64> = time.split(':').map(|x| x.parse::<i64>().ok()).collect::<Option<_>>()?;
    let [h, mi, s] = hms.as_slice() else { return None };
    if !(0..24).contains(h) || !(0..60).contains(mi) || !(0..61).contains(s) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    u64::try_from(days * 86_400 + h * 3600 + mi * 60 + s).ok()
}

/// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's algorithm).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The state of a circuit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CircuitState {
    /// Calls go through.
    Closed,
    /// Calls fail at once.
    Open,
    /// A limited number of probes go through.
    HalfOpen,
}

impl CircuitState {
    /// `closed`, `open` or `half_open`, as every runtime reports it.
    pub fn name(self) -> &'static str {
        match self {
            CircuitState::Closed => "closed",
            CircuitState::Open => "open",
            CircuitState::HalfOpen => "half_open",
        }
    }
}

/// What [`CircuitBreaker::snapshot`] reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CircuitSnapshot {
    /// The state the next call finds.
    pub state: CircuitState,
    /// Failures in a row.
    pub consecutive_failures: u32,
    /// How many times it opened.
    pub opens: u64,
}

/// Leave to make one attempt: the state and generation it was given in (a result from an older generation is ignored).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Permit {
    state: CircuitState,
    generation: u64,
}

#[derive(Debug)]
struct Inner {
    state: CircuitState,
    failures: u32,
    opens: u64,
    opened_at: Instant,
    generation: u64,
    in_flight: u32,
    probe_successes: u32,
}

/// The circuit breaker of one upstream (thread-safe; it changes state on calls, without timers).
#[derive(Debug)]
pub struct CircuitBreaker {
    threshold: u32,
    open_for: Duration,
    probes: u32,
    inner: Mutex<Inner>,
}

impl CircuitBreaker {
    /// A closed breaker with the upstream's settings.
    pub fn new(cfg: &Resilience) -> CircuitBreaker {
        CircuitBreaker {
            threshold: cfg.circuit_failure_threshold,
            open_for: Duration::from_millis(cfg.circuit_open_ms),
            probes: cfg.circuit_half_open_probes,
            inner: Mutex::new(Inner {
                state: CircuitState::Closed,
                failures: 0,
                opens: 0,
                opened_at: Instant::now(),
                generation: 0,
                in_flight: 0,
                probe_successes: 0,
            }),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn transition(inner: &mut Inner, state: CircuitState) {
        inner.state = state;
        inner.generation += 1;
        inner.in_flight = 0;
        inner.probe_successes = 0;
        match state {
            CircuitState::Open => {
                inner.opens += 1;
                inner.opened_at = Instant::now();
            }
            CircuitState::Closed => inner.failures = 0,
            CircuitState::HalfOpen => {}
        }
    }

    /// Leave for one attempt, or `None` when the call must fail at once (open, or every probe slot taken). Returns the state change,
    /// if any, for the log.
    pub fn acquire(&self) -> (Option<Permit>, Option<CircuitState>) {
        let mut inner = self.lock();
        let mut changed = None;
        if inner.state == CircuitState::Open {
            if inner.opened_at.elapsed() < self.open_for {
                return (None, None);
            }
            Self::transition(&mut inner, CircuitState::HalfOpen);
            changed = Some(CircuitState::HalfOpen);
        }
        if inner.state == CircuitState::HalfOpen {
            if inner.in_flight >= self.probes {
                return (None, changed);
            }
            inner.in_flight += 1;
        }
        (Some(Permit { state: inner.state, generation: inner.generation }), changed)
    }

    /// Records an attempt; returns the state change, if any, for the log.
    pub fn record(&self, permit: Permit, failure: bool) -> Option<CircuitState> {
        let mut inner = self.lock();
        if permit.generation != inner.generation {
            return None;
        }
        if permit.state == CircuitState::HalfOpen {
            inner.in_flight = inner.in_flight.saturating_sub(1);
            if failure {
                Self::transition(&mut inner, CircuitState::Open);
                return Some(CircuitState::Open);
            }
            inner.probe_successes += 1;
            if inner.probe_successes >= self.probes {
                Self::transition(&mut inner, CircuitState::Closed);
                return Some(CircuitState::Closed);
            }
        } else if failure {
            inner.failures += 1;
            if inner.failures >= self.threshold {
                Self::transition(&mut inner, CircuitState::Open);
                return Some(CircuitState::Open);
            }
        } else {
            inner.failures = 0;
        }
        None
    }

    /// The attempt ended without a result (the caller gave up on it): frees its probe slot.
    pub fn release(&self, permit: Permit) {
        let mut inner = self.lock();
        if permit.state == CircuitState::HalfOpen && permit.generation == inner.generation {
            inner.in_flight = inner.in_flight.saturating_sub(1);
        }
    }

    /// Seconds until the circuit half-opens (at least 1).
    pub fn retry_after_seconds(&self) -> u64 {
        let inner = self.lock();
        let left = if inner.state == CircuitState::Open { self.open_for.saturating_sub(inner.opened_at.elapsed()) } else { Duration::ZERO };
        left.as_millis().div_ceil(1000).max(1).try_into().unwrap_or(u64::MAX)
    }

    /// The state the next call finds, the failures in a row and the openings.
    pub fn snapshot(&self) -> CircuitSnapshot {
        let inner = self.lock();
        let state = if inner.state == CircuitState::Open && inner.opened_at.elapsed() >= self.open_for {
            CircuitState::HalfOpen
        } else {
            inner.state
        };
        CircuitSnapshot { state, consecutive_failures: inner.failures, opens: inner.opens }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(threshold: u32, open_ms: u64, probes: u32) -> Resilience {
        Resilience {
            circuit_breaker: true,
            circuit_failure_threshold: threshold,
            circuit_open_ms: open_ms,
            circuit_half_open_probes: probes,
            ..Resilience::default()
        }
    }

    #[test]
    fn what_may_be_retried() {
        let keyed = Resilience { retry_non_idempotent: true, ..Resilience::default() };
        assert!(retry_eligible("GET", false, &Resilience::default()));
        assert!(retry_eligible("DELETE", false, &Resilience::default()));
        assert!(!retry_eligible("POST", true, &Resilience::default()), "a key alone is not enough");
        assert!(!retry_eligible("POST", false, &keyed), "the switch alone is not enough");
        assert!(retry_eligible("PATCH", true, &keyed));
    }

    #[test]
    fn the_backoff_is_jittered_under_its_cap() {
        let c = Resilience { retry_backoff_ms: 100, retry_max_backoff_ms: 250, ..Resilience::default() };
        for n in 1..=6 {
            let cap = [100, 200, 250, 250, 250, 250][n - 1];
            for _ in 0..50 {
                assert!(backoff(u32::try_from(n).unwrap_or(1), &c) <= Duration::from_millis(cap));
            }
        }
    }

    #[test]
    fn retry_after_reads_seconds_and_the_three_date_forms() {
        let now = UNIX_EPOCH + Duration::from_secs(784_111_777); // Sun, 06 Nov 1994 08:49:37 GMT
        assert_eq!(parse_retry_after("7", now), Some(Duration::from_secs(7)));
        for later in ["Sun, 06 Nov 1994 08:49:47 GMT", "Sunday, 06-Nov-94 08:49:47 GMT", "Sun Nov  6 08:49:47 1994"] {
            assert_eq!(parse_retry_after(later, now), Some(Duration::from_secs(10)), "{later}");
        }
        assert_eq!(parse_retry_after("Sun, 06 Nov 1994 08:00:00 GMT", now), Some(Duration::ZERO), "a past date: no wait");
        assert_eq!(parse_retry_after("soon", now), None);
        assert_eq!(parse_retry_after("-1", now), None);
    }

    #[test]
    fn the_breaker_opens_half_opens_and_closes() {
        let b = CircuitBreaker::new(&cfg(2, 50, 1));
        let fail = |b: &CircuitBreaker| {
            let (p, _) = b.acquire();
            b.record(p.unwrap_or(Permit { state: CircuitState::Closed, generation: u64::MAX }), true)
        };
        assert_eq!(fail(&b), None);
        assert_eq!(fail(&b), Some(CircuitState::Open));
        assert_eq!(b.acquire().0, None, "open: fails at once");
        assert!(b.retry_after_seconds() >= 1);
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(b.snapshot().state, CircuitState::HalfOpen);
        let (probe, changed) = b.acquire();
        assert_eq!(changed, Some(CircuitState::HalfOpen));
        assert_eq!(b.acquire().0, None, "one probe at a time");
        assert_eq!(b.record(probe.unwrap_or(Permit { state: CircuitState::Closed, generation: 0 }), false), Some(CircuitState::Closed));
        let s = b.snapshot();
        assert_eq!((s.state, s.consecutive_failures, s.opens), (CircuitState::Closed, 0, 1));
    }

    #[test]
    fn a_late_result_of_an_older_state_is_ignored() {
        let b = CircuitBreaker::new(&cfg(1, 10_000, 1));
        let (early, _) = b.acquire();
        let (other, _) = b.acquire();
        assert_eq!(b.record(other.unwrap_or(Permit { state: CircuitState::Closed, generation: 0 }), true), Some(CircuitState::Open));
        assert_eq!(b.record(early.unwrap_or(Permit { state: CircuitState::Closed, generation: 0 }), false), None);
        assert_eq!(b.snapshot().state, CircuitState::Open);
    }
}
