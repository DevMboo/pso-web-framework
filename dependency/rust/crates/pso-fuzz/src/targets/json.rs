//! The JSON parser (every request body and every token's header and claims go through it) and base64url (every token segment).

use pso_core::base64::url as base64url;
use pso_json::{Limits, Value};

/// The JSON parser with the default limits. Properties:
///
/// - `utf8`: an accepted document is valid UTF-8;
/// - `depth`: an accepted document is no deeper than the limit;
/// - `roundtrip`: what PSO writes from an accepted document is accepted again, and written again identically.
///
/// # Errors
/// The property that was broken.
pub fn json(data: &[u8]) -> Result<String, String> {
    let limits = Limits::default();
    match pso_json::parse_bytes(data, limits) {
        Ok(value) => {
            if std::str::from_utf8(data).is_err() {
                return Err("utf8: a document that is not valid UTF-8 was accepted".to_owned());
            }
            let depth = depth(&value);
            if depth > limits.max_depth {
                return Err(format!("depth: a document {depth} levels deep was accepted (limit {})", limits.max_depth));
            }
            let written = pso_json::to_string(&value);
            let again = pso_json::parse_with(&written, limits)
                .map_err(|e| format!("roundtrip: PSO's own output of an accepted document is refused ({:?})", e.kind()))?;
            if pso_json::to_string(&again) != written {
                return Err(format!("roundtrip: written twice, the document changes ({written:?})"));
            }
            Ok(format!("accepted {} depth {}", value.kind(), depth.min(4)))
        }
        Err(e) => Ok(format!("refused {:?}", e.kind())),
    }
}

fn depth(value: &Value) -> usize {
    match value {
        Value::Array(items) => 1 + items.iter().map(depth).max().unwrap_or(0),
        Value::Object(map) => 1 + map.iter().map(|(_, v)| depth(v)).max().unwrap_or(0),
        _ => 0,
    }
}

/// base64url as tokens use it. Property `roundtrip`: decoded bytes encode back to text that decodes to the same bytes.
///
/// # Errors
/// The property that was broken.
pub fn base64(data: &[u8]) -> Result<String, String> {
    let text = String::from_utf8_lossy(data);
    match base64url::decode(&text) {
        Ok(bytes) => {
            let encoded = base64url::encode(&bytes);
            if base64url::decode(&encoded).as_deref() != Ok(&bytes[..]) {
                return Err("roundtrip: encode then decode does not give the bytes back".to_owned());
            }
            Ok(format!("decoded {}", bytes.len() % 3))
        }
        Err(_) => Ok("refused".to_owned()),
    }
}

/// The tokens JSON gives a meaning to.
pub const DICTIONARY: &[&[u8]] = &[
    b"{",
    b"}",
    b"[",
    b"]",
    b"\"",
    b":",
    b",",
    b"true",
    b"false",
    b"null",
    b"-",
    b"0.",
    b"e+",
    b"E-",
    b"\\u",
    b"\\uD83D\\uDE00",
    b"\\n",
    b"\\/",
    b"\"a\":",
    b"\xef\xbb\xbf",
    b"\xf0\x9f\x98\x80",
];

/// Valid documents and the cases JSON parsers disagree on.
pub fn json_seeds() -> Vec<Vec<u8>> {
    [
        r#"{"name":"Lamp","price":"19.90","stock":3,"tags":["a","b"],"active":true,"note":null}"#,
        "[1,-0,2.5e10,1E-7,18446744073709551615,9223372036854775807,-9223372036854775808]",
        r#""\u00e9\ud83d\ude00\n\t\"\\""#,
        r#"{"a":1,"a":2}"#,
        "[[[[[[[[[[[[[[[[[[[[1]]]]]]]]]]]]]]]]]]]]",
        r#"{"a":"\ud800"}"#,
        "[01]",
        "[1.]",
        "[.5]",
        "[1e309]",
        "[NaN]",
        "\u{feff}{}",
        "{\"a\":\"\u{0}\"}",
        "[1,]",
        " \t\r\n{}\n",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}

/// base64url texts, valid and not.
pub fn base64_seeds() -> Vec<Vec<u8>> {
    ["", "QQ", "QUI", "QUJD", "QUJD==", "-_-_", "+/+/", "QQ=", "Q", "eyJhbGciOiJFUzI1NiJ9", " QQ"]
        .iter()
        .map(|s| s.as_bytes().to_vec())
        .collect()
}
