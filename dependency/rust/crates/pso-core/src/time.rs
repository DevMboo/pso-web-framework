//! UTC instants with millisecond precision, written as RFC 3339 (`2026-12-21T09:15:00.250Z`), the form every PSO runtime uses on the
//! wire and in logs. The calendar arithmetic is the proleptic Gregorian algorithm of Howard Hinnant (`days_from_civil`).

use std::fmt;
use std::str::FromStr;
use std::time::{SystemTime, UNIX_EPOCH};

use pso_json::{DecodeError, FromJson, ToJson, Value};

/// A UTC instant, in milliseconds since 1970-01-01T00:00:00Z, between the years 0001 and 9999.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Timestamp {
    millis: i64,
}

const MIN_MILLIS: i64 = -62_135_596_800_000; // 0001-01-01T00:00:00Z
const MAX_MILLIS: i64 = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

impl Timestamp {
    /// The current time.
    pub fn now() -> Timestamp {
        let millis = match SystemTime::now().duration_since(UNIX_EPOCH) {
            Ok(d) => i64::try_from(d.as_millis()).unwrap_or(MAX_MILLIS),
            // a clock before 1970 is a broken clock; the epoch is the closest valid answer
            Err(_) => 0,
        };
        Timestamp { millis: millis.min(MAX_MILLIS) }
    }

    /// The instant `millis` milliseconds after the Unix epoch, when it lies within the years 0001..9999.
    pub fn from_unix_millis(millis: i64) -> Option<Timestamp> {
        (MIN_MILLIS..=MAX_MILLIS).contains(&millis).then_some(Timestamp { millis })
    }

    /// Milliseconds since the Unix epoch.
    pub fn unix_millis(self) -> i64 {
        self.millis
    }

    /// Whole seconds since the Unix epoch (rounded down).
    pub fn unix_seconds(self) -> i64 {
        self.millis.div_euclid(1000)
    }
}

/// Days since 1970-01-01 of a civil date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The civil date of a day count since 1970-01-01.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

impl fmt::Display for Timestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let days = self.millis.div_euclid(86_400_000);
        let rest = self.millis.rem_euclid(86_400_000);
        let (year, month, day) = civil_from_days(days);
        let (h, m, s, ms) = (rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000);
        write!(f, "{year:04}-{month:02}-{day:02}T{h:02}:{m:02}:{s:02}.{ms:03}Z")
    }
}

/// Text that is not an RFC 3339 date-time with an explicit offset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidTimestamp;

impl fmt::Display for InvalidTimestamp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("must be an RFC 3339 date-time with an offset (2026-01-31T12:00:00Z)")
    }
}

impl std::error::Error for InvalidTimestamp {}

impl FromStr for Timestamp {
    type Err = InvalidTimestamp;

    /// `YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`; `t` and `z` are accepted in lower case, as RFC 3339 allows. Fractions beyond
    /// milliseconds are truncated. A leap second (`:60`) is refused.
    fn from_str(text: &str) -> Result<Timestamp, InvalidTimestamp> {
        let b = text.as_bytes();
        let num = |range: std::ops::Range<usize>| -> Result<i64, InvalidTimestamp> {
            let digits = b.get(range).ok_or(InvalidTimestamp)?;
            digits
                .iter()
                .try_fold(0i64, |acc, &d| if d.is_ascii_digit() { Ok(acc * 10 + i64::from(d - b'0')) } else { Err(InvalidTimestamp) })
        };
        let sep = |i: usize, allowed: &[u8]| b.get(i).is_some_and(|c| allowed.contains(c));
        if !(sep(4, b"-") && sep(7, b"-") && sep(10, b"Tt") && sep(13, b":") && sep(16, b":")) {
            return Err(InvalidTimestamp);
        }
        let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
        let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);
        if year < 1 || !(1..=12).contains(&month) || day < 1 || day > days_in_month(year, month) || hour > 23 || minute > 59 || second > 59
        {
            return Err(InvalidTimestamp);
        }
        let mut pos = 19;
        let mut millis = 0;
        if b.get(pos) == Some(&b'.') {
            pos += 1;
            let start = pos;
            while b.get(pos).is_some_and(u8::is_ascii_digit) {
                pos += 1;
            }
            if pos == start {
                return Err(InvalidTimestamp);
            }
            let take = (pos - start).min(3);
            millis = num(start..start + take)? * 10_i64.pow(u32::try_from(3 - take).map_err(|_| InvalidTimestamp)?);
        }
        let offset_minutes = match b.get(pos) {
            Some(b'Z' | b'z') if b.len() == pos + 1 => 0,
            Some(&sign @ (b'+' | b'-')) if b.len() == pos + 6 && b[pos + 3] == b':' => {
                let (oh, om) = (num(pos + 1..pos + 3)?, num(pos + 4..pos + 6)?);
                if oh > 23 || om > 59 {
                    return Err(InvalidTimestamp);
                }
                let total = oh * 60 + om;
                if sign == b'-' { -total } else { total }
            }
            _ => return Err(InvalidTimestamp),
        };
        let local = days_from_civil(year, month, day) * 86_400_000 + ((hour * 60 + minute) * 60 + second) * 1000 + millis;
        Timestamp::from_unix_millis(local - offset_minutes * 60_000).ok_or(InvalidTimestamp)
    }
}

impl ToJson for Timestamp {
    fn to_json(&self) -> Value {
        Value::String(self.to_string())
    }
}

impl FromJson for Timestamp {
    fn from_json(value: &Value) -> Result<Timestamp, DecodeError> {
        let text = value.as_str().ok_or_else(|| DecodeError::expected("a string", value))?;
        text.parse().map_err(|e: InvalidTimestamp| DecodeError::invalid(e.to_string()))
    }
}
