//! The transactional outbox, with the table and guarantees of every other runtime (`pso_outbox`).
//!
//! The service stores the event in the SAME database transaction that changes its data ([`Dispatch::store`]); a relay
//! ([`OutboxRelay`]) publishes pending rows afterwards and marks them published only after the broker acknowledged them. An event is
//! never lost once its transaction committed; it may be published more than once (a crash between the acknowledgement and the
//! update), always with the same event id, so consumers deduplicate on it. Several relays may run at once: rows are locked with
//! `FOR UPDATE SKIP LOCKED`, never shared.
//!
//! A row the relay gave up on (`failed_at` set after the maximum number of attempts) is kept. Once the cause is fixed an operator
//! replays it ([`replay_failed`]): the row becomes pending again (`attempts` 0, `last_error` and `failed_at` cleared, due now) and the
//! relay publishes it as usual, with the same event id. Only failed, unpublished rows are replayed; anything else is left untouched.
//!
//! The timestamps are `TIMESTAMP` columns in UTC, written by the database clock (`now() AT TIME ZONE 'UTC'`), as in the other
//! runtimes' tables.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use pso_core::Timestamp;
use pso_data::{Connection, DataError, Pool, Transaction};
use pso_json::Value;
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use crate::DispatchError;
use crate::engine::{Dispatch, PublishOptions};

/// The table and its pending index, identical in every runtime (the migration `pso dispatch:outbox` writes).
pub const TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS pso_outbox (
    id              VARCHAR(128) PRIMARY KEY,
    channel         VARCHAR(100)  NOT NULL,
    event_key       VARCHAR(256),
    envelope        TEXT          NOT NULL,
    created_at      TIMESTAMP     NOT NULL,
    attempts        INTEGER       NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMP     NOT NULL,
    last_error      VARCHAR(200),
    published_at    TIMESTAMP,
    failed_at       TIMESTAMP
);
CREATE INDEX IF NOT EXISTS pso_outbox_pending ON pso_outbox (next_attempt_at) WHERE published_at IS NULL AND failed_at IS NULL;";

const LOG: &str = "pso.outbox";
const NOW: &str = "(now() AT TIME ZONE 'UTC')";
/// The longest delay between two attempts of one row.
const MAX_BACKOFF_MS: u64 = 300_000;
/// The deadline of one relayed publish.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(15);
/// The most ids one replay accepts.
pub const MAX_REPLAY_IDS: usize = 1000;
const LAST_ERROR_LENGTH: usize = 200;

fn store_error(e: &DataError) -> DispatchError {
    DispatchError::new("PSO_DISPATCH_OUTBOX_STORE", format!("the outbox table could not be used: {e}"))
}

impl Dispatch {
    /// Validates the event and stores its canonical bytes in `tx`, the transaction that changes the data; returns the event id.
    /// The relay publishes it once the transaction committed (signed then, over the stored bytes); a rollback discards it.
    ///
    /// Taking the transaction is what makes the event commit with the data: there is no way to store an event outside one.
    ///
    /// # Errors
    /// The errors of [`Dispatch::prepare`], and `PSO_DISPATCH_OUTBOX_STORE` when the row could not be written (no `pso_outbox`
    /// table: run its migration).
    pub async fn store(
        &self,
        tx: &mut Transaction<'_>,
        event: &str,
        payload: Value,
        options: &PublishOptions,
    ) -> Result<String, DispatchError> {
        let prepared = self.prepare(event, payload, options)?;
        let envelope = String::from_utf8(prepared.body)
            .map_err(|_| DispatchError::new("PSO_DISPATCH_ENVELOPE_INVALID", "the canonical envelope is not UTF-8"))?;
        let id = prepared.envelope.id;
        let sql = format!(
            "INSERT INTO pso_outbox (id, channel, event_key, envelope, created_at, attempts, next_attempt_at) \
             VALUES ($1, $2, $3, $4, {NOW}, 0, {NOW})"
        );
        tx.execute(&sql, &[&id, &prepared.channel, &prepared.key, &envelope]).await.map_err(|e| store_error(&e))?;
        Ok(id)
    }
}

/// How the relay works (`PSO_DISPATCH_OUTBOX_*`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RelaySettings {
    /// The rows of one pass.
    pub batch_size: u32,
    /// The attempts after which a row is given up (`failed_at` set).
    pub max_attempts: u32,
    /// The wait between two passes that found less than a batch.
    pub poll: Duration,
    /// The first back-off: the delay after attempt `n` is `min(300 s, backoff * 2^min(n, 8))`.
    pub backoff: Duration,
}

