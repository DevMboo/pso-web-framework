//! What can go wrong with the database, and what a client of the service is told.
//!
//! The text of a database error (which may carry data values) goes to the log, never to the client: a client sees the catalog problem
//! of the case: `409 conflict` for a unique, foreign-key or serialization conflict, `503 storage_unavailable` when the database cannot be
//! reached, `500 internal_error` for anything else.

use std::fmt;

use pso_core::Problem;

use crate::wire::{ErrorFields, ProtocolError};

/// A database failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DataError {
    /// The server could not be reached, or the connection broke (the connection is discarded).
    Unavailable(String),
    /// No connection became free in time.
    PoolTimeout,
    /// TLS could not be established as `PSO_DB_SSLMODE` requires.
    Tls(String),
    /// Authentication failed or uses a method PSO refuses.
    Auth(String),
    /// The server broke the protocol (the connection is discarded).
    Protocol(String),
    /// The server refused the statement.
    Database(Box<ErrorFields>),
    /// A result column cannot be read as the requested type.
    Decode {
        /// The column.
        column: String,
        /// Why.
        message: String,
    },
    /// A query expected one row and got none.
    NoRows,
    /// A query expected at most one row and got more.
    TooManyRows,
    /// A migration cannot be applied.
    Migration(String),
}

impl DataError {
    /// The SQLSTATE of a database error.
    pub fn code(&self) -> Option<&str> {
        match self {
            DataError::Database(e) => Some(&e.code),
            _ => None,
        }
    }

    /// Whether the statement broke a unique constraint (`23505`).
    pub fn is_unique_violation(&self) -> bool {
        self.code() == Some("23505")
    }

    /// The constraint a database error names.
    pub fn constraint(&self) -> Option<&str> {
        match self {
            DataError::Database(e) => e.constraint.as_deref(),
            _ => None,
        }
    }

    /// Whether the connection can no longer be used.
    pub fn breaks_connection(&self) -> bool {
        matches!(self, DataError::Unavailable(_) | DataError::Protocol(_) | DataError::Tls(_) | DataError::Auth(_))
    }

    /// The problem a client is told (the cause is logged by the caller, not sent).
    pub fn to_problem(&self) -> Problem {
        match self {
            DataError::Database(e) if matches!(e.code.as_str(), "23505" | "23503" | "40001" | "40P01") => {
                Problem::conflict().detail("the change conflicts with the current data; read it again and retry")
            }
            DataError::Unavailable(_) | DataError::PoolTimeout | DataError::Tls(_) | DataError::Auth(_) => {
                Problem::named("storage_unavailable")
            }
            DataError::NoRows => Problem::not_found(),
            _ => Problem::internal(),
        }
    }
}

impl fmt::Display for DataError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DataError::Unavailable(why) => write!(f, "the database is unavailable: {why}"),
            DataError::PoolTimeout => f.write_str("no database connection became free in time"),
            DataError::Tls(why) => write!(f, "database TLS: {why}"),
            DataError::Auth(why) => write!(f, "database authentication: {why}"),
            DataError::Protocol(why) => write!(f, "database protocol: {why}"),
            DataError::Database(e) => write!(f, "database error {}: {}", e.code, e.message),
            DataError::Decode { column, message } => write!(f, "column {column} {message}"),
            DataError::NoRows => f.write_str("the query returned no row"),
            DataError::TooManyRows => f.write_str("the query returned more than one row"),
            DataError::Migration(why) => write!(f, "migration: {why}"),
        }
    }
}

impl std::error::Error for DataError {}

impl From<ProtocolError> for DataError {
    fn from(e: ProtocolError) -> DataError {
        DataError::Protocol(e.0)
    }
}

impl From<DataError> for Problem {
    fn from(e: DataError) -> Problem {
        e.to_problem()
    }
}
