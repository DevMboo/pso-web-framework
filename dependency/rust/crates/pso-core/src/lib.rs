//! The foundation of a PSO Rust service: what every other PSO crate builds on, with the behaviour every PSO runtime shares.
//!
//! | Module | Content |
//! |---|---|
//! | [`config`] | the neutral `PSO_*` environment, validated at start-up, every problem reported together |
//! | [`problem`] | RFC 9457 Problem Details with the shared catalog and member order |
//! | [`correlation`] | correlation ids and W3C trace context |
//! | [`log`], [`redact`] | redacted structured logs, exported as OTLP log records when configured |
//! | [`revocation`] | the token revocation list of `PSO_JWT_REVOCATION_FILE` (shared contract) |
//! | [`trace`] | spans: W3C trace context, kinds and attributes, the bounded queue the OTLP exporter drains |
//! | [`metrics`] | Prometheus text metrics |
//! | [`ids`], [`time`], [`decimal`] | UUIDs and random ids, RFC 3339 instants, exact decimals |
//! | [`url`], [`address`] | the strict URL reader of configuration values, and the addresses a service may call (SSRF policy) |

pub mod address;
pub mod base64;
pub mod config;
pub mod correlation;
pub mod decimal;
pub mod ids;
pub mod log;
pub mod metrics;
pub mod problem;
pub mod redact;
pub mod revocation;
pub mod time;
pub mod trace;
pub mod url;

pub use config::{ConfigError, Settings};
pub use decimal::Decimal;
pub use ids::Uuid;
pub use problem::{FieldProblem, Problem};
pub use time::Timestamp;
