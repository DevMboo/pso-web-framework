//! What PSO Dispatch reads from a broker: the canonical envelope of every message, the RESP replies of Redis, and the regular
//! expressions of the payload contracts (a `pattern` is written by a developer, but runs on every payload).

use pso_dispatch::envelope::{Envelope, MAX_BYTES};
use pso_dispatch::regex::Regex;
use pso_redis::{Limits, Reply, decode};

/// The canonical envelope. Properties:
///
/// - `canonical`: an accepted message is written as canonical bytes, which are accepted again as the same envelope (the same
///   metadata; the payload's members in canonical order, so only the bytes compare);
/// - `stable`: written twice, the canonical bytes are identical (what is signed is what is sent).
///
/// # Errors
/// The property that was broken.
pub fn envelope(data: &[u8]) -> Result<String, String> {
    match Envelope::parse(data, MAX_BYTES) {
        Ok(envelope) => {
            let bytes = envelope.to_bytes().map_err(|e| format!("canonical: an accepted envelope cannot be written ({})", e.code))?;
            let again = Envelope::parse(&bytes, MAX_BYTES)
                .map_err(|e| format!("canonical: the canonical bytes of an accepted envelope are refused ({})", e.code))?;
            let metadata = |e: &Envelope| Envelope { payload: pso_json::Value::Null, ..e.clone() };
            if metadata(&again) != metadata(&envelope) {
                return Err("canonical: the canonical bytes read back as another envelope".to_owned());
            }
            if again.to_bytes().ok().as_deref() != Some(&bytes[..]) {
                return Err("stable: written twice, the canonical bytes change".to_owned());
            }
            Ok(format!("accepted {}", if bytes == data { "canonical" } else { "rewritten" }))
        }
        Err(e) => Ok(format!("refused {}", e.code)),
    }
}

/// The limits the target decodes with: small, so the fuzzer reaches them.
const LIMITS: Limits = Limits { max_bulk: 4096, max_elements: 64, max_depth: 8, max_line: 256 };

/// A RESP2 reply from a server. Properties:
///
/// - `bounds`: an accepted reply used at least one byte and no more than were given;
/// - `prefix`: the bytes a reply used decode alone to the same reply, and any shorter prefix of them is incomplete (never an
///   error and never another reply: the connection waits for the rest);
/// - `roundtrip`: the reply written in RESP2 decodes to itself (with the default limits: a status or error line that is not UTF-8
///   is read with replacement characters, which are longer than the bytes they replace).
///
/// # Errors
/// The property that was broken.
pub fn resp(data: &[u8]) -> Result<String, String> {
    match decode(data, &LIMITS) {
        Ok(Some((reply, used))) => {
            if used == 0 || used > data.len() {
                return Err(format!("bounds: a reply used {used} of {} bytes", data.len()));
            }
            if decode(&data[..used], &LIMITS).ok().flatten() != Some((reply.clone(), used)) {
                return Err("prefix: the bytes of a reply do not decode alone to the same reply".to_owned());
            }
            if let Some(cut) = data[..used].len().checked_sub(1)
                && !matches!(decode(&data[..cut], &LIMITS), Ok(None))
            {
                return Err("prefix: a reply cut short is not reported as incomplete".to_owned());
            }
            let written = encode(&reply);
            if decode(&written, &Limits::default()).ok().flatten() != Some((reply.clone(), written.len())) {
                return Err(format!("roundtrip: the reply written in RESP2 does not decode to itself ({reply:?})"));
            }
            Ok(format!("reply {}", kind(&reply)))
        }
        Ok(None) => Ok("incomplete".to_owned()),
        Err(_) => Ok("refused".to_owned()),
    }
}

fn kind(reply: &Reply) -> &'static str {
    match reply {
        Reply::Status(_) => "status",
        Reply::Error(_) => "error",
        Reply::Integer(_) => "integer",
        Reply::Bulk(_) => "bulk",
        Reply::Nil => "nil",
        Reply::Array(_) => "array",
    }
}

fn encode(reply: &Reply) -> Vec<u8> {
    let mut out = Vec::new();
    write(reply, &mut out);
    out
}

fn write(reply: &Reply, out: &mut Vec<u8>) {
    match reply {
        Reply::Status(s) => out.extend_from_slice(format!("+{s}\r\n").as_bytes()),
        Reply::Error(s) => out.extend_from_slice(format!("-{s}\r\n").as_bytes()),
        Reply::Integer(n) => out.extend_from_slice(format!(":{n}\r\n").as_bytes()),
        Reply::Bulk(b) => {
            out.extend_from_slice(format!("${}\r\n", b.len()).as_bytes());
            out.extend_from_slice(b);
            out.extend_from_slice(b"\r\n");
        }
        Reply::Nil => out.extend_from_slice(b"$-1\r\n"),
        Reply::Array(items) => {
            out.extend_from_slice(format!("*{}\r\n", items.len()).as_bytes());
            for item in items {
                write(item, out);
            }
        }
    }
}

