//! `PSO_DISPATCH_*`: the Dispatch configuration of a service, with the rules every runtime applies.

use std::collections::BTreeMap;
use std::time::Duration;

use crate::retry::{RetryPolicy, parse_duration_ms};
use crate::trust::{DispatchTrust, TrustMode};

/// The providers a service may name. Only `memory` and `redis` run in the Rust runtime so far.
pub const PROVIDERS: [&str; 4] = ["memory", "redis", "rabbitmq", "kafka"];
const DEFAULT_BACKLOG_INTERVAL_MS: u64 = 15_000;
const DEFAULT_BACKLOG_TIMEOUT_MS: u64 = 2_000;

/// Where processed event ids are remembered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdempotencyStore {
    /// In the process: forgotten on restart (tests and development).
    Memory,
    /// In Redis, shared by every replica.
    Redis,
}

/// The Dispatch settings of one service.
#[derive(Clone, Debug)]
pub struct DispatchSettings {
    /// `PSO_DISPATCH_ENABLED`.
    pub enabled: bool,
    /// `PSO_DISPATCH_PROVIDER`.
    pub provider: String,
    /// `PSO_DISPATCH_REDIS_URL` (or `REDIS_URL`); it may carry a password, so it is never logged.
    pub redis_url: String,
    /// `PSO_DISPATCH_REDIS_CA_FILE`: a private authority for `rediss://`.
    pub redis_ca_file: Option<String>,
    /// `PSO_DISPATCH_RABBITMQ_URL` (or `RABBITMQ_URL`); it may carry a password, so it is never logged.
    pub rabbitmq_url: String,
    /// `PSO_DISPATCH_RABBITMQ_CA_FILE`: a private authority for `amqps://`.
    pub rabbitmq_ca_file: Option<String>,
    /// The Kafka brokers (`PSO_DISPATCH_KAFKA_*`).
    pub kafka: KafkaSettings,
    /// `PSO_DISPATCH_CONCURRENCY`: messages one consumer group handles at once.
    pub concurrency: u32,
    /// `PSO_DISPATCH_BATCH_SIZE`: messages read at once.
    pub batch_size: u32,
    /// The retry policy (`PSO_DISPATCH_RETRY_*`).
    pub retry: RetryPolicy,
    /// Whether a message that cannot be handled goes to `<channel>.dlq` (otherwise it is dropped and logged).
    pub dead_letter: bool,
    /// The largest message accepted.
    pub max_message_bytes: usize,
    /// `PSO_DISPATCH_IDEMPOTENCY_STORE`.
    pub idempotency_store: IdempotencyStore,
    /// `PSO_DISPATCH_IDEMPOTENCY_REDIS_URL` (default: the Dispatch Redis).
    pub idempotency_redis_url: String,
    /// How long a processed event id is remembered.
    pub idempotency_ttl: Duration,
    /// How long a claim on an event id lasts without renewal.
    pub idempotency_lease: Duration,
    /// How long `stop` waits for handlers that are running.
    pub shutdown_timeout: Duration,
    /// `PSO_DISPATCH_OUTBOX_ENABLED`: the relay publishes `pso_outbox` rows.
    pub outbox_enabled: bool,
    /// Rows the relay publishes per pass.
    pub outbox_batch_size: u32,
    /// Attempts before the relay gives a row up.
    pub outbox_max_attempts: u32,
    /// How often the relay looks for rows.
    pub outbox_poll: Duration,
    /// `PSO_DISPATCH_BACKLOG_INTERVAL`: consumer lag and dead-letter depth sampling (zero: off).
    pub backlog_interval: Duration,
    /// `PSO_DISPATCH_BACKLOG_TIMEOUT`: the deadline of each broker question of a sample.
    pub backlog_timeout: Duration,
    /// `PSO_DISPATCH_TRUST_MODE`, `PSO_DISPATCH_SIGNING_KEY`, `PSO_DISPATCH_TRUST_KEY_<SERVICE>`.
    pub trust: DispatchTrust,
}

