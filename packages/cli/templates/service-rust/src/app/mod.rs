//! What the whole service shares: how it starts, the state every handler receives, and the route table. The features live in
//! `crate::modules`.

pub mod dispatch;
pub mod routes;
pub mod state;

use pso::Service;

pub use routes::routes;
pub use state::State;

/// The service: its name, its SQL migrations (`migrations/V<n>__<name>.sql`, applied at start) and its Dispatch consumers.
pub fn service() -> Service {
    Service::new("{{name}}").migrations("migrations").consumers(dispatch::consumers)
}
