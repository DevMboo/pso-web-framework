//! Exact decimal numbers for money and quantities: an integer of units and a scale (`12.50` is 1250 units at scale 2). They are read from a
//! JSON string or number and written as a JSON string, so the exact value survives every client (a float would not).

use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;

use pso_json::{DecodeError, FromJson, ToJson, Value};

/// The most significant digits a decimal holds (what PostgreSQL `numeric(28, s)` holds, and far inside `i128`).
pub const MAX_DIGITS: u32 = 28;

/// An exact decimal number.
#[derive(Clone, Copy, Debug, Eq)]
pub struct Decimal {
    units: i128,
    scale: u32,
}

impl Decimal {
    /// `units / 10^scale`, when it has at most [`MAX_DIGITS`] digits and `scale <= MAX_DIGITS`.
    pub fn new(units: i128, scale: u32) -> Option<Decimal> {
        (scale <= MAX_DIGITS && digits(units) <= MAX_DIGITS).then_some(Decimal { units, scale })
    }

    /// The integer of units.
    pub fn units(self) -> i128 {
        self.units
    }

    /// The number of digits after the decimal point.
    pub fn scale(self) -> u32 {
        self.scale
    }

    /// The same value at `scale` digits after the point, when that loses nothing (`12.5` at scale 2 is `12.50`; `12.555` is `None`).
    pub fn rescale(self, scale: u32) -> Option<Decimal> {
        match scale.cmp(&self.scale) {
            Ordering::Equal => Some(self),
            Ordering::Greater => {
                let units = self.units.checked_mul(10_i128.checked_pow(scale - self.scale)?)?;
                Decimal::new(units, scale)
            }
            Ordering::Less => {
                let factor = 10_i128.checked_pow(self.scale - scale)?;
                (self.units % factor == 0).then(|| Decimal { units: self.units / factor, scale })
            }
        }
    }

    /// Whether the value is below zero.
    pub fn is_negative(self) -> bool {
        self.units < 0
    }

    /// The text with exactly `scale` digits after the point, when the value fits that scale.
    pub fn to_fixed(self, scale: u32) -> Option<String> {
        self.rescale(scale).map(|d| d.to_string())
    }
}

fn digits(units: i128) -> u32 {
    units.unsigned_abs().checked_ilog10().map_or(1, |d| d + 1)
}

impl PartialEq for Decimal {
    fn eq(&self, other: &Decimal) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl PartialOrd for Decimal {
    fn partial_cmp(&self, other: &Decimal) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Decimal {
    /// Numeric order: `1.50` equals `1.5`.
    fn cmp(&self, other: &Decimal) -> Ordering {
        // integer parts first, then the fractions at the common scale: each fraction is below 10^28, so nothing overflows
        let (a_int, a_frac) = (self.units / 10_i128.pow(self.scale), self.units % 10_i128.pow(self.scale));
        let (b_int, b_frac) = (other.units / 10_i128.pow(other.scale), other.units % 10_i128.pow(other.scale));
        let scale = self.scale.max(other.scale);
        a_int.cmp(&b_int).then_with(|| (a_frac * 10_i128.pow(scale - self.scale)).cmp(&(b_frac * 10_i128.pow(scale - other.scale))))
    }
}

impl fmt::Display for Decimal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let sign = if self.units < 0 { "-" } else { "" };
        let abs = self.units.unsigned_abs().to_string();
        let scale = usize::try_from(self.scale).map_err(|_| fmt::Error)?;
        if scale == 0 {
            return write!(f, "{sign}{abs}");
        }
        let padded = format!("{abs:0>width$}", width = scale + 1);
        let (int, frac) = padded.split_at(padded.len() - scale);
        write!(f, "{sign}{int}.{frac}")
    }
}

/// Text that is not a plain decimal number within [`MAX_DIGITS`] digits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidDecimal;

impl fmt::Display for InvalidDecimal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "must be a decimal number of at most {MAX_DIGITS} digits (12.50)")
    }
}

impl std::error::Error for InvalidDecimal {}

impl FromStr for Decimal {
    type Err = InvalidDecimal;

    /// `-?digits(.digits)?`; no exponent, no sign `+`, no spaces, no thousands separators.
    fn from_str(text: &str) -> Result<Decimal, InvalidDecimal> {
        let (negative, body) = match text.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, text),
        };
        let (int, frac) = body.split_once('.').unwrap_or((body, ""));
        let valid = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
        if int.is_empty() || !valid(int) || !valid(frac) || (body.contains('.') && frac.is_empty()) {
            return Err(InvalidDecimal);
        }
        let all = format!("{int}{frac}");
        let significant = all.trim_start_matches('0');
        if significant.len() > usize::try_from(MAX_DIGITS).map_err(|_| InvalidDecimal)? {
            return Err(InvalidDecimal);
        }
        let magnitude: i128 = if significant.is_empty() { 0 } else { significant.parse().map_err(|_| InvalidDecimal)? };
        let scale = u32::try_from(frac.len()).map_err(|_| InvalidDecimal)?;
        Decimal::new(if negative { -magnitude } else { magnitude }, scale).ok_or(InvalidDecimal)
    }
}

impl ToJson for Decimal {
    /// A JSON string, so the exact value survives clients that read numbers as floats.
    fn to_json(&self) -> Value {
        Value::String(self.to_string())
    }
}

impl FromJson for Decimal {
    /// A JSON string (`"12.50"`) or number (`12.5`).
    fn from_json(value: &Value) -> Result<Decimal, DecodeError> {
        let text = match value {
            Value::String(s) => s.clone(),
            Value::Number(n) => n.to_string(),
            other => return Err(DecodeError::expected("a decimal number", other)),
        };
        text.parse().map_err(|e: InvalidDecimal| DecodeError::invalid(e.to_string()))
    }
}