impl Default for DispatchSettings {
    fn default() -> DispatchSettings {
        DispatchSettings {
            enabled: false,
            provider: "memory".to_owned(),
            redis_url: String::new(),
            redis_ca_file: None,
            rabbitmq_url: String::new(),
            rabbitmq_ca_file: None,
            kafka: KafkaSettings::default(),
            concurrency: 1,
            batch_size: 10,
            retry: RetryPolicy::default(),
            dead_letter: true,
            max_message_bytes: crate::envelope::MAX_BYTES,
            idempotency_store: IdempotencyStore::Memory,
            idempotency_redis_url: String::new(),
            idempotency_ttl: Duration::from_hours(24),
            idempotency_lease: Duration::from_secs(30),
            shutdown_timeout: Duration::from_secs(10),
            outbox_enabled: false,
            outbox_batch_size: 50,
            outbox_max_attempts: 20,
            outbox_poll: Duration::from_secs(1),
            backlog_interval: Duration::from_millis(DEFAULT_BACKLOG_INTERVAL_MS),
            backlog_timeout: Duration::from_millis(DEFAULT_BACKLOG_TIMEOUT_MS),
            trust: DispatchTrust::default(),
        }
    }
}

fn truthy(v: &str) -> Option<bool> {
    match v.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" | "on" => Some(true),
        "false" | "0" | "no" | "off" | "" => Some(false),
        _ => None,
    }
}

fn duration_ms(v: &str) -> Result<u64, String> {
    let v = v.trim();
    if !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()) {
        return v.parse::<u64>().map_err(|e| e.to_string());
    }
    parse_duration_ms(v)
}

fn list(v: Option<&String>) -> Vec<String> {
    v.map_or_else(Vec::new, |v| v.split(',').map(str::trim).filter(|x| !x.is_empty()).map(str::to_owned).collect())
}

/// The Kafka brokers of Dispatch.
#[derive(Clone, Debug, Default)]
pub struct KafkaSettings {
    /// `PSO_DISPATCH_KAFKA_BROKERS` (or `KAFKA_BROKERS`): the bootstrap brokers, `host:port,host:port`.
    pub brokers: String,
    /// `PSO_DISPATCH_KAFKA_SSL`: TLS to every broker.
    pub tls: bool,
    /// `PSO_DISPATCH_KAFKA_CA_FILE`: a private authority for the brokers' certificates.
    pub ca_file: Option<String>,
}

impl KafkaSettings {
    fn read(r: &mut Reader<'_>) -> KafkaSettings {
        KafkaSettings {
            brokers: r.get("PSO_DISPATCH_KAFKA_BROKERS").or_else(|| r.get("KAFKA_BROKERS")).cloned().unwrap_or_default(),
            tls: r.flag("PSO_DISPATCH_KAFKA_SSL", false),
            ca_file: r.get("PSO_DISPATCH_KAFKA_CA_FILE").cloned(),
        }
    }
}

struct Reader<'a> {
    env: &'a BTreeMap<String, String>,
    problems: Vec<String>,
}

impl Reader<'_> {
    fn get(&self, name: &str) -> Option<&String> {
        self.env.get(name).filter(|v| !v.trim().is_empty())
    }

    fn flag(&mut self, name: &str, default: bool) -> bool {
        match self.get(name).map(|v| truthy(v)) {
            None => default,
            Some(Some(b)) => b,
            Some(None) => {
                self.problems.push(format!("{name} must be true or false"));
                default
            }
        }
    }

    fn number(&mut self, name: &str, default: u32, min: u32, max: u32) -> u32 {
        match self.get(name) {
            None => default,
            Some(v) => match v.trim().parse::<u32>() {
                Ok(n) if (min..=max).contains(&n) => n,
                _ => {
                    self.problems.push(format!("{name} must be a whole number between {min} and {max}"));
                    default
                }
            },
        }
    }
}

