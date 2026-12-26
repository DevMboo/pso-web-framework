//! PSO Dispatch for Rust services, wire-identical to the TypeScript, Java, .NET, PHP and Python runtimes.
//!
//! - [`envelope`]: the canonical envelope (version 1) and the exact bytes every runtime writes for it.
//! - [`trust`]: publisher signatures (`x-pso-signature`) and event ownership.
//! - [`events`]: the event declarations of a service (`dispatch/*.events.json`).
//! - [`schema`]: the closed JSON Schema subset payload contracts are written in, with [`regex`] for `pattern`.
//! - [`retry`]: the retry policy, delayed redelivery tiers, attempt headers and topology names.
//! - [`settings`]: the `PSO_DISPATCH_*` variables.
//! - [`transport`]: Redis Streams (PSO's own client, `pso-redis`) and an in-process transport for tests.
//! - [`idempotency`]: the claims that make handling once per event id.
//! - [`engine`]: [`Dispatch`], the runtime a service publishes and consumes with.
//! - [`outbox`]: the transactional outbox (`pso_outbox`) and its relay, on `pso-data`.
//! - [`channels`]: events for PSO Channels (browsers), published now or stored in the outbox.
//!
//! The rules are fixed by the shared contracts in `support/fixtures/contracts/dispatch`, which the tests of this crate read.

pub mod channels;
pub mod engine;
pub mod envelope;
pub mod events;
pub mod idempotency;
pub mod outbox;
pub mod regex;
pub mod retry;
pub mod schema;
pub mod settings;
pub mod transport;
pub mod trust;

pub use engine::{ConsumeContext, Dispatch, HandlerError, HandlerOptions, Prepared, PublishOptions};
pub use settings::DispatchSettings;

use std::fmt;

/// A Dispatch failure with a stable code (`PSO_DISPATCH_*`, the codes of every runtime). The message never contains a payload, a
/// token or a credential.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DispatchError {
    /// The stable code.
    pub code: &'static str,
    /// What happened, for a person.
    pub message: String,
}

impl DispatchError {
    /// An error with this code and message.
    pub fn new(code: &'static str, message: impl Into<String>) -> DispatchError {
        DispatchError { code, message: message.into() }
    }
}

impl fmt::Display for DispatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for DispatchError {}

/// `String.prototype.length`: the number of UTF-16 code units (an astral character counts twice), as in every other runtime.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}
