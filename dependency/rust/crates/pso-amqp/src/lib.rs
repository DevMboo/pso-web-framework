//! PSO's AMQP 0-9-1 client, written for what PSO Dispatch needs from `RabbitMQ`: durable topology, persistent messages with
//! publisher confirms and `mandatory`, consumers with manual acknowledgements and a prefetch limit, heartbeats, and TLS.
//!
//! - [`AmqpUrl`] reads `amqp://[user:password@]host[:port][/vhost]` and `amqps://` (TLS).
//! - [`wire`] is the protocol without I/O: frames, field tables, methods and content headers, every read bounded by [`Limits`].
//! - [`Connection`] is one connection: a reader task routes frames to channels, heartbeats keep it alive, and a connection that
//!   broke (closed by the broker, a missed heartbeat, a write that failed) fails every call at once instead of hanging.
//! - [`Channel`] declares, publishes (one confirmed message at a time per channel) and consumes.

mod connection;
mod url;
pub mod wire;

use std::fmt;

pub use connection::{Channel, Confirm, Connection, Delivery, Options};
pub use url::AmqpUrl;
pub use wire::{FieldValue, Limits, Properties, Table};

/// Why a call did not succeed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AmqpError {
    /// The broker could not be reached, or the connection broke.
    Unavailable(String),
    /// No answer before the deadline.
    Timeout,
    /// TLS could not be set up, or the handshake failed.
    Tls(String),
    /// The broker refused the credentials or the virtual host.
    Auth(String),
    /// The bytes received are not AMQP 0-9-1, or break a limit.
    Protocol(String),
    /// The connection is closed (by the broker, by the client, or because it broke): why.
    ConnectionClosed(String),
    /// The broker closed the channel: its reply code (404: not found, 406: precondition failed) and text.
    ChannelClosed {
        /// The reply code.
        code: u16,
        /// The reply text.
        text: String,
    },
}

impl AmqpError {
    /// Whether the broker closed the channel because something does not exist (a passive declare of a missing queue).
    pub fn is_not_found(&self) -> bool {
        matches!(self, AmqpError::ChannelClosed { code: 404, .. })
    }
}

impl fmt::Display for AmqpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AmqpError::Unavailable(m) => write!(f, "RabbitMQ is unavailable: {m}"),
            AmqpError::Timeout => f.write_str("RabbitMQ did not answer in time"),
            AmqpError::Tls(m) => write!(f, "TLS to RabbitMQ failed: {m}"),
            AmqpError::Auth(m) => write!(f, "RabbitMQ refused the connection: {m}"),
            AmqpError::Protocol(m) => write!(f, "unexpected AMQP data: {m}"),
            AmqpError::ConnectionClosed(m) => write!(f, "the RabbitMQ connection is closed: {m}"),
            AmqpError::ChannelClosed { code, text } => write!(f, "RabbitMQ closed the channel: {code} {text}"),
        }
    }
}

impl std::error::Error for AmqpError {}