impl DispatchSettings {
    /// Reads the settings; `production` applies the production rules (publisher authentication, no in-memory stores).
    ///
    /// # Errors
    /// Every problem, each naming its variable.
    pub fn from_env(env: &BTreeMap<String, String>, service: &str, production: bool) -> Result<DispatchSettings, Vec<String>> {
        let mut r = Reader { env, problems: Vec::new() };
        let enabled = r.flag("PSO_DISPATCH_ENABLED", false);
        let provider = r
            .get("PSO_DISPATCH_PROVIDER")
            .map_or_else(|| if enabled { String::new() } else { "memory".to_owned() }, |v| v.trim().to_ascii_lowercase());
        let redis_url = r.get("PSO_DISPATCH_REDIS_URL").or_else(|| r.get("REDIS_URL")).cloned().unwrap_or_default();
        let rabbitmq_url = r.get("PSO_DISPATCH_RABBITMQ_URL").or_else(|| r.get("RABBITMQ_URL")).cloned().unwrap_or_default();
        let kafka = KafkaSettings::read(&mut r);
        let mode_text = r.get("PSO_DISPATCH_TRUST_MODE").map_or_else(|| "off".to_owned(), |v| v.trim().to_ascii_lowercase());
        let mode = TrustMode::parse(&mode_text).unwrap_or_else(|| {
            r.problems.push("PSO_DISPATCH_TRUST_MODE must be one of off, permissive, required".to_owned());
            TrustMode::Off
        });
        let mut trust_problems = Vec::new();
        let trust = DispatchTrust::from_env(env, service, mode, &mut trust_problems);
        r.problems.extend(trust_problems);
        let concurrency = r.number("PSO_DISPATCH_CONCURRENCY", 1, 1, 256);
        let batch_size = r.number("PSO_DISPATCH_BATCH_SIZE", 10, 1, 1000);
        let max_attempts = r.number("PSO_DISPATCH_RETRY_MAX_ATTEMPTS", 3, 0, 100);
        let initial_delay = r.number("PSO_DISPATCH_RETRY_INITIAL_DELAY_MS", 1000, 1, 3_600_000);
        let retry_mode = r.get("PSO_DISPATCH_RETRY_MODE").map_or_else(|| "inline".to_owned(), |v| v.trim().to_ascii_lowercase());
        let retry_delays = list(r.get("PSO_DISPATCH_RETRY_DELAYS"));
        let retry = match RetryPolicy::new(
            &retry_mode,
            max_attempts > 0,
            max_attempts.max(1),
            u64::from(initial_delay),
            30_000,
            2.0,
            &retry_delays,
        ) {
            Ok(policy) => policy,
            Err(e) => {
                if enabled {
                    r.problems.push(format!("PSO_DISPATCH_RETRY_MODE / PSO_DISPATCH_RETRY_DELAYS: {}", e.message));
                }
                RetryPolicy::default()
            }
        };
        let store_text = r
            .get("PSO_DISPATCH_IDEMPOTENCY_STORE")
            .map_or_else(|| if provider == "redis" { "redis".to_owned() } else { "memory".to_owned() }, |v| v.trim().to_ascii_lowercase());
        let idempotency_store = idempotency_store(&store_text, enabled, &mut r.problems);
        let idempotency_redis_url = r.get("PSO_DISPATCH_IDEMPOTENCY_REDIS_URL").cloned().unwrap_or_else(|| redis_url.clone());
        let outbox_enabled = r.flag("PSO_DISPATCH_OUTBOX_ENABLED", false);
        let (backlog_interval, backlog_timeout) = {
            let interval = r.get("PSO_DISPATCH_BACKLOG_INTERVAL").cloned();
            let timeout = r.get("PSO_DISPATCH_BACKLOG_TIMEOUT").cloned();
            backlog_settings(interval.as_deref(), timeout.as_deref(), &mut r.problems)
        };
        let redis_ca_file = r.get("PSO_DISPATCH_REDIS_CA_FILE").cloned();
        let rabbitmq_ca_file = r.get("PSO_DISPATCH_RABBITMQ_CA_FILE").cloned();
        if enabled {
            if production && mode == TrustMode::Off && r.get("PSO_DISPATCH_ALLOW_UNAUTHENTICATED").map(String::as_str) != Some("true") {
                r.problems.push("production requires publisher authentication: set PSO_DISPATCH_TRUST_MODE to \"required\" (or \"permissive\" while migrating) with PSO_DISPATCH_SIGNING_KEY on publishers and PSO_DISPATCH_TRUST_KEY_<SERVICE> on consumers. To keep a legacy installation running unauthenticated, set PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true (insecure)".to_owned());
            }
            let url = match provider.as_str() {
                "rabbitmq" => &rabbitmq_url,
                "kafka" => &kafka.brokers,
                _ => &redis_url,
            };
            r.problems.extend(provider_problem(&provider, url, production));
            r.problems.extend(store_problem(idempotency_store, &idempotency_redis_url, production));
        }
        if !r.problems.is_empty() {
            return Err(r.problems);
        }
        Ok(DispatchSettings {
            enabled,
            provider,
            redis_url,
            redis_ca_file,
            rabbitmq_url,
            rabbitmq_ca_file,
            kafka,
            concurrency,
            batch_size,
            retry,
            idempotency_store,
            idempotency_redis_url,
            outbox_enabled,
            backlog_interval,
            backlog_timeout,
            trust,
            ..DispatchSettings::default()
        })
    }
}

