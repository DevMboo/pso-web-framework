//! PSO's own fuzzer for the parsers of the Rust SDK. Test-only: no service depends on it, and the kit does not ship it.
//!
//! Two parts:
//!
//! - [`targets`]: one function per parser that reads untrusted bytes (the HTTP head, chunked bodies, JSON, JWT, JWK, the
//!   configuration). Each runs the parser on the input and checks properties the parser must keep whatever the input: no panic, a
//!   result that does not depend on how the bytes arrived, a serialization that reads back the same. It returns an outcome label, or
//!   the property that was broken. The libFuzzer harness (`dependency/rust/fuzz`) calls the same functions.
//! - [`engine`]: a mutation fuzzer on the standard library alone. It starts from seed inputs, mutates them with byte, range and
//!   dictionary operations, keeps an input that produced an outcome not seen before (feedback without coverage instrumentation), and
//!   on a failure shrinks the input and reports it with the seed that reproduces it. `cargo test` runs it on every build, on every
//!   platform; libFuzzer adds coverage guidance on Linux.

pub mod engine;
pub mod targets;

pub use engine::{Failure, Options, Report, Target, run};
