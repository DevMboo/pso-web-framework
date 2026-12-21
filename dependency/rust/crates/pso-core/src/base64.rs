//! Base64 (RFC 4648), strict: one value has exactly one spelling.
//!
//! * [`url`]: the URL-safe alphabet without padding, as JOSE (tokens, keys) uses it;
//! * [`standard`]: the standard alphabet with padding, as SCRAM and PEM use it.
//!
//! Refused: characters outside the alphabet, a length an encoder cannot produce, padding where the variant has none (or missing where it
//! has), and unused trailing bits that are not zero (a non-canonical spelling must not be accepted as the same value).

/// Why a text is not canonical base64.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InvalidBase64;

impl std::fmt::Display for InvalidBase64 {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("not canonical base64")
    }
}

impl std::error::Error for InvalidBase64 {}

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

fn encode_with(bytes: &[u8], alphabet: &[u8; 64], pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], chunk.get(1).copied().unwrap_or(0), chunk.get(2).copied().unwrap_or(0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(char::from(alphabet[((n >> (18 - 6 * i)) & 63) as usize]));
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

fn decode_with(text: &str, alphabet: &[u8; 64], pad: bool) -> Result<Vec<u8>, InvalidBase64> {
    let mut bytes = text.as_bytes();
    if pad {
        if !bytes.len().is_multiple_of(4) {
            return Err(InvalidBase64);
        }
        let padding = bytes.iter().rev().take_while(|b| **b == b'=').count();
        if padding > 2 {
            return Err(InvalidBase64);
        }
        bytes = &bytes[..bytes.len() - padding];
    }
    if bytes.len() % 4 == 1 {
        return Err(InvalidBase64);
    }
    let value = |c: u8| alphabet.iter().position(|a| *a == c).and_then(|v| u32::try_from(v).ok()).ok_or(InvalidBase64);
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut n = 0u32;
        for &c in chunk {
            n = (n << 6) | value(c)?;
        }
        let unused_bits = match chunk.len() {
            4 => 0,
            3 => 2,
            _ => 4,
        };
        if n & ((1 << unused_bits) - 1) != 0 {
            return Err(InvalidBase64);
        }
        let n = n << (6 * (4 - chunk.len()));
        let [_, b0, b1, b2] = n.to_be_bytes();
        out.extend_from_slice(&[b0, b1, b2][..chunk.len() - 1]);
    }
    Ok(out)
}

/// The URL-safe alphabet without padding (JOSE).
pub mod url {
    use super::{InvalidBase64, URL, decode_with, encode_with};

    /// Encodes.
    pub fn encode(bytes: &[u8]) -> String {
        encode_with(bytes, URL, false)
    }

    /// Decodes canonical, unpadded base64url.
    ///
    /// # Errors
    /// [`InvalidBase64`] for anything an encoder would not have written.
    pub fn decode(text: &str) -> Result<Vec<u8>, InvalidBase64> {
        decode_with(text, URL, false)
    }
}

/// The standard alphabet with padding (SCRAM, PEM).
pub mod standard {
    use super::{InvalidBase64, STANDARD, decode_with, encode_with};

    /// Encodes.
    pub fn encode(bytes: &[u8]) -> String {
        encode_with(bytes, STANDARD, true)
    }

    /// Decodes canonical, padded base64.
    ///
    /// # Errors
    /// [`InvalidBase64`] for anything an encoder would not have written.
    pub fn decode(text: &str) -> Result<Vec<u8>, InvalidBase64> {
        decode_with(text, STANDARD, true)
    }
}

#[cfg(test)]
mod tests {
    use super::{InvalidBase64, standard, url};

    #[test]
    fn round_trips_every_length() {
        let data: Vec<u8> = (0..=255).collect();
        for len in 0..40 {
            assert_eq!(url::decode(&url::encode(&data[..len])).unwrap(), &data[..len]);
            assert_eq!(standard::decode(&standard::encode(&data[..len])).unwrap(), &data[..len]);
        }
        assert_eq!(url::encode(b"\xfb\xff"), "-_8");
        assert_eq!(standard::encode(b"\xfb\xff"), "+/8=");
        assert_eq!(standard::encode(b"n,,"), "biws");
        assert_eq!(standard::encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(standard::encode(b"fo"), "Zm8=");
    }

    #[test]
    fn refuses_what_an_encoder_never_writes() {
        for text in ["a", "ab=", "ab==", "a+b/", "ab c", "AB", "ABD"] {
            assert_eq!(url::decode(text), Err(InvalidBase64), "url {text}");
        }
        assert_eq!(url::decode("AQ").unwrap(), [1]);
        assert_eq!(url::decode("ABA").unwrap(), [0, 16]);
        for text in ["Zm8", "Zm9=", "Z===", "Zm-_", "Zm8=Zm8="] {
            assert_eq!(standard::decode(text), Err(InvalidBase64), "standard {text}");
        }
        assert_eq!(standard::decode("Zm8=").unwrap(), b"fo");
    }
}
