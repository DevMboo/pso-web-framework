//! {{name}}: `main.rs` starts it; the tests build the same application in-process.
//!
//! - `app`: what the whole service shares: how it starts, the state every handler receives, and the route table.
//! - `modules`: one folder per feature, each with the same files: `routes` (paths and scopes), `controller` (HTTP in and out),
//!   `request` (what a client may send), `model` (what the API returns), `service` (the rules) and `repository` (the SQL).
//! - `consumers`: the PSO Dispatch consumers, one file per consumed event.

pub mod app;
pub mod consumers;
pub mod modules;

pub use app::{State, routes, service};
