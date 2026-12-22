//! The PSO Dispatch consumers of this service, registered at start when `PSO_DISPATCH_ENABLED=true`. `pso make:dispatch-handler
//! <event>` writes one in `src/consumers/` and lists it here. The events are declared in `dispatch/*.events.json`.

use pso::{Context, Dispatch, DispatchError};

/// How a consumer registers itself.
type Register = fn(&Dispatch, &Context) -> Result<(), DispatchError>;

/// The consumers, in registration order.
const CONSUMERS: &[Register] = &[
    // pso:dispatch-consumers
];

/// Registers every consumer on the service's Dispatch.
///
/// # Errors
/// A consumer of an event that `dispatch/*.events.json` does not declare: the start stops with its name.
pub fn consumers(dispatch: &Dispatch, context: &Context) -> Result<(), DispatchError> {
    CONSUMERS.iter().try_for_each(|register| register(dispatch, context))
}