impl Default for RelaySettings {
    fn default() -> RelaySettings {
        RelaySettings { batch_size: 50, max_attempts: 20, poll: Duration::from_secs(1), backoff: Duration::from_secs(2) }
    }
}

impl RelaySettings {
    /// The relay settings of a service's Dispatch settings.
    #[must_use]
    pub fn of(settings: &crate::DispatchSettings) -> RelaySettings {
        RelaySettings {
            batch_size: settings.outbox_batch_size.max(1),
            max_attempts: settings.outbox_max_attempts.max(1),
            poll: settings.outbox_poll,
            ..RelaySettings::default()
        }
    }

    /// The delay before the next attempt of a row that failed `attempts` times.
    #[must_use]
    pub fn delay_after(&self, attempts: u32) -> Duration {
        let factor = 1u64 << attempts.min(8);
        let base = u64::try_from(self.backoff.as_millis()).unwrap_or(u64::MAX);
        Duration::from_millis(base.saturating_mul(factor).min(MAX_BACKOFF_MS))
    }
}

/// The relay's counters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RelayCounts {
    /// Rows published and marked.
    pub relayed: u64,
    /// Failed attempts (each is retried later, or given up).
    pub failures: u64,
    /// Rows given up after the maximum number of attempts.
    pub gave_up: u64,
}

struct RelayInner {
    dispatch: Dispatch,
    pool: Pool,
    settings: RelaySettings,
    relayed: AtomicU64,
    failures: AtomicU64,
    gave_up: AtomicU64,
    running: AtomicBool,
    wake: Notify,
}

/// Publishes the pending rows of `pso_outbox`.
#[derive(Clone)]
pub struct OutboxRelay {
    inner: Arc<RelayInner>,
    task: Arc<std::sync::Mutex<Option<JoinHandle<()>>>>,
}

impl std::fmt::Debug for OutboxRelay {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutboxRelay").field("settings", &self.inner.settings).field("counts", &self.counts()).finish_non_exhaustive()
    }
}

struct Pending {
    id: String,
    channel: String,
    key: Option<String>,
    envelope: String,
    attempts: u32,
}

