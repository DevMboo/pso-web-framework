//! PSO's JSON.
//!
//! - [`parse`] accepts exactly RFC 8259, within [`Limits`], and refuses what makes two parsers disagree (duplicate keys, lone
//!   surrogates, trailing data).
//! - [`Value`] keeps object members in the order they were written, which the PSO wire formats rely on (Problem Details members).
//! - [`ToJson`] and [`FromJson`] convert Rust types; `#[derive(Json)]` from `pso-macros` implements them for structs and unit enums.
//!   Decoding is strict and every error names the path of the value.

mod convert;
mod parse;
mod value;
mod write;

use std::fmt;

pub use convert::{DecodeError, FromJson, ToJson, derive_support};
pub use parse::{Limits, ParseError, ParseErrorKind, parse, parse_bytes, parse_with};
pub use value::{Map, Number, Value};

/// A document that could not be read into a type: not JSON, or JSON of the wrong shape.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// The text is not JSON.
    Parse(ParseError),
    /// The JSON does not have the shape of the type.
    Decode(DecodeError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Parse(e) => e.fmt(f),
            Error::Decode(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for Error {}

impl From<ParseError> for Error {
    fn from(e: ParseError) -> Error {
        Error::Parse(e)
    }
}

impl From<DecodeError> for Error {
    fn from(e: DecodeError) -> Error {
        Error::Decode(e)
    }
}

/// Reads a `T` from JSON text with the default limits.
///
/// # Errors
/// [`Error::Parse`] when the text is not JSON, [`Error::Decode`] when it does not have the shape of `T`.
pub fn from_str<T: FromJson>(text: &str) -> Result<T, Error> {
    Ok(T::from_json(&parse(text)?)?)
}

/// Reads a `T` from UTF-8 bytes (a request body) with the given limits.
///
/// # Errors
/// [`Error::Parse`] when the bytes are not JSON, [`Error::Decode`] when they do not have the shape of `T`.
pub fn from_bytes<T: FromJson>(bytes: &[u8], limits: Limits) -> Result<T, Error> {
    Ok(T::from_json(&parse_bytes(bytes, limits)?)?)
}

/// The compact JSON text of `value`.
pub fn to_string<T: ToJson + ?Sized>(value: &T) -> String {
    value.to_json().to_json_string()
}

/// Builds a JSON object in member order: `object! { "type" => uri, "status" => 404 }`. Each value goes through [`ToJson`].
#[macro_export]
macro_rules! object {
    ($($key:expr => $value:expr),* $(,)?) => {{
        let mut map = $crate::Map::new();
        $( map.insert($key, $crate::ToJson::to_json(&$value)); )*
        $crate::Value::Object(map)
    }};
}
