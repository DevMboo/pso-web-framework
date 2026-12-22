//! PSO's service client for the Rust runtime: calls to the other services of the system by name (`PSO_UPSTREAM_<NAME>`), with the
//! behaviour of every PSO runtime.
//!
//! | Module | What it does |
//! |---|---|
//! | [`client`] | [`ServiceClient`] and [`Call`]: the declared services, the path policy, the headers carried, the answer's kind |
//! | [`resilience`] | retries with jittered backoff within one deadline, and the circuit breaker |
//! | [`tokens`] | service credentials: client credentials and token exchange, cached and shared |
//! | [`introspection`] | RFC 7662 token introspection of inbound tokens, cached under the token's SHA-256 |
//! | [`error`] | [`UpstreamError`], a kind of the shared problem catalog |
//! | [`wire`] | HTTP/1.1 requests written and answers read without I/O (strict, bounded) |
//! | [`sender`] | one-way `POST`s to a configured URL, for PSO's own exporters (OTLP) |
//!
//! TLS (and mutual TLS) is rustls with the `ring` provider, as for the server; the rest (HTTP/1.1, pooling, retries, OAuth) is PSO's
//! own code.

pub mod client;
mod connect;
pub mod error;
pub mod introspection;
pub mod resilience;
pub mod sender;
pub mod tokens;
mod transport;
pub mod wire;

pub use client::{Call, Caller, MAX_RESPONSE_BYTES, Response, ServiceClient, path_segment};
pub use error::{UpstreamError, UpstreamKind};
pub use introspection::{Introspector, Refusal};
pub use resilience::{CircuitSnapshot, CircuitState};
pub use sender::{SendFailure, Sender};
pub use tokens::{ServiceTokens, TokenFailure};