impl OutboxRelay {
    /// A relay of `dispatch`'s outbox rows in `pool`'s database.
    #[must_use]
    pub fn new(dispatch: Dispatch, pool: Pool, settings: RelaySettings) -> OutboxRelay {
        OutboxRelay {
            inner: Arc::new(RelayInner {
                dispatch,
                pool,
                settings,
                relayed: AtomicU64::new(0),
                failures: AtomicU64::new(0),
                gave_up: AtomicU64::new(0),
                running: AtomicBool::new(false),
                wake: Notify::new(),
            }),
            task: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    /// The counters so far.
    #[must_use]
    pub fn counts(&self) -> RelayCounts {
        RelayCounts {
            relayed: self.inner.relayed.load(Ordering::Relaxed),
            failures: self.inner.failures.load(Ordering::Relaxed),
            gave_up: self.inner.gave_up.load(Ordering::Relaxed),
        }
    }

    /// One pass: locks up to a batch of due rows, publishes each and records the outcome, in one transaction. Returns the rows
    /// published.
    ///
    /// # Errors
    /// `PSO_DISPATCH_OUTBOX_STORE` when the database failed (nothing is lost: the rows stay pending).
    pub async fn relay_once(&self) -> Result<usize, DispatchError> {
        let inner = &self.inner;
        let mut db = inner.pool.get().await.map_err(|e| store_error(&e))?;
        let mut tx = db.transaction().await.map_err(|e| store_error(&e))?;
        let rows = pending(&mut tx, inner.settings.batch_size).await.map_err(|e| store_error(&e))?;
        let mut done = 0;
        for row in rows {
            // signed at relay time over the exact bytes sent, like a direct publish
            let sent = inner.dispatch.send(&row.channel, row.envelope.as_bytes(), row.key.as_deref(), &row.id, Some(PUBLISH_TIMEOUT)).await;
            match sent {
                Ok(_) => {
                    tx.execute(&format!("UPDATE pso_outbox SET published_at = {NOW} WHERE id = $1"), &[&row.id])
                        .await
                        .map_err(|e| store_error(&e))?;
                    inner.relayed.fetch_add(1, Ordering::Relaxed);
                    done += 1;
                }
                Err(e) => self.failed(&mut tx, &row, e.code).await.map_err(|e| store_error(&e))?,
            }
        }
        tx.commit().await.map_err(|e| store_error(&e))?;
        Ok(done)
    }

    async fn failed(&self, tx: &mut Transaction<'_>, row: &Pending, error: &str) -> Result<(), DataError> {
        let inner = &self.inner;
        let attempts = row.attempts.saturating_add(1);
        inner.failures.fetch_add(1, Ordering::Relaxed);
        let error: String = error.chars().take(LAST_ERROR_LENGTH).collect();
        let attempts_sql = i32::try_from(attempts).unwrap_or(i32::MAX);
        if attempts >= inner.settings.max_attempts {
            inner.gave_up.fetch_add(1, Ordering::Relaxed);
            inner.dispatch.logger().error(
                LOG,
                "outbox event given up after the maximum number of attempts",
                &[
                    ("id", Value::from(row.id.as_str())),
                    ("channel", Value::from(row.channel.as_str())),
                    ("attempts", Value::from(i64::from(attempts))),
                ],
            );
            let sql = format!("UPDATE pso_outbox SET attempts = $2, last_error = $3, failed_at = {NOW} WHERE id = $1");
            tx.execute(&sql, &[&row.id, &attempts_sql, &error]).await?;
        } else {
            let delay = i64::try_from(inner.settings.delay_after(attempts).as_millis()).unwrap_or(i64::MAX);
            let sql = format!(
                "UPDATE pso_outbox SET attempts = $2, last_error = $3, next_attempt_at = {NOW} + ($4::float8 * interval '1 millisecond') \
                 WHERE id = $1"
            );
            tx.execute(&sql, &[&row.id, &attempts_sql, &error, &delay]).await?;
        }
        Ok(())
    }

    /// Starts relaying in the background until [`OutboxRelay::stop`]. A failed pass (database unavailable) is logged and retried at
    /// the next poll.
    pub fn start(&self) {
        let mut task = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if task.is_some() {
            return;
        }
        self.inner.running.store(true, Ordering::SeqCst);
        let relay = self.clone();
        *task = Some(tokio::spawn(async move { relay.run().await }));
    }

    async fn run(&self) {
        let inner = &self.inner;
        while inner.running.load(Ordering::SeqCst) {
            let done = match self.relay_once().await {
                Ok(n) => n,
                Err(e) => {
                    inner.dispatch.logger().warn(LOG, "outbox relay pass failed", &[("error", Value::from(e.code))]);
                    0
                }
            };
            if done < inner.settings.batch_size as usize {
                tokio::select! {
                    () = tokio::time::sleep(inner.settings.poll) => {}
                    () = inner.wake.notified() => {}
                }
            }
        }
    }

    /// Stops relaying: the pass in progress finishes (its transaction commits), then the task ends.
    pub async fn stop(&self) {
        self.inner.running.store(false, Ordering::SeqCst);
        self.inner.wake.notify_one();
        let task = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some(task) = task
            && tokio::time::timeout(PUBLISH_TIMEOUT + Duration::from_secs(5), task).await.is_err()
        {
            self.inner.dispatch.logger().warn(LOG, "outbox relay did not stop in time", &[]);
        }
    }
}

async fn pending(tx: &mut Transaction<'_>, limit: u32) -> Result<Vec<Pending>, DataError> {
    let sql = format!(
        "SELECT id, channel, event_key, envelope, attempts FROM pso_outbox \
         WHERE published_at IS NULL AND failed_at IS NULL AND next_attempt_at <= {NOW} \
         ORDER BY created_at, id LIMIT $1 FOR UPDATE SKIP LOCKED"
    );
    let limit = i64::from(limit);
    let mut out = Vec::new();
    for row in tx.query(&sql, &[&limit]).await? {
        let attempts: i32 = row.get("attempts")?;
        out.push(Pending {
            id: row.get("id")?,
            channel: row.get("channel")?,
            key: row.get("event_key")?,
            envelope: row.get("envelope")?,
            attempts: u32::try_from(attempts).unwrap_or(0),
        });
    }
    Ok(out)
}

/// A row the relay gave up on, as an operator sees it: never the envelope (it holds the payload).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FailedRow {
    /// The event id.
    pub id: String,
    /// The channel.
    pub channel: String,
    /// The attempts made.
    pub attempts: u32,
    /// The last failure (an error code).
    pub last_error: Option<String>,
    /// When the event was stored.
    pub created_at: Timestamp,
    /// When the relay gave up.
    pub failed_at: Timestamp,
}

/// The failed rows, most recent first.
///
/// # Errors
/// `PSO_DISPATCH_OUTBOX_STORE`.
pub async fn list_failed(db: &mut Connection, limit: u32) -> Result<Vec<FailedRow>, DispatchError> {
    let sql = "SELECT id, channel, attempts, last_error, created_at AT TIME ZONE 'UTC' AS created_at, \
               failed_at AT TIME ZONE 'UTC' AS failed_at FROM pso_outbox \
               WHERE failed_at IS NOT NULL AND published_at IS NULL ORDER BY failed_at DESC, id LIMIT $1";
    let limit = i64::from(limit);
    let rows = db.query(sql, &[&limit]).await.map_err(|e| store_error(&e))?;
    rows.iter()
        .map(|row| {
            let attempts: i32 = row.get("attempts")?;
            Ok(FailedRow {
                id: row.get("id")?,
                channel: row.get("channel")?,
                attempts: u32::try_from(attempts).unwrap_or(0),
                last_error: row.get("last_error")?,
                created_at: row.get("created_at")?,
                failed_at: row.get("failed_at")?,
            })
        })
        .collect::<Result<_, DataError>>()
        .map_err(|e| store_error(&e))
}

/// What a replay did: `replayed` rows are pending again; `skipped` are requested ids that were not failed (unknown, still pending or
/// already published) and were left untouched.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReplayResult {
    /// The ids made pending again, sorted.
    pub replayed: Vec<String>,
    /// The requested ids left untouched, sorted.
    pub skipped: Vec<String>,
}

