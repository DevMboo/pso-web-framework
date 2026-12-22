//! The retry policy of a consumer group: in-process back-off (the default) or delayed redelivery by the broker (`delayed`).
//!
//! The schedule, the tiers, the attempt header and the topology names are the same in every runtime
//! (`support/fixtures/contracts/dispatch/delayed-retry.json`), so a consumer group can move between runtimes with retries pending.

use std::collections::BTreeMap;

use crate::DispatchError;

/// The shortest delayed-redelivery delay.
pub const MIN_DELAY_MS: u64 = 100;
/// The longest delayed-redelivery delay (7 days).
pub const MAX_DELAY_MS: u64 = 7 * 24 * 3_600_000;
/// The most distinct delays of a schedule.
pub const MAX_TIERS: usize = 10;
/// The attempt a scheduled redelivery runs.
pub const ATTEMPT_HEADER: &str = "x-pso-attempt";
/// When a scheduled redelivery is due (Unix milliseconds).
pub const DUE_HEADER: &str = "x-pso-retry-due";
/// The consumer group a redelivery was scheduled for.
pub const GROUP_HEADER: &str = "x-pso-group";
/// The channel a redelivered or dead-lettered message came from.
pub const ORIGINAL_CHANNEL_HEADER: &str = "x-pso-original-channel";

/// Where a failed attempt is retried.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RetryMode {
    /// In the consumer, with the message unacknowledged meanwhile.
    #[default]
    Inline,
    /// Handed to the broker's delay topology; the consumer moves on.
    Delayed,
}

/// A validated retry policy.
#[derive(Clone, Debug, PartialEq)]
pub struct RetryPolicy {
    /// Inline or delayed.
    pub mode: RetryMode,
    /// Whether failed attempts are retried at all.
    pub enabled: bool,
    /// Every attempt counts, the first one included.
    pub max_attempts: u32,
    /// The first back-off delay.
    pub initial_delay_ms: u64,
    /// The longest back-off delay.
    pub max_delay_ms: u64,
    /// The back-off growth.
    pub multiplier: f64,
    /// Explicit delays after attempt 1, 2, ... (the last one repeats); empty means the back-off.
    pub delays: Vec<u64>,
}

impl Default for RetryPolicy {
    fn default() -> RetryPolicy {
        RetryPolicy {
            mode: RetryMode::Inline,
            enabled: true,
            max_attempts: 3,
            initial_delay_ms: 1000,
            max_delay_ms: 30_000,
            multiplier: 2.0,
            delays: Vec::new(),
        }
    }
}

/// `<int>(ms|s|m|h)` in milliseconds.
///
/// # Errors
/// A message naming the text when it is not a duration.
pub fn parse_duration_ms(text: &str) -> Result<u64, String> {
    let t = text.trim();
    let split = t.find(|c: char| !c.is_ascii_digit()).unwrap_or(t.len());
    let (digits, unit) = t.split_at(split);
    let factor = match unit {
        "ms" => 1,
        "s" => 1000,
        "m" => 60_000,
        "h" => 3_600_000,
        _ => 0,
    };
    match digits.parse::<u64>() {
        Ok(n) if factor > 0 && !digits.is_empty() => Ok(n.saturating_mul(factor)),
        _ => Err(format!("\"{text}\" is not a duration (<int>ms|s|m|h)")),
    }
}

impl RetryPolicy {
    /// Validates a policy; the delays are durations (`5s`).
    ///
    /// # Errors
    /// `PSO_DISPATCH_RETRY` with every problem.
    pub fn new(
        mode: &str,
        enabled: bool,
        max_attempts: u32,
        initial_delay_ms: u64,
        max_delay_ms: u64,
        multiplier: f64,
        delays: &[String],
    ) -> Result<RetryPolicy, DispatchError> {
        let mut problems = Vec::new();
        let mut parsed = Vec::new();
        for d in delays {
            match parse_duration_ms(d) {
                Ok(ms) => parsed.push(ms),
                Err(e) => problems.push(e),
            }
        }
        let mode = match mode {
            "inline" => RetryMode::Inline,
            "delayed" => RetryMode::Delayed,
            other => {
                problems.push(format!("retry mode \"{other}\" must be inline or delayed"));
                RetryMode::Inline
            }
        };
        for ms in &parsed {
            if !(MIN_DELAY_MS..=MAX_DELAY_MS).contains(ms) {
                problems.push(format!("retry delay {ms}ms must be between 100ms and 7 days"));
            }
        }
        let policy =
            RetryPolicy { mode, enabled, max_attempts: max_attempts.max(1), initial_delay_ms, max_delay_ms, multiplier, delays: parsed };
        if problems.is_empty() && mode == RetryMode::Delayed {
            let tiers = policy.tiers();
            if tiers.len() > MAX_TIERS {
                problems.push(format!("the retry schedule has {} distinct delays (at most {MAX_TIERS})", tiers.len()));
            }
            if let Some(ms) = tiers.iter().find(|ms| !(MIN_DELAY_MS..=MAX_DELAY_MS).contains(ms)) {
                problems.push(format!("retry delay {ms}ms must be between 100ms and 7 days"));
            }
        }
        if problems.is_empty() { Ok(policy) } else { Err(DispatchError::new("PSO_DISPATCH_RETRY", problems.join("; "))) }
    }

