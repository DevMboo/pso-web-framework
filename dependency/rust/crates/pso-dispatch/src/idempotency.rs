//! Which events a consumer group already handled: an atomic claim on `<group>:<event id>`, renewed while the handler runs, then a
//! completion record kept for the retention window. A completion record is `1`, a claim `p:<owner>` with its own expiry: the same
//! values and scripts in every runtime, so replicas in different runtimes share the store.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use pso_redis::{Client, Options, RedisUrl, Reply};

use crate::DispatchError;

const CLAIM: &str = "local v = redis.call('GET', KEYS[1])
if v == '1' then return 'done' end
if v and v ~= ARGV[1] then return 'busy' end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 'claimed'";
const RENEW: &str = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0";
const COMPLETE: &str = "local v = redis.call('GET', KEYS[1])
if v and v ~= '1' and v ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], '1', 'PX', ARGV[2])
return 1";
const RELEASE: &str = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
const PREFIX: &str = "pso:idem:";

/// The answer to a claim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Claim {
    /// This owner holds the event now.
    Claimed,
    /// Another owner is handling it.
    Busy,
    /// It was handled already.
    Done,
}

/// The idempotency store of a service.
#[derive(Clone)]
pub enum Idempotency {
    /// One process only, forgotten on restart (tests and development).
    Memory(Arc<MemoryStore>),
    /// Shared and durable, in Redis (`pso:idem:<group>:<event id>`).
    Redis(Arc<Client>),
}

impl std::fmt::Debug for Idempotency {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Idempotency::Memory(_) => "Idempotency::Memory",
            Idempotency::Redis(_) => "Idempotency::Redis",
        })
    }
}

/// The in-process store.
#[derive(Debug)]
pub struct MemoryStore {
    entries: Mutex<HashMap<String, (String, Instant)>>,
    max_entries: usize,
}

impl Default for MemoryStore {
    fn default() -> MemoryStore {
        MemoryStore { entries: Mutex::new(HashMap::new()), max_entries: 100_000 }
    }
}

fn millis(d: Duration) -> String {
    d.as_millis().max(1).to_string()
}

impl Idempotency {
    /// The in-process store.
    pub fn memory() -> Idempotency {
        Idempotency::Memory(Arc::new(MemoryStore::default()))
    }

    /// The Redis store at `url`.
    ///
    /// # Errors
    /// `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE` when the URL cannot be used.
    pub fn redis(url: &str, ca_file: Option<&str>) -> Result<Idempotency, DispatchError> {
        let url = RedisUrl::parse(url)
            .map_err(|e| DispatchError::new("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", format!("the idempotency store URL: {e}")))?;
        let options = Options { ca_file: ca_file.map(Into::into), ca_setting: "PSO_DISPATCH_REDIS_CA_FILE", ..Options::default() };
        Ok(Idempotency::Redis(Arc::new(Client::new(url, options))))
    }

    async fn script(client: &Client, script: &str, key: &str, owner: &str, ttl: Option<Duration>) -> Result<Reply, DispatchError> {
        let full = format!("{PREFIX}{key}");
        let ttl = ttl.map(millis);
        let mut args: Vec<&[u8]> = vec![b"EVAL", script.as_bytes(), b"1", full.as_bytes(), owner.as_bytes()];
        if let Some(ttl) = &ttl {
            args.push(ttl.as_bytes());
        }
        client
            .command(&args)
            .await
            .map_err(|_| DispatchError::new("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", "the idempotency store did not answer"))
    }

    /// Claims `key` for `owner` for `lease`.
    ///
    /// # Errors
    /// `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE`: the event must not be treated as new.
    pub async fn claim(&self, key: &str, owner: &str, lease: Duration) -> Result<Claim, DispatchError> {
        let owner = format!("p:{owner}");
        match self {
            Idempotency::Memory(store) => Ok(store.claim(key, &owner, lease)),
            Idempotency::Redis(client) => match Self::script(client, CLAIM, key, &owner, Some(lease)).await?.as_text() {
                Some("done") => Ok(Claim::Done),
                Some("busy") => Ok(Claim::Busy),
                Some("claimed") => Ok(Claim::Claimed),
                _ => Err(DispatchError::new("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", "the idempotency store gave an unexpected answer")),
            },
        }
    }

    /// Extends the claim; false when it was lost.
    ///
    /// # Errors
    /// `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE`.
    pub async fn renew(&self, key: &str, owner: &str, lease: Duration) -> Result<bool, DispatchError> {
        let owner = format!("p:{owner}");
        match self {
            Idempotency::Memory(store) => Ok(store.renew(key, &owner, lease)),
            Idempotency::Redis(client) => Ok(Self::script(client, RENEW, key, &owner, Some(lease)).await?.as_i64() == Some(1)),
        }
    }

    /// Records the event as handled for `ttl`; false when another owner held it meanwhile.
    ///
    /// # Errors
    /// `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE`.
    pub async fn complete(&self, key: &str, owner: &str, ttl: Duration) -> Result<bool, DispatchError> {
        let owner = format!("p:{owner}");
        match self {
            Idempotency::Memory(store) => Ok(store.complete(key, &owner, ttl)),
            Idempotency::Redis(client) => Ok(Self::script(client, COMPLETE, key, &owner, Some(ttl)).await?.as_i64() == Some(1)),
        }
    }

    /// Gives the claim up (the handler failed: another attempt may take it).
    ///
    /// # Errors
    /// `PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE` (the lease then expires on its own).
    pub async fn release(&self, key: &str, owner: &str) -> Result<(), DispatchError> {
        let owner = format!("p:{owner}");
        match self {
            Idempotency::Memory(store) => {
                store.release(key, &owner);
                Ok(())
            }
            Idempotency::Redis(client) => Self::script(client, RELEASE, key, &owner, None).await.map(|_| ()),
        }
    }
}

impl MemoryStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, (String, Instant)>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn current(entries: &mut HashMap<String, (String, Instant)>, key: &str) -> Option<String> {
        match entries.get(key) {
            Some((_, until)) if *until <= Instant::now() => {
                entries.remove(key);
                None
            }
            Some((value, _)) => Some(value.clone()),
            None => None,
        }
    }

    fn claim(&self, key: &str, owner: &str, lease: Duration) -> Claim {
        let mut entries = self.lock();
        match Self::current(&mut entries, key).as_deref() {
            Some("1") => return Claim::Done,
            Some(v) if v != owner => return Claim::Busy,
            _ => {}
        }
        if entries.len() >= self.max_entries {
            entries.retain(|_, (_, until)| *until > Instant::now());
        }
        entries.insert(key.to_owned(), (owner.to_owned(), Instant::now() + lease));
        Claim::Claimed
    }

    fn renew(&self, key: &str, owner: &str, lease: Duration) -> bool {
        let mut entries = self.lock();
        if Self::current(&mut entries, key).as_deref() == Some(owner) {
            entries.insert(key.to_owned(), (owner.to_owned(), Instant::now() + lease));
            return true;
        }
        false
    }

    fn complete(&self, key: &str, owner: &str, ttl: Duration) -> bool {
        let mut entries = self.lock();
        if let Some(v) = Self::current(&mut entries, key)
            && v != "1"
            && v != owner
        {
            return false;
        }
        entries.insert(key.to_owned(), ("1".to_owned(), Instant::now() + ttl));
        true
    }

    fn release(&self, key: &str, owner: &str) {
        let mut entries = self.lock();
        if Self::current(&mut entries, key).as_deref() == Some(owner) {
            entries.remove(key);
        }
    }
}
