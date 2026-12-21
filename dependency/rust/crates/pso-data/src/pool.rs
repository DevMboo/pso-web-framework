//! A pool of sessions: at most `PSO_DB_POOL_SIZE` open at once, reused while healthy.
//!
//! A request waits at most [`Pool::acquire_timeout`] for a free session (then `503`, never an unbounded queue). A broken session is
//! discarded instead of returned; an idle session older than [`IDLE_LIMIT`] is closed rather than trusted (a proxy or firewall may have
//! dropped it silently).

use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use pso_core::Settings;
use pso_http::access::BoxFuture;
use pso_http::app::ReadinessCheck;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::conn::{ConnectOptions, Connection};
use crate::error::DataError;

/// How long an idle session is kept.
pub const IDLE_LIMIT: Duration = Duration::from_secs(300);

struct Inner {
    options: ConnectOptions,
    idle: Mutex<Vec<(Connection, Instant)>>,
    permits: Arc<Semaphore>,
    acquire_timeout: Duration,
}

/// The pool; cheap to clone.
#[derive(Clone)]
pub struct Pool {
    inner: Arc<Inner>,
}

impl std::fmt::Debug for Pool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Pool").field("options", &self.inner.options).finish_non_exhaustive()
    }
}

impl Pool {
    /// A pool of at most `size` sessions; nothing is opened until the first use.
    pub fn new(options: ConnectOptions, size: u32) -> Pool {
        let size = usize::try_from(size.max(1)).unwrap_or(1);
        Pool {
            inner: Arc::new(Inner {
                options,
                idle: Mutex::new(Vec::new()),
                permits: Arc::new(Semaphore::new(size)),
                acquire_timeout: Duration::from_secs(10),
            }),
        }
    }

    /// The pool of the service configuration (`PSO_DB_*`).
    ///
    /// # Errors
    /// A message when the TLS authorities of `PSO_DB_SSLMODE` cannot be read.
    pub fn from_settings(settings: &Settings) -> Result<Pool, DataError> {
        Ok(Pool::new(ConnectOptions::new(&settings.database, &settings.service)?, settings.database.pool_size))
    }

    /// The same pool with another wait for a free session (before first use).
    #[must_use]
    pub fn with_acquire_timeout(self, timeout: Duration) -> Pool {
        match Arc::try_unwrap(self.inner) {
            Ok(mut inner) => {
                inner.acquire_timeout = timeout;
                Pool { inner: Arc::new(inner) }
            }
            Err(inner) => Pool { inner },
        }
    }

    /// How long [`Pool::get`] waits for a free session.
    pub fn acquire_timeout(&self) -> Duration {
        self.inner.acquire_timeout
    }

    /// A session, reused or new.
    ///
    /// # Errors
    /// [`DataError::PoolTimeout`] when none became free in time, or the failure to open one.
    pub async fn get(&self) -> Result<PooledConnection, DataError> {
        let permit = tokio::time::timeout(self.inner.acquire_timeout, Arc::clone(&self.inner.permits).acquire_owned())
            .await
            .map_err(|_| DataError::PoolTimeout)?
            .map_err(|_| DataError::PoolTimeout)?;
        let reused = {
            let mut idle = self.inner.idle.lock().unwrap_or_else(PoisonError::into_inner);
            idle.retain(|(_, since)| since.elapsed() < IDLE_LIMIT);
            idle.pop()
        };
        let connection = match reused {
            Some((connection, _)) => connection,
            None => Connection::connect(&self.inner.options).await?,
        };
        Ok(PooledConnection { connection: Some(connection), pool: Arc::clone(&self.inner), _permit: permit })
    }
}

/// A session borrowed from the pool; returned when dropped (unless broken).
pub struct PooledConnection {
    connection: Option<Connection>,
    pool: Arc<Inner>,
    _permit: OwnedSemaphorePermit,
}

impl std::fmt::Debug for PooledConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PooledConnection").field("connection", &self.connection).finish_non_exhaustive()
    }
}

impl Deref for PooledConnection {
    type Target = Connection;
    #[allow(clippy::expect_used, reason = "the connection is only taken in drop")]
    fn deref(&self) -> &Connection {
        self.connection.as_ref().expect("a pooled connection is present until dropped")
    }
}

impl DerefMut for PooledConnection {
    #[allow(clippy::expect_used, reason = "the connection is only taken in drop")]
    fn deref_mut(&mut self) -> &mut Connection {
        self.connection.as_mut().expect("a pooled connection is present until dropped")
    }
}

impl Drop for PooledConnection {
    fn drop(&mut self) {
        if let Some(connection) = self.connection.take()
            && !connection.is_broken()
        {
            self.pool.idle.lock().unwrap_or_else(PoisonError::into_inner).push((connection, Instant::now()));
        }
    }
}

impl ReadinessCheck for Pool {
    /// `SELECT 1` on a pooled session.
    fn check(&self) -> BoxFuture<'_, (bool, String)> {
        Box::pin(async move {
            let result = async {
                let mut connection = self.get().await?;
                connection.query_one("SELECT 1", &[]).await
            }
            .await;
            match result {
                Ok(_) => (true, "ok".to_owned()),
                Err(DataError::PoolTimeout) => (false, "no connection became free in time".to_owned()),
                Err(_) => (false, "the database is unavailable".to_owned()),
            }
        })
    }
}