    /// Whether failures are handed to the broker.
    pub fn delayed(&self) -> bool {
        self.mode == RetryMode::Delayed
    }

    /// The delay after the failure of attempt `n` (n >= 1).
    #[allow(clippy::cast_precision_loss, reason = "delays are at most days in milliseconds, far below 2^52")]
    pub fn delay_for(&self, n: u32) -> u64 {
        if let Some(last) = self.delays.last() {
            return self.delays.get(n.saturating_sub(1) as usize).copied().unwrap_or(*last);
        }
        let exponent = i32::try_from(n.saturating_sub(1)).unwrap_or(i32::MAX);
        let raw = (self.initial_delay_ms as f64 * self.multiplier.powi(exponent) + 0.5).floor();
        let capped = raw.min(self.max_delay_ms as f64).max(0.0);
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "a non-negative value capped by max_delay_ms")]
        let ms = capped as u64;
        ms
    }

    /// The distinct delays, ascending: the delay queues or topics a delayed policy needs.
    pub fn tiers(&self) -> Vec<u64> {
        if !self.enabled || self.max_attempts <= 1 {
            return Vec::new();
        }
        let mut tiers: Vec<u64> = (1..self.max_attempts).map(|n| self.delay_for(n)).collect();
        tiers.sort_unstable();
        tiers.dedup();
        tiers
    }
}

/// The attempt a delivery runs: `x-pso-attempt` (2 or more) when it was scheduled for this group, else 1; never above `max_attempts`.
pub fn attempt_of(headers: &BTreeMap<String, String>, group: &str, max_attempts: u32) -> u32 {
    let mut n = 1;
    if let Some(raw) = headers.get(ATTEMPT_HEADER)
        && !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && headers.get(GROUP_HEADER).map(String::as_str) == Some(group)
    {
        n = raw.parse::<u32>().unwrap_or(u32::MAX).max(1);
    }
    n.clamp(1, max_attempts.max(1))
}

fn rabbit_death(k: &str) -> bool {
    k == "x-death" || k.starts_with("x-first-death-") || k.starts_with("x-last-death-")
}

/// The headers of a scheduled redelivery: the original ones (the `x-death` bookkeeping of `RabbitMQ` dropped) plus the retry headers.
pub fn retry_headers(
    original: &BTreeMap<String, String>,
    channel: &str,
    group: &str,
    next_attempt: u32,
    now_ms: u64,
    delay_ms: u64,
) -> BTreeMap<String, String> {
    let mut h: BTreeMap<String, String> = original
        .iter()
        .filter(|(k, _)| !rabbit_death(k) && ![ATTEMPT_HEADER, DUE_HEADER, GROUP_HEADER, ORIGINAL_CHANNEL_HEADER].contains(&k.as_str()))
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    h.insert(ATTEMPT_HEADER.to_owned(), next_attempt.to_string());
    h.insert(DUE_HEADER.to_owned(), (now_ms + delay_ms).to_string());
    h.insert(GROUP_HEADER.to_owned(), group.to_owned());
    h.insert(ORIGINAL_CHANNEL_HEADER.to_owned(), channel.to_owned());
    h
}

/// The sorted set holding the group's scheduled retries (Redis).
pub fn redis_delayed_key(channel: &str, group: &str) -> String {
    format!("{channel}:retry:{group}:delayed")
}

/// The stream the group's due retries are moved to (Redis).
pub fn redis_retry_stream(channel: &str, group: &str) -> String {
    format!("{channel}:retry:{group}")
}

/// The delay queue of one tier (`RabbitMQ`).
pub fn rabbitmq_retry_queue(prefix: &str, channel: &str, group: &str, delay_ms: u64) -> String {
    format!("{prefix}{channel}.{group}.retry.{delay_ms}")
}

/// The delay topic of one tier (Kafka).
pub fn kafka_retry_topic(channel: &str, group: &str, delay_ms: u64) -> String {
    format!("{channel}.{group}.retry-{delay_ms}ms")
}

/// The consumer group that reads the delay topics (Kafka).
pub fn kafka_retry_group(group: &str) -> String {
    format!("{group}.retry")
}
