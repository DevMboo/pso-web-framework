//! The state every request handler receives. Add here what the handlers share (a client of another service, a setting they read).

use pso::{Context, Dispatch, Pool};

/// What every request handler receives.
#[derive(Debug)]
pub struct State {
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
    /// PSO Dispatch when `PSO_DISPATCH_ENABLED=true`: `publish` sends an event now; `store` puts it in the transactional outbox,
    /// in the transaction that changes the data.
    pub dispatch: Option<Dispatch>,
}

impl State {
    /// The state of the started service.
    pub fn new(context: Context) -> State {
        State { db: context.db, dispatch: context.dispatch }
    }
}
