//! Values to and from PostgreSQL, in the text format of the protocol.
//!
//! Parameters always travel apart from the SQL text (never spliced into it), each with its type, so a value can never change what a
//! statement does. Results are decoded strictly: a column of another type, a `NULL` read into a non-`Option`, or a value out of range
//! is an error, never a silent default.
//!
//! The session runs with `TimeZone=UTC`, `DateStyle=ISO` and `client_encoding=UTF8` (set at connection), which fixes the text forms
//! read here.

use pso_core::{Decimal, Timestamp, Uuid};
use pso_json::Value;

use crate::wire::Oid;

/// The type ids PSO maps.
pub mod oid {
    use crate::wire::Oid;

    /// `boolean`
    pub const BOOL: Oid = 16;
    /// `bytea`
    pub const BYTEA: Oid = 17;
    /// `bigint`
    pub const INT8: Oid = 20;
    /// `smallint`
    pub const INT2: Oid = 21;
    /// `integer`
    pub const INT4: Oid = 23;
    /// `text`
    pub const TEXT: Oid = 25;
    /// `json`
    pub const JSON: Oid = 114;
    /// `real`
    pub const FLOAT4: Oid = 700;
    /// `double precision`
    pub const FLOAT8: Oid = 701;
    /// `character(n)`
    pub const BPCHAR: Oid = 1042;
    /// `character varying(n)`
    pub const VARCHAR: Oid = 1043;
    /// `timestamp with time zone`
    pub const TIMESTAMPTZ: Oid = 1184;
    /// `numeric`
    pub const NUMERIC: Oid = 1700;
    /// `uuid`
    pub const UUID: Oid = 2950;
    /// `jsonb`
    pub const JSONB: Oid = 3802;
}

/// A Rust type with a PostgreSQL type.
pub trait SqlType {
    /// The PostgreSQL type of its values.
    const OID: Oid;
}

/// A value sent as a statement parameter.
pub trait ToSql: Sync {
    /// The PostgreSQL type of the parameter.
    fn type_oid(&self) -> Oid;
    /// The text form; `None` is SQL `NULL`.
    fn to_sql(&self) -> Option<String>;
}

/// A value read from a result column.
pub trait FromSql: Sized {
    /// Decodes the text form of a column of type `oid`; `None` is SQL `NULL`.
    ///
    /// # Errors
    /// A message saying why the value cannot be this type.
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Self, String>;
}

fn present(text: Option<&str>) -> Result<&str, String> {
    text.ok_or_else(|| "is NULL (read it as an Option)".to_owned())
}

fn expect(oid: Oid, accepted: &[Oid], what: &str) -> Result<(), String> {
    if accepted.contains(&oid) { Ok(()) } else { Err(format!("is not {what} (PostgreSQL type {oid})")) }
}

macro_rules! sql_value {
    ($t:ty, $oid:expr) => {
        impl SqlType for $t {
            const OID: Oid = $oid;
        }
        impl ToSql for $t {
            fn type_oid(&self) -> Oid {
                $oid
            }
            fn to_sql(&self) -> Option<String> {
                Some(self.to_string())
            }
        }
    };
}

sql_value!(bool, oid::BOOL);
sql_value!(i16, oid::INT2);
sql_value!(i32, oid::INT4);
sql_value!(i64, oid::INT8);
sql_value!(String, oid::TEXT);
sql_value!(Uuid, oid::UUID);
sql_value!(Decimal, oid::NUMERIC);
sql_value!(Timestamp, oid::TIMESTAMPTZ);

impl SqlType for str {
    const OID: Oid = oid::TEXT;
}

impl ToSql for str {
    fn type_oid(&self) -> Oid {
        oid::TEXT
    }
    fn to_sql(&self) -> Option<String> {
        Some(self.to_owned())
    }
}

impl SqlType for f64 {
    const OID: Oid = oid::FLOAT8;
}

impl ToSql for f64 {
    fn type_oid(&self) -> Oid {
        oid::FLOAT8
    }
    fn to_sql(&self) -> Option<String> {
        Some(if self.is_nan() {
            "NaN".to_owned()
        } else if self.is_infinite() {
            if *self > 0.0 { "Infinity".to_owned() } else { "-Infinity".to_owned() }
        } else {
            format!("{self:?}") // the shortest text that reads back as the same double
        })
    }
}