/// Makes failed rows pending again: the ones in `ids`, or every failed row when `ids` is `None`. Writes an audit line (ids and
/// counts only, never a payload).
///
/// # Errors
/// `PSO_DISPATCH_OUTBOX_REPLAY` for more than [`MAX_REPLAY_IDS`] ids, and `PSO_DISPATCH_OUTBOX_STORE`.
pub async fn replay_failed(
    db: &mut Connection,
    ids: Option<&[String]>,
    logger: &pso_core::log::Logger,
) -> Result<ReplayResult, DispatchError> {
    let base = format!(
        "UPDATE pso_outbox SET attempts = 0, last_error = NULL, failed_at = NULL, next_attempt_at = {NOW} \
         WHERE failed_at IS NOT NULL AND published_at IS NULL"
    );
    let rows = match ids {
        None => db.query(&format!("{base} RETURNING id"), &[]).await,
        Some([]) => Ok(Vec::new()),
        Some(ids) if ids.len() > MAX_REPLAY_IDS => {
            return Err(DispatchError::new("PSO_DISPATCH_OUTBOX_REPLAY", format!("at most {MAX_REPLAY_IDS} ids are replayed at once")));
        }
        Some(ids) => {
            let placeholders: Vec<String> = (1..=ids.len()).map(|i| format!("${i}")).collect();
            let params: Vec<&dyn pso_data::ToSql> = ids.iter().map(|id| id as &dyn pso_data::ToSql).collect();
            db.query(&format!("{base} AND id IN ({}) RETURNING id", placeholders.join(", ")), &params).await
        }
    }
    .map_err(|e| store_error(&e))?;
    let mut replayed = rows.iter().map(|r| r.get::<String>("id")).collect::<Result<Vec<_>, _>>().map_err(|e| store_error(&e))?;
    replayed.sort();
    let mut skipped: Vec<String> = ids.unwrap_or_default().iter().filter(|id| replayed.binary_search(id).is_err()).cloned().collect();
    skipped.sort();
    skipped.dedup();
    let list = |v: &[String]| Value::Array(v.iter().map(|s| Value::from(s.as_str())).collect());
    logger.warn(
        LOG,
        "outbox events replayed by an operator",
        &[
            ("replayed", list(&replayed)),
            ("count", Value::from(i64::try_from(replayed.len()).unwrap_or(i64::MAX))),
            ("skipped", list(&skipped)),
            ("scope", Value::from(if ids.is_none() { "all failed" } else { "ids" })),
        ],
    );
    Ok(ReplayResult { replayed, skipped })
}
