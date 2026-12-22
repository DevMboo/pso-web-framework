//! PSO's Redis client, written for what PSO needs from Redis: Streams, sorted sets, keys with expiry and Lua scripts.
//!
//! - [`RedisUrl`] reads `redis://[user:password@]host[:port][/db]` and `rediss://` (TLS).
//! - [`Connection`] is one connection speaking RESP2: every command has a deadline, and a connection whose command timed out or failed
//!   in the middle of a reply is never used again.
//! - [`Client`] keeps a few idle connections for short commands. A blocking read (`XREADGROUP ... BLOCK`) takes a [`Connection`] of
//!   its own, so it never holds up anything else.
//!
//! Replies are read within [`Limits`]: a server, or something pretending to be one, cannot make the client allocate without bound.

mod client;
mod conn;
mod reply;
mod url;

use std::fmt;

pub use client::Client;
pub use conn::{Connection, Options};
pub use reply::{Limits, Reply, decode, encode_command};
pub use url::RedisUrl;

/// Why a command did not get an answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RedisError {
    /// The server could not be reached, or the connection broke.
    Unavailable(String),
    /// No answer before the deadline.
    Timeout,
    /// The TLS handshake failed or TLS could not be set up.
    Tls(String),
    /// The server refused the credentials.
    Auth(String),
    /// The bytes received are not RESP, or break a limit.
    Protocol(String),
    /// The server answered with an error (`ERR ...`, `BUSYGROUP ...`, `NOSCRIPT ...`).
    Server(String),
}

impl RedisError {
    /// Whether the server answered with an error starting with `prefix` (`BUSYGROUP`).
    pub fn is_server(&self, prefix: &str) -> bool {
        matches!(self, RedisError::Server(m) if m.starts_with(prefix))
    }
}

impl fmt::Display for RedisError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RedisError::Unavailable(m) => write!(f, "Redis is unavailable: {m}"),
            RedisError::Timeout => f.write_str("Redis did not answer in time"),
            RedisError::Tls(m) => write!(f, "TLS to Redis failed: {m}"),
            RedisError::Auth(m) => write!(f, "Redis refused the credentials: {m}"),
            RedisError::Protocol(m) => write!(f, "unexpected Redis reply: {m}"),
            RedisError::Server(m) => write!(f, "Redis error: {m}"),
        }
    }
}

impl std::error::Error for RedisError {}