/// The store of `PSO_DISPATCH_IDEMPOTENCY_STORE`; a problem is reported only when Dispatch is enabled.
fn idempotency_store(text: &str, enabled: bool, problems: &mut Vec<String>) -> IdempotencyStore {
    let problem = match text {
        "redis" => return IdempotencyStore::Redis,
        "memory" => return IdempotencyStore::Memory,
        "database" => "PSO_DISPATCH_IDEMPOTENCY_STORE=database is not available in the experimental Rust runtime yet: use redis",
        _ => "PSO_DISPATCH_IDEMPOTENCY_STORE must be memory, redis or database",
    };
    if enabled {
        problems.push(problem.to_owned());
    }
    IdempotencyStore::Memory
}

/// The problem of the provider of an enabled Dispatch, if any; `url` is the provider's URL (Kafka: its broker list).
fn provider_problem(provider: &str, url: &str, production: bool) -> Option<String> {
    match provider {
        "memory" if production => Some("PSO_DISPATCH_PROVIDER=memory is a test transport: it is refused in production".to_owned()),
        "memory" => None,
        "redis" if url.is_empty() => Some("PSO_DISPATCH_REDIS_URL (or REDIS_URL) is required for the redis provider".to_owned()),
        "redis" => pso_redis::RedisUrl::parse(url).err().map(|e| format!("PSO_DISPATCH_REDIS_URL: {e}")),
        "rabbitmq" if url.is_empty() => {
            Some("PSO_DISPATCH_RABBITMQ_URL (or RABBITMQ_URL) is required for the rabbitmq provider".to_owned())
        }
        "rabbitmq" => pso_amqp::AmqpUrl::parse(url).err().map(|e| format!("PSO_DISPATCH_RABBITMQ_URL: {e}")),
        "kafka" if url.is_empty() => Some("PSO_DISPATCH_KAFKA_BROKERS (or KAFKA_BROKERS) is required for the kafka provider".to_owned()),
        "kafka" => pso_kafka::Brokers::parse(url).err().map(|e| format!("PSO_DISPATCH_KAFKA_BROKERS: {e}")),
        _ => Some(format!("PSO_DISPATCH_PROVIDER must be one of {} when PSO_DISPATCH_ENABLED=true", PROVIDERS.join(", "))),
    }
}

/// The problem of the idempotency store of an enabled Dispatch, if any.
fn store_problem(store: IdempotencyStore, url: &str, production: bool) -> Option<String> {
    match store {
        IdempotencyStore::Memory if production => {
            Some("PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis or database in production".to_owned())
        }
        IdempotencyStore::Redis if pso_redis::RedisUrl::parse(url).is_err() => Some(
            "PSO_DISPATCH_IDEMPOTENCY_REDIS_URL (or PSO_DISPATCH_REDIS_URL) must be a redis:// or rediss:// URL for the redis idempotency store"
                .to_owned(),
        ),
        _ => None,
    }
}

/// `PSO_DISPATCH_BACKLOG_INTERVAL` (default 15s; 0s = off; else 1s..1h) and `PSO_DISPATCH_BACKLOG_TIMEOUT` (default min(2s, interval);
/// 100ms..30s and not longer than the interval).
fn backlog_settings(interval: Option<&str>, timeout: Option<&str>, problems: &mut Vec<String>) -> (Duration, Duration) {
    let defaults = (Duration::from_millis(DEFAULT_BACKLOG_INTERVAL_MS), Duration::from_millis(DEFAULT_BACKLOG_TIMEOUT_MS));
    let Ok(iv) = interval.map_or(Ok(DEFAULT_BACKLOG_INTERVAL_MS), duration_ms) else {
        problems.push("PSO_DISPATCH_BACKLOG_INTERVAL must be a duration (0s = off, else between 1s and 1h)".to_owned());
        return defaults;
    };
    let default_timeout = if iv > 0 { DEFAULT_BACKLOG_TIMEOUT_MS.min(iv) } else { DEFAULT_BACKLOG_TIMEOUT_MS };
    let Ok(tv) = timeout.map_or(Ok(default_timeout), duration_ms) else {
        problems.push("PSO_DISPATCH_BACKLOG_TIMEOUT must be a duration between 100ms and 30s".to_owned());
        return (Duration::from_millis(iv), Duration::from_millis(default_timeout));
    };
    if iv != 0 && !(1000..=3_600_000).contains(&iv) {
        problems.push("PSO_DISPATCH_BACKLOG_INTERVAL must be 0s (off) or between 1s and 1h".to_owned());
    } else if iv != 0 && !(100..=30_000.min(iv)).contains(&tv) {
        problems.push(
            "PSO_DISPATCH_BACKLOG_TIMEOUT must be between 100ms and 30s and not longer than PSO_DISPATCH_BACKLOG_INTERVAL".to_owned(),
        );
    }
    (Duration::from_millis(iv), Duration::from_millis(tv))
}
