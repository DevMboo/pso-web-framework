//! Conversion between Rust types and JSON values. `#[derive(Json)]` from `pso-macros` implements both traits for a struct; this module
//! implements them for the standard types. Decoding is strict: a wrong type, a missing field or an unknown field is an error that names
//! the path of the value (`items[2].price`), never a silent default.

use std::collections::BTreeMap;
use std::fmt;

use crate::value::{Map, Number, Value};

/// A type that can be written as JSON.
pub trait ToJson {
    /// The JSON value of `self`.
    fn to_json(&self) -> Value;
}

/// A type that can be read from JSON.
pub trait FromJson: Sized {
    /// Reads `value`.
    ///
    /// # Errors
    /// A [`DecodeError`] when `value` does not have the expected shape.
    fn from_json(value: &Value) -> Result<Self, DecodeError>;

    /// The value of a member that is absent from its object: `None` (the member is required) except for `Option`, where it is `None`
    /// inside `Some`.
    fn absent() -> Option<Self> {
        None
    }
}

/// Why a value could not be decoded, and where.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodeError {
    path: Vec<Segment>,
    reason: Reason,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Segment {
    Field(String),
    Index(usize),
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Reason {
    Expected { expected: &'static str, found: &'static str },
    Missing,
    Unknown,
    OutOfRange,
    Invalid(String),
}

impl DecodeError {
    /// The value has the wrong kind: `expected` names what was wanted ("a string").
    pub fn expected(expected: &'static str, found: &Value) -> DecodeError {
        DecodeError { path: Vec::new(), reason: Reason::Expected { expected, found: found.kind() } }
    }

    /// A required member is absent.
    pub fn missing() -> DecodeError {
        DecodeError { path: Vec::new(), reason: Reason::Missing }
    }

    /// A member the type does not declare.
    pub fn unknown() -> DecodeError {
        DecodeError { path: Vec::new(), reason: Reason::Unknown }
    }

    /// A number outside the range of the target type.
    pub fn out_of_range() -> DecodeError {
        DecodeError { path: Vec::new(), reason: Reason::OutOfRange }
    }

    /// Any other rule the value breaks, in words ("must be a UUID").
    pub fn invalid(message: impl Into<String>) -> DecodeError {
        DecodeError { path: Vec::new(), reason: Reason::Invalid(message.into()) }
    }

    /// The same error, one object member further out.
    #[must_use]
    pub fn at_field(mut self, name: &str) -> DecodeError {
        self.path.insert(0, Segment::Field(name.to_owned()));
        self
    }

    /// The same error, one array element further out.
    #[must_use]
    pub fn at_index(mut self, index: usize) -> DecodeError {
        self.path.insert(0, Segment::Index(index));
        self
    }

    /// The path of the value, as `items[2].price`; empty for the document itself.
    pub fn path(&self) -> String {
        let mut out = String::new();
        for segment in &self.path {
            match segment {
                Segment::Field(name) => {
                    if !out.is_empty() {
                        out.push('.');
                    }
                    out.push_str(name);
                }
                Segment::Index(i) => {
                    out.push('[');
                    out.push_str(&i.to_string());
                    out.push(']');
                }
            }
        }
        out
    }

    /// What is wrong, without the path ("must be a string").
    pub fn message(&self) -> String {
        match &self.reason {
            Reason::Expected { expected, found } => format!("must be {expected}, not {found}"),
            Reason::Missing => "is required".to_owned(),
            Reason::Unknown => "is not a known field".to_owned(),
            Reason::OutOfRange => "is out of range".to_owned(),
            Reason::Invalid(message) => message.clone(),
        }
    }
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let path = self.path();
        if path.is_empty() { write!(f, "the document {}", self.message()) } else { write!(f, "{path} {}", self.message()) }
    }
}

impl std::error::Error for DecodeError {}

// ---- standard types ----

impl ToJson for Value {
    fn to_json(&self) -> Value {
        self.clone()
    }
}

impl FromJson for Value {
    fn from_json(value: &Value) -> Result<Value, DecodeError> {
        Ok(value.clone())
    }
}

impl ToJson for Map {
    fn to_json(&self) -> Value {
        Value::Object(self.clone())
    }
}

impl FromJson for Map {
    fn from_json(value: &Value) -> Result<Map, DecodeError> {
        value.as_object().cloned().ok_or_else(|| DecodeError::expected("an object", value))
    }
}

impl ToJson for bool {
    fn to_json(&self) -> Value {
        Value::Bool(*self)
    }
}

impl FromJson for bool {
    fn from_json(value: &Value) -> Result<bool, DecodeError> {
        value.as_bool().ok_or_else(|| DecodeError::expected("a boolean", value))
    }
}

impl ToJson for str {
    fn to_json(&self) -> Value {
        Value::String(self.to_owned())
    }
}

impl ToJson for String {
    fn to_json(&self) -> Value {
        Value::String(self.clone())
    }
}

impl FromJson for String {
    fn from_json(value: &Value) -> Result<String, DecodeError> {
        value.as_str().map(str::to_owned).ok_or_else(|| DecodeError::expected("a string", value))
    }
}

macro_rules! integers {
    ($($t:ty),*) => {$(
        impl ToJson for $t {
            fn to_json(&self) -> Value {
                Value::Number(Number::from(i64::from(*self)))
            }
        }
        impl FromJson for $t {
            fn from_json(value: &Value) -> Result<$t, DecodeError> {
                let number = value.as_number().filter(|n| n.is_integer()).ok_or_else(|| DecodeError::expected("an integer", value))?;
                number.as_i64().and_then(|i| <$t>::try_from(i).ok()).ok_or_else(DecodeError::out_of_range)
            }
        }
    )*};
}
integers!(i8, i16, i32, i64, u8, u16, u32);