impl SqlType for Value {
    const OID: Oid = oid::JSONB;
}

impl ToSql for Value {
    fn type_oid(&self) -> Oid {
        oid::JSONB
    }
    fn to_sql(&self) -> Option<String> {
        Some(self.to_json_string())
    }
}

impl SqlType for [u8] {
    const OID: Oid = oid::BYTEA;
}

impl ToSql for [u8] {
    fn type_oid(&self) -> Oid {
        oid::BYTEA
    }
    fn to_sql(&self) -> Option<String> {
        Some(format!("\\x{}", pso_core::ids::hex(self)))
    }
}

impl SqlType for Vec<u8> {
    const OID: Oid = oid::BYTEA;
}

impl ToSql for Vec<u8> {
    fn type_oid(&self) -> Oid {
        oid::BYTEA
    }
    fn to_sql(&self) -> Option<String> {
        self.as_slice().to_sql()
    }
}

impl<T: ToSql + SqlType> ToSql for Option<T> {
    fn type_oid(&self) -> Oid {
        T::OID
    }
    fn to_sql(&self) -> Option<String> {
        self.as_ref().and_then(ToSql::to_sql)
    }
}

impl<T: ToSql + ?Sized> ToSql for &T {
    fn type_oid(&self) -> Oid {
        (**self).type_oid()
    }
    fn to_sql(&self) -> Option<String> {
        (**self).to_sql()
    }
}

impl FromSql for bool {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<bool, String> {
        expect(oid, &[oid::BOOL], "a boolean")?;
        match present(text)? {
            "t" => Ok(true),
            "f" => Ok(false),
            other => Err(format!("is not a boolean ({other:?})")),
        }
    }
}

macro_rules! from_integer {
    ($t:ty, $($oid:expr),+) => {
        impl FromSql for $t {
            fn from_sql(text: Option<&str>, oid: Oid) -> Result<$t, String> {
                expect(oid, &[$($oid),+], concat!("an integer that fits ", stringify!($t)))?;
                present(text)?.parse::<$t>().map_err(|_| "is out of range".to_owned())
            }
        }
    };
}

from_integer!(i16, oid::INT2);
from_integer!(i32, oid::INT2, oid::INT4);
from_integer!(i64, oid::INT2, oid::INT4, oid::INT8);

impl FromSql for f64 {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<f64, String> {
        expect(oid, &[oid::FLOAT4, oid::FLOAT8], "a floating-point number")?;
        match present(text)? {
            "NaN" => Ok(f64::NAN),
            "Infinity" => Ok(f64::INFINITY),
            "-Infinity" => Ok(f64::NEG_INFINITY),
            other => other.parse().map_err(|_| format!("is not a number ({other:?})")),
        }
    }
}

impl FromSql for String {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<String, String> {
        expect(oid, &[oid::TEXT, oid::VARCHAR, oid::BPCHAR], "text")?;
        Ok(present(text)?.to_owned())
    }
}

impl FromSql for Uuid {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Uuid, String> {
        expect(oid, &[oid::UUID], "a uuid")?;
        present(text)?.parse().map_err(|_| "is not a uuid".to_owned())
    }
}

impl FromSql for Decimal {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Decimal, String> {
        expect(oid, &[oid::NUMERIC, oid::INT2, oid::INT4, oid::INT8], "a numeric")?;
        let text = present(text)?;
        text.parse().map_err(|_| format!("is not a decimal this runtime holds ({})", text.chars().take(40).collect::<String>()))
    }
}

impl FromSql for Timestamp {
    /// `2026-12-21 10:00:00.123456+00`: the ISO form with the session in UTC. Precision beyond milliseconds is truncated.
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Timestamp, String> {
        expect(oid, &[oid::TIMESTAMPTZ], "a timestamp with time zone")?;
        let text = present(text)?;
        let mut rfc3339 = text.replacen(' ', "T", 1);
        let bytes = rfc3339.as_bytes();
        let n = bytes.len();
        if n >= 3 && matches!(bytes[n - 3], b'+' | b'-') && bytes[n - 2].is_ascii_digit() && bytes[n - 1].is_ascii_digit() {
            rfc3339.push_str(":00");
        }
        rfc3339.parse().map_err(|_| format!("is not a timestamp this runtime holds ({text})"))
    }
}