/// A contract `pattern` and a subject: the first line is the pattern, the rest the text. Properties:
///
/// - `deterministic`: the same pattern on the same text answers the same twice;
/// - `literal`: a pattern of letters and digits only matches exactly the texts that contain it.
///
/// The engine is linear in the text (no backtracking), so the engine's per-input deadline also guards against slow patterns.
///
/// # Errors
/// The property that was broken.
pub fn regex(data: &[u8]) -> Result<String, String> {
    let text = String::from_utf8_lossy(data);
    let (pattern, subject) = text.split_once('\n').unwrap_or((&text, ""));
    match Regex::new(pattern) {
        Ok(re) => {
            let matched = re.is_match(subject);
            if re.is_match(subject) != matched {
                return Err("deterministic: the same text matched, then did not".to_owned());
            }
            if !pattern.is_empty() && pattern.chars().all(char::is_alphanumeric) && matched != subject.contains(pattern) {
                return Err(format!("literal: /{pattern}/ on {subject:?} answered {matched}"));
            }
            Ok(format!("compiled {}", if matched { "match" } else { "no match" }))
        }
        Err(_) => Ok("refused".to_owned()),
    }
}

/// The field names and values of the envelope.
pub const ENVELOPE_DICTIONARY: &[&[u8]] = &[
    b"\"envelopeVersion\":1",
    b"\"id\":",
    b"\"type\":\"orders.placed\"",
    b"\"version\":1",
    b"\"source\":\"orders\"",
    b"\"occurredAt\":\"2026-12-21T10:00:00.000Z\"",
    b"\"correlationId\":",
    b"\"causationId\":",
    b"\"trace\":{\"traceparent\":\"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\"}",
    b"\"contentType\":\"application/json\"",
    b"\"payload\":",
    b"\"__proto__\":",
    b"{",
    b"}",
    b",",
];

/// The bytes RESP2 gives a meaning to.
pub const RESP_DICTIONARY: &[&[u8]] =
    &[b"+", b"-", b":", b"$", b"*", b"\r\n", b"-1", b"0", b"OK", b"ERR", b"NOGROUP", b"$-1\r\n", b"*-1\r\n", b"*2\r\n"];

/// The syntax of the pattern subset.
pub const REGEX_DICTIONARY: &[&[u8]] = &[
    b"(",
    b")",
    b"(?:",
    b"[",
    b"[^",
    b"]",
    b"*",
    b"+",
    b"?",
    b"*?",
    b"{2,}",
    b"{1000}",
    b"|",
    b"^",
    b"$",
    b".",
    b"\\d",
    b"\\w",
    b"\\s",
    b"\\b",
    b"\\u00e9",
    b"\\uD83D\\uDE00",
    b"\\1",
    b"(?=",
    b"\\p{L}",
    b"\n",
];

/// Valid envelopes and the cases a reader must refuse.
pub fn envelope_seeds() -> Vec<Vec<u8>> {
    const VALID: &str = r#"{"envelopeVersion":1,"id":"7d0f3c1e-0000-4000-8000-000000000001","type":"orders.placed","version":1,"source":"orders","occurredAt":"2026-12-21T10:00:00.000Z","correlationId":"corr-1","contentType":"application/json","payload":{"orderId":"o-1","total":"12.50"}}"#;
    [
        VALID.to_owned(),
        VALID.replace(r#""correlationId":"corr-1","#, r#""correlationId":"corr-1","causationId":"c-0","trace":{"traceparent":"00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01"},"#),
        VALID.replace(r#""payload":{"orderId":"o-1","total":"12.50"}"#, r#""payload":{"z":1,"a":[1,{"b":null}],"é":"\ud83d\ude00"}"#),
        VALID.replace(r#""envelopeVersion":1"#, r#""envelopeVersion":2"#),
        VALID.replace(r#""payload":"#, r#""extra":true,"payload":"#),
        VALID.replace(r#""payload":{"#, r#""payload":{"__proto__":{"x":1},"#),
        VALID.replace("orders.placed", "Orders Placed"),
        r#"{"payload":[1,2,3]}"#.to_owned(),
        "[]".to_owned(),
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}

/// Replies of every type, nested ones, and broken ones.
pub fn resp_seeds() -> Vec<Vec<u8>> {
    [
        &b"+OK\r\n"[..],
        b"-ERR unknown command\r\n",
        b":1797894381887\r\n",
        b"$5\r\nhello\r\n",
        b"$0\r\n\r\n",
        b"$-1\r\n",
        b"*-1\r\n",
        b"*2\r\n*2\r\n$6\r\norders\r\n*1\r\n*2\r\n$15\r\n1797894381887-0\r\n*2\r\n$8\r\nenvelope\r\n$2\r\n{}\r\n:0\r\n",
        b"*1\r\n-NOGROUP no such group\r\n",
        b"$5\r\nhel",
        b"$99999999999999999999\r\n",
        b":-9223372036854775808\r\n",
        b"*3\r\n:1\r\n",
        b"?\r\n",
    ]
    .iter()
    .map(|s| s.to_vec())
    .collect()
}

/// The patterns contracts use, and the constructs the subset refuses.
pub fn regex_seeds() -> Vec<Vec<u8>> {
    [
        "^[A-Z]{3}-\\d{4}$\nABC-1234",
        "^[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}$\nana@example.com",
        "(a+)+$\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!",
        "(?:x|y)*z\nxyxyxyz",
        "\\uD83D\\uDE00\n\u{1F600}",
        "^.$\n\u{1F600}",
        "(a)\\1\naa",
        "(?=a)\na",
        "\\p{L}\na",
        "[z-a]\nb",
        "a{2,1}\naa",
        "abc\nxxabcxx",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}
