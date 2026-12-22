//! A few idle connections for short commands.

use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

use crate::conn::{Connection, Options};
use crate::reply::Reply;
use crate::{RedisError, RedisUrl};

/// After this long unused, an idle connection is checked with `PING` before it is used again (a server or a proxy may have closed it).
const CHECK_AFTER: Duration = Duration::from_secs(15);

/// A Redis client: the URL, the options and up to `max_idle` idle connections.
pub struct Client {
    url: RedisUrl,
    options: Options,
    idle: Mutex<Vec<(Connection, Instant)>>,
    max_idle: usize,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").field("url", &self.url).finish_non_exhaustive()
    }
}

impl Client {
    /// A client; nothing is connected until the first command.
    pub fn new(url: RedisUrl, options: Options) -> Client {
        Client { url, options, idle: Mutex::new(Vec::new()), max_idle: 4 }
    }

    /// The server (without credentials).
    pub fn url(&self) -> &RedisUrl {
        &self.url
    }

    /// A connection of its own (for a blocking read), not taken from or returned to the idle ones.
    ///
    /// # Errors
    /// As [`Connection::connect`].
    pub async fn dedicated(&self) -> Result<Connection, RedisError> {
        Connection::connect(&self.url, &self.options).await
    }

    async fn take(&self) -> Result<Connection, RedisError> {
        loop {
            let candidate = self.idle.lock().unwrap_or_else(PoisonError::into_inner).pop();
            let Some((mut connection, since)) = candidate else {
                return Connection::connect(&self.url, &self.options).await;
            };
            if since.elapsed() < CHECK_AFTER || connection.command(&[b"PING"]).await.is_ok() {
                return Ok(connection);
            }
        }
    }

    fn give_back(&self, connection: Connection) {
        if connection.is_broken() {
            return;
        }
        let mut idle = self.idle.lock().unwrap_or_else(PoisonError::into_inner);
        if idle.len() < self.max_idle {
            idle.push((connection, Instant::now()));
        }
    }

    /// Runs one command on an idle connection (or a new one).
    ///
    /// # Errors
    /// As [`Connection::command`].
    pub async fn command(&self, args: &[&[u8]]) -> Result<Reply, RedisError> {
        let mut connection = self.take().await?;
        let result = connection.command(args).await;
        self.give_back(connection);
        result
    }

    /// Closes the idle connections.
    pub fn close(&self) {
        self.idle.lock().unwrap_or_else(PoisonError::into_inner).clear();
    }
}
