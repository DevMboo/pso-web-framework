//! The state every request handler receives. Add here what the handlers share (a client of another service, a setting they read).

use pso::{Context, Pool};

/// What every request handler receives.
#[derive(Debug)]
pub struct State {
    /// The PostgreSQL pool (`PSO_DB_*`).
    pub db: Pool,
}

impl State {
    /// The state of the started service.
    pub fn new(context: Context) -> State {
        State { db: context.db }
    }
}
