//! PSO's Kafka client, written for what PSO Dispatch needs: an idempotent producer with `acks=all`, consumer groups that commit an
//! offset only after the message was handled, topic creation, and the offsets a backlog is computed from. TLS through rustls.
//! Redpanda speaks the same protocol.
//!
//! - [`Brokers`] reads the bootstrap list (`host:port,host:port`).
//! - [`wire`] and [`protocol`] are the format without I/O: record batches (magic 2, no compression), and one version of each request.
//! - [`Cluster`] holds the connections, one per broker, and the metadata (which broker leads which partition).
//! - [`Producer`] sends one record at a time per partition, numbered, so a retry after a lost answer is never written twice.
//! - [`GroupConsumer`] joins a consumer group (the `range` assignment), reads each assigned partition in order, and moves past a
//!   record only once the handler committed it.

mod client;
mod consumer;
mod producer;
pub mod protocol;
pub mod wire;

use std::fmt;

pub use client::{Brokers, Cluster, Options};
pub use consumer::{Commit, GroupConsumer, Handler, Message, OnError};
pub use producer::{Producer, Sent};
pub use wire::Record;

/// Why a call did not succeed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KafkaError {
    /// No broker could be reached, or the connection broke.
    Unavailable(String),
    /// No answer before the deadline.
    Timeout,
    /// TLS could not be set up, or the handshake failed.
    Tls(String),
    /// The bytes received are not the Kafka protocol, or break a limit, or the broker does not speak the versions PSO uses.
    Protocol(String),
    /// The broker answered with an error code.
    Broker {
        /// The code (3: unknown topic, 6: not the leader, 27: rebalance in progress...).
        code: i16,
        /// The API that failed.
        api: &'static str,
    },
}

impl KafkaError {
    /// The broker's error code, if the broker answered with one.
    pub fn code(&self) -> Option<i16> {
        match self {
            KafkaError::Broker { code, .. } => Some(*code),
            _ => None,
        }
    }

    /// Whether asking again later, after the metadata was read again, may succeed (no leader yet, a moved leader, a lost connection).
    pub fn is_retriable(&self) -> bool {
        match self {
            KafkaError::Unavailable(_) | KafkaError::Timeout => true,
            KafkaError::Broker { code, .. } => matches!(code, 3 | 5 | 6 | 7 | 13 | 14 | 15 | 16 | 19 | 20 | 74 | 75),
            KafkaError::Tls(_) | KafkaError::Protocol(_) => false,
        }
    }
}

impl fmt::Display for KafkaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            KafkaError::Unavailable(m) => write!(f, "Kafka is unavailable: {m}"),
            KafkaError::Timeout => f.write_str("Kafka did not answer in time"),
            KafkaError::Tls(m) => write!(f, "TLS to Kafka failed: {m}"),
            KafkaError::Protocol(m) => write!(f, "unexpected Kafka data: {m}"),
            KafkaError::Broker { code, api } => write!(f, "{api} failed with Kafka error {code}"),
        }
    }
}

impl std::error::Error for KafkaError {}
