//! PSO's PostgreSQL client.
//!
//! | Module | Content |
//! |---|---|
//! | [`wire`] | the protocol messages, without I/O |
//! | [`scram`] | SCRAM-SHA-256 authentication (through ring) |
//! | [`conn`] | one session: TLS as `PSO_DB_SSLMODE` says, statements with typed parameters, transactions |
//! | [`pool`] | the session pool and the readiness check |
//! | [`types`], [`row`] | values to and from PostgreSQL |
//! | [`migrate`] | append-only SQL migrations applied at start |
//! | [`error`] | failures and the problem a client is told |
//!
//! ```no_run
//! # async fn example(pool: &pso_data::Pool) -> Result<(), pso_data::DataError> {
//! let mut db = pool.get().await?;
//! let sku = "SKU-1";
//! let row = db.query_one("SELECT name, price FROM products WHERE sku = $1", &[&sku]).await?;
//! let name: String = row.get("name")?;
//! # Ok(()) }
//! ```

pub mod conn;
pub mod error;
pub mod migrate;
pub mod pool;
pub mod row;
pub mod scram;
pub mod types;
pub mod wire;

pub use conn::{ConnectOptions, Connection, Transaction};
pub use error::DataError;
pub use pool::{Pool, PooledConnection};
pub use row::Row;
pub use types::{FromSql, ToSql};
