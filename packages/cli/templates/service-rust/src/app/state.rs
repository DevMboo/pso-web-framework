//! The state every request handler receives. Add here what the handlers share (a setting they read, a cache).

use pso::{Context, Dispatch, Pool, ServiceClient};

/// What every request handler receives.
#[derive(Debug)]
pub struct State {
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
    /// The services this one calls, by name (`PSO_UPSTREAM_<NAME>`):
    /// `state.services.get("inventory", "/products/1").caller(&req).send().await?.json()?`.
    pub services: ServiceClient,
    /// PSO Dispatch when `PSO_DISPATCH_ENABLED=true`: `publish` sends an event now; `store` puts it in the transactional outbox,
    /// in the transaction that changes the data.
    pub dispatch: Option<Dispatch>,
}

impl State {
    /// The state of the started service.
    pub fn new(context: Context) -> State {
        State { db: context.db, services: context.services, dispatch: context.dispatch }
    }
}
