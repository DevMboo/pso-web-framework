//! The route table: the routes of every module, served under `PSO_SERVICE_PREFIX`. `pso make:controller` adds a new module's routes
//! here; PSO authenticates every request, and each route declares what it needs.

use pso::{Context, Router};

use super::State;

/// The routes, and the state their handlers receive.
pub fn routes(context: Context) -> (State, Router<State>) {
    let routes = Router::new();
    let routes = routes.merge(crate::modules::products::routes()); // pso:crud
    (State::new(context), routes)
}
