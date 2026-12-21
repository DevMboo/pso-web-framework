//! Random bytes from the operating system (through `ring`), UUIDs and hexadecimal ids.

use std::fmt;
use std::str::FromStr;

use pso_json::{DecodeError, FromJson, ToJson, Value};
use ring::rand::{SecureRandom, SystemRandom};

/// The operating system refused to give random bytes. It does not happen on a working system; a caller answers 500.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RandomUnavailable;

impl fmt::Display for RandomUnavailable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the operating system random source is unavailable")
    }
}

impl std::error::Error for RandomUnavailable {}

/// Fills `bytes` with cryptographically secure random bytes.
///
/// # Errors
/// [`RandomUnavailable`] when the operating system source fails.
pub fn fill_random(bytes: &mut [u8]) -> Result<(), RandomUnavailable> {
    SystemRandom::new().fill(bytes).map_err(|_| RandomUnavailable)
}

/// `count` random bytes as lower-case hexadecimal (trace and span ids).
///
/// # Errors
/// [`RandomUnavailable`] when the operating system source fails.
pub fn random_hex(count: usize) -> Result<String, RandomUnavailable> {
    let mut bytes = vec![0u8; count];
    fill_random(&mut bytes)?;
    Ok(hex(&bytes))
}

/// Lower-case hexadecimal of `bytes`.
pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from(DIGITS[usize::from(b >> 4)]));
        out.push(char::from(DIGITS[usize::from(b & 0x0f)]));
    }
    out
}

/// A UUID, written in the canonical lower-case form `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Uuid([u8; 16]);

impl Uuid {
    /// A random (version 4) UUID.
    ///
    /// # Errors
    /// [`RandomUnavailable`] when the operating system source fails.
    pub fn new_v4() -> Result<Uuid, RandomUnavailable> {
        let mut b = [0u8; 16];
        fill_random(&mut b)?;
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        Ok(Uuid(b))
    }

    /// The UUID of these 16 bytes.
    pub const fn from_bytes(bytes: [u8; 16]) -> Uuid {
        Uuid(bytes)
    }

    /// The 16 bytes.
    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

/// Text that is not a UUID in the canonical 8-4-4-4-12 form.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidUuid;

impl fmt::Display for InvalidUuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("must be a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)")
    }
}

impl std::error::Error for InvalidUuid {}

impl FromStr for Uuid {
    type Err = InvalidUuid;

    /// Accepts exactly the canonical form, in either case; nothing else (no braces, no `urn:uuid:`, no missing hyphens).
    fn from_str(text: &str) -> Result<Uuid, InvalidUuid> {
        let bytes = text.as_bytes();
        if bytes.len() != 36 {
            return Err(InvalidUuid);
        }
        let mut out = [0u8; 16];
        let mut nibbles = 0usize;
        for (i, &c) in bytes.iter().enumerate() {
            if matches!(i, 8 | 13 | 18 | 23) {
                if c != b'-' {
                    return Err(InvalidUuid);
                }
                continue;
            }
            let digit = char::from(c).to_digit(16).ok_or(InvalidUuid)?;
            let digit = u8::try_from(digit).map_err(|_| InvalidUuid)?;
            let slot = &mut out[nibbles / 2];
            *slot = if nibbles.is_multiple_of(2) { digit << 4 } else { *slot | digit };
            nibbles += 1;
        }
        Ok(Uuid(out))
    }
}

impl fmt::Display for Uuid {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let h = hex(&self.0);
        write!(f, "{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
    }
}

impl ToJson for Uuid {
    fn to_json(&self) -> Value {
        Value::String(self.to_string())
    }
}

impl FromJson for Uuid {
    fn from_json(value: &Value) -> Result<Uuid, DecodeError> {
        let text = value.as_str().ok_or_else(|| DecodeError::expected("a string", value))?;
        text.parse().map_err(|e: InvalidUuid| DecodeError::invalid(e.to_string()))
    }
}