impl ToJson for u64 {
    fn to_json(&self) -> Value {
        Value::Number(Number::from(*self))
    }
}

impl FromJson for u64 {
    fn from_json(value: &Value) -> Result<u64, DecodeError> {
        let number = value.as_number().filter(|n| n.is_integer()).ok_or_else(|| DecodeError::expected("an integer", value))?;
        number.as_u64().ok_or_else(DecodeError::out_of_range)
    }
}

impl ToJson for usize {
    fn to_json(&self) -> Value {
        Value::Number(Number::from(u64::try_from(*self).unwrap_or(u64::MAX)))
    }
}

impl FromJson for usize {
    fn from_json(value: &Value) -> Result<usize, DecodeError> {
        u64::from_json(value).and_then(|u| usize::try_from(u).map_err(|_| DecodeError::out_of_range()))
    }
}

impl ToJson for f64 {
    /// A finite float; NaN and the infinities, which JSON cannot carry, are written as `null`.
    fn to_json(&self) -> Value {
        Number::from_f64(*self).map_or(Value::Null, Value::Number)
    }
}

impl FromJson for f64 {
    fn from_json(value: &Value) -> Result<f64, DecodeError> {
        value.as_number().map(Number::as_f64).ok_or_else(|| DecodeError::expected("a number", value))
    }
}

impl<T: ToJson> ToJson for Option<T> {
    fn to_json(&self) -> Value {
        self.as_ref().map_or(Value::Null, ToJson::to_json)
    }
}

impl<T: FromJson> FromJson for Option<T> {
    fn from_json(value: &Value) -> Result<Option<T>, DecodeError> {
        if value.is_null() { Ok(None) } else { T::from_json(value).map(Some) }
    }

    fn absent() -> Option<Option<T>> {
        Some(None)
    }
}

impl<T: ToJson> ToJson for [T] {
    fn to_json(&self) -> Value {
        Value::Array(self.iter().map(ToJson::to_json).collect())
    }
}

impl<T: ToJson> ToJson for Vec<T> {
    fn to_json(&self) -> Value {
        self.as_slice().to_json()
    }
}

impl<T: FromJson> FromJson for Vec<T> {
    fn from_json(value: &Value) -> Result<Vec<T>, DecodeError> {
        let items = value.as_array().ok_or_else(|| DecodeError::expected("an array", value))?;
        items.iter().enumerate().map(|(i, item)| T::from_json(item).map_err(|e| e.at_index(i))).collect()
    }
}

impl<T: ToJson> ToJson for BTreeMap<String, T> {
    fn to_json(&self) -> Value {
        Value::Object(self.iter().map(|(k, v)| (k.clone(), v.to_json())).collect())
    }
}

impl<T: FromJson> FromJson for BTreeMap<String, T> {
    fn from_json(value: &Value) -> Result<BTreeMap<String, T>, DecodeError> {
        let map = value.as_object().ok_or_else(|| DecodeError::expected("an object", value))?;
        map.iter().map(|(k, v)| T::from_json(v).map(|t| (k.to_owned(), t)).map_err(|e| e.at_field(k))).collect()
    }
}

impl<T: ToJson + ?Sized> ToJson for &T {
    fn to_json(&self) -> Value {
        (**self).to_json()
    }
}

impl<T: ToJson + ?Sized> ToJson for Box<T> {
    fn to_json(&self) -> Value {
        (**self).to_json()
    }
}

impl<T: FromJson> FromJson for Box<T> {
    fn from_json(value: &Value) -> Result<Box<T>, DecodeError> {
        T::from_json(value).map(Box::new)
    }
}

impl From<&str> for Value {
    fn from(value: &str) -> Value {
        Value::String(value.to_owned())
    }
}

impl From<String> for Value {
    fn from(value: String) -> Value {
        Value::String(value)
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Value {
        Value::Bool(value)
    }
}

impl From<i64> for Value {
    fn from(value: i64) -> Value {
        Value::Number(Number::from(value))
    }
}

impl From<Map> for Value {
    fn from(value: Map) -> Value {
        Value::Object(value)
    }
}

/// Helpers the code generated by `#[derive(Json)]` calls. Not part of the public API.
#[doc(hidden)]
pub mod derive_support {
    use super::{DecodeError, FromJson};
    use crate::value::{Map, Value};

    /// The object a struct is decoded from, refusing members that are not in `known`.
    ///
    /// # Errors
    /// When `value` is not an object or has an unknown member.
    pub fn object<'v>(value: &'v Value, known: &[&str]) -> Result<&'v Map, DecodeError> {
        let map = value.as_object().ok_or_else(|| DecodeError::expected("an object", value))?;
        if let Some(unknown) = map.keys().find(|k| !known.contains(k)) {
            return Err(DecodeError::unknown().at_field(unknown));
        }
        Ok(map)
    }

    /// One member of the object, decoded, or its absent value.
    ///
    /// # Errors
    /// When the member is required and absent, or its value does not decode.
    pub fn field<T: FromJson>(map: &Map, name: &str) -> Result<T, DecodeError> {
        match map.get(name) {
            Some(value) => T::from_json(value).map_err(|e| e.at_field(name)),
            None => T::absent().ok_or_else(|| DecodeError::missing().at_field(name)),
        }
    }

    /// A unit enum variant from its name.
    ///
    /// # Errors
    /// When `value` is not a string or names no variant.
    pub fn variant<'v>(value: &'v Value, names: &[&str]) -> Result<&'v str, DecodeError> {
        let name = value.as_str().ok_or_else(|| DecodeError::expected("a string", value))?;
        if names.contains(&name) { Ok(name) } else { Err(DecodeError::invalid(format!("must be one of {}", names.join(", ")))) }
    }
}
