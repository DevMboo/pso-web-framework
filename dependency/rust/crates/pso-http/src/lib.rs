//! PSO's HTTP/1.1 server.
//!
//! | Module | Content |
//! |---|---|
//! | [`head`], [`body`] | the strict request parser (head and chunked body), without I/O |
//! | [`router`] | routes with templates, checked at start-up |
//! | [`access`] | deny-by-default access rules, principals, the authenticator interface |
//! | [`app`] | the fixed PSO pipeline around the routes |
//! | [`server`], [`tls`] | connections, time limits, graceful shutdown, TLS and mutual TLS |
//! | [`cors`], [`ratelimit`] | the shared cross-origin and rate-limit rules |
//!
//! HTTP/2 is out of scope: the orchestrator and the edge sit in front of every PSO service.

pub mod access;
pub mod app;
pub mod body;
pub mod cors;
pub mod head;
pub mod headers;
pub mod ratelimit;
pub mod request;
pub mod response;
pub mod router;
pub mod server;
pub mod tls;

pub use access::{Access, Authenticator, Principal};
pub use app::App;
pub use head::Method;
pub use headers::Headers;
pub use request::{Param, Request};
pub use response::{HandlerResult, Response};
pub use router::Router;
pub use server::{ServerOptions, run};