impl FromSql for Value {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Value, String> {
        expect(oid, &[oid::JSON, oid::JSONB], "json")?;
        pso_json::parse(present(text)?).map_err(|e| format!("is not valid JSON ({e})"))
    }
}

impl FromSql for Vec<u8> {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Vec<u8>, String> {
        expect(oid, &[oid::BYTEA], "bytea")?;
        let hex = present(text)?.strip_prefix("\\x").ok_or_else(|| "is not in the hex bytea form".to_owned())?;
        if hex.len() % 2 != 0 {
            return Err("is not in the hex bytea form".to_owned());
        }
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| "is not in the hex bytea form".to_owned()))
            .collect()
    }
}

impl<T: FromSql> FromSql for Option<T> {
    fn from_sql(text: Option<&str>, oid: Oid) -> Result<Option<T>, String> {
        match text {
            None => Ok(None),
            Some(_) => T::from_sql(text, oid).map(Some),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{FromSql, ToSql, oid};
    use pso_core::{Decimal, Timestamp, Uuid};

    #[test]
    fn writes_parameters_in_text_form() {
        assert_eq!(true.to_sql().as_deref(), Some("true"));
        assert_eq!(0.1_f64.to_sql().as_deref(), Some("0.1"));
        assert_eq!(f64::NEG_INFINITY.to_sql().as_deref(), Some("-Infinity"));
        assert_eq!(vec![0u8, 255].to_sql().as_deref(), Some("\\x00ff"));
        assert_eq!(None::<i64>.to_sql(), None);
        assert_eq!(None::<i64>.type_oid(), oid::INT8);
        let ts: Timestamp = "2026-12-21T10:00:00.123Z".parse().unwrap();
        assert_eq!(ts.to_sql().as_deref(), Some("2026-12-21T10:00:00.123Z"));
        assert_eq!("12.50".parse::<Decimal>().unwrap().to_sql().as_deref(), Some("12.50"));
    }

    #[test]
    fn reads_columns_strictly() {
        assert_eq!(i64::from_sql(Some("42"), oid::INT4), Ok(42));
        assert!(i16::from_sql(Some("70000"), oid::INT4).is_err(), "a wider column");
        assert!(i64::from_sql(Some("42"), oid::TEXT).is_err(), "another type");
        assert!(i64::from_sql(None, oid::INT8).is_err(), "NULL into a non-Option");
        assert_eq!(Option::<i64>::from_sql(None, oid::INT8), Ok(None));
        assert_eq!(bool::from_sql(Some("t"), oid::BOOL), Ok(true));
        let ts = Timestamp::from_sql(Some("2026-12-21 10:00:00.123456+00"), oid::TIMESTAMPTZ).unwrap();
        assert_eq!(ts.to_string(), "2026-12-21T10:00:00.123Z");
        let ts = Timestamp::from_sql(Some("2026-12-21 10:00:00+05:30"), oid::TIMESTAMPTZ).unwrap();
        assert_eq!(ts.to_string(), "2026-12-21T04:30:00.000Z");
        assert!(Timestamp::from_sql(Some("infinity"), oid::TIMESTAMPTZ).is_err());
        assert_eq!(Decimal::from_sql(Some("12.50"), oid::NUMERIC).unwrap().to_string(), "12.50");
        assert!(Decimal::from_sql(Some("NaN"), oid::NUMERIC).is_err());
        let id = "3f2b8c1e-5d4a-4f6b-9a7c-1e2d3c4b5a69";
        assert_eq!(Uuid::from_sql(Some(id), oid::UUID).unwrap().to_string(), id);
        assert_eq!(Vec::<u8>::from_sql(Some("\\x00ff"), oid::BYTEA), Ok(vec![0, 255]));
        assert!(Vec::<u8>::from_sql(Some("\\x0"), oid::BYTEA).is_err());
    }
}
