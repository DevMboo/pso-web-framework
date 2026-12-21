//! The HTTP head parser and the chunked body decoder: the code every request reaches before any authentication.

use pso_http::body::{BodyError, ChunkedDecoder};
use pso_http::head::{Framing, Head, HeadError, HeadLimits, parse_head};
use pso_http::headers::is_tchar;

/// The head parser, with the default limits and with tight ones (so the limits themselves are reached). Properties:
///
/// - `consumed`: an accepted head says it used between 1 and all of the bytes;
/// - `boundary`: the head's bytes alone parse to the same head (the body after it changes nothing);
/// - `incremental`: before the end of the head, every prefix is "more bytes needed", never a head or a refusal;
/// - `monotonic`: when the whole input is only incomplete, no prefix of it is refused;
/// - `accepted`: an accepted head is unambiguous: an origin-form target, token names, values without control bytes, never
///   `Transfer-Encoding` together with `Content-Length`, a framing that matches the fields, one `Host` in HTTP/1.1.
///
/// # Errors
/// The property that was broken.
pub fn http_head(data: &[u8]) -> Result<String, String> {
    let tight = HeadLimits { max_head_bytes: 256, max_headers: 4, max_target_bytes: 64 };
    let a = head_properties(data, &HeadLimits::default())?;
    let b = head_properties(data, &tight)?;
    Ok(format!("{a} | tight {b}"))
}

fn head_properties(wire: &[u8], limits: &HeadLimits) -> Result<String, String> {
    let full = parse_head(wire, limits);
    match &full {
        Ok(Some((head, used))) => {
            let used = *used;
            if used == 0 || used > wire.len() {
                return Err(format!("consumed: the head used {used} of {} bytes", wire.len()));
            }
            if parse_head(&wire[..used], limits) != full {
                return Err("boundary: the head alone parses differently from the head followed by more bytes".to_owned());
            }
            for k in probes(used) {
                let prefix = parse_head(&wire[..k], limits);
                if prefix != Ok(None) {
                    return Err(format!("incremental: {k} of the {used} head bytes gave {prefix:?}"));
                }
            }
            accepted(head)?;
            let method = if ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].contains(&head.method.as_str()) {
                head.method.as_str()
            } else {
                "extension"
            };
            Ok(format!(
                "accepted {method} {:?} {} keep-alive {} continue {}",
                head.version,
                framing_name(head.framing),
                head.keep_alive,
                head.expect_continue
            ))
        }
        Ok(None) => {
            for k in probes(wire.len()) {
                if let Err(e) = parse_head(&wire[..k], limits) {
                    return Err(format!("monotonic: {k} bytes are refused ({e:?}) but all {} are only incomplete", wire.len()));
                }
            }
            Ok("incomplete".to_owned())
        }
        Err(e) => Ok(format!("refused {}", refusal(e))),
    }
}

fn refusal(e: &HeadError) -> String {
    format!("{} {e:?}", e.status())
}

fn framing_name(framing: Framing) -> &'static str {
    match framing {
        Framing::None => "none",
        Framing::Length(_) => "length",
        Framing::Chunked => "chunked",
    }
}

/// A few prefix lengths below `n`, the same for the same `n`: the start, the middle, near the end.
fn probes(n: usize) -> Vec<usize> {
    let mut out: Vec<usize> =
        [0, 1, n / 3, n / 2, (2 * n) / 3, n.saturating_sub(2), n.saturating_sub(1)].into_iter().filter(|&k| k < n).collect();
    out.sort_unstable();
    out.dedup();
    out
}

fn accepted(head: &Head) -> Result<(), String> {
    let target = head.target.as_bytes();
    if target.first() != Some(&b'/') || !target.iter().all(|&b| (0x21..=0x7e).contains(&b) && b != b'#') {
        return Err(format!("accepted: the target {:?} is not origin-form", head.target));
    }
    for (name, value) in head.headers.iter() {
        if name.is_empty() || !name.bytes().all(is_tchar) {
            return Err(format!("accepted: the header name {name:?} is not a token"));
        }
        if value.bytes().any(|b| b != b'\t' && !(0x20..=0x7e).contains(&b)) {
            return Err(format!("accepted: the value of {name} holds a control or non-ASCII byte"));
        }
        if value.starts_with([' ', '\t']) || value.ends_with([' ', '\t']) {
            return Err(format!("accepted: the value of {name} keeps surrounding white space"));
        }
    }
    let te = head.headers.count("transfer-encoding");
    let lengths: Vec<&str> = head.headers.get_all("content-length").collect();
    if te > 0 && !lengths.is_empty() {
        return Err("accepted: Transfer-Encoding and Content-Length together (request smuggling)".to_owned());
    }
    match head.framing {
        Framing::Chunked if te == 0 => return Err("accepted: chunked framing without Transfer-Encoding".to_owned()),
        Framing::Length(n) => {
            if lengths.is_empty() || lengths.iter().any(|v| v.split(',').any(|part| part.trim().parse::<u64>() != Ok(n))) {
                return Err(format!("accepted: a length of {n} that the Content-Length fields do not all say"));
            }
        }
        Framing::None if te > 0 || lengths.iter().any(|v| v.trim() != "0") => {
            return Err("accepted: no body although the fields announce one".to_owned());
        }
        _ => {}
    }
    if head.version == pso_http::head::Version::Http11 && head.headers.count("host") != 1 {
        return Err("accepted: an HTTP/1.1 head without exactly one Host".to_owned());
    }
    Ok(())
}

/// The chunked decoder, fed the whole input at once and in pieces (byte by byte, 7 bytes at a time, two halves). Property `pieces`:
/// the decoded data, the bytes used, completion and the kind of refusal never depend on how the bytes arrived. Property `limit`: no
/// more than the limit is ever decoded.
///
/// # Errors
/// The property that was broken.
pub fn chunked(data: &[u8]) -> Result<String, String> {
    // the limit alternates with the input's length, so both a roomy and a tiny limit are reached
    let max_body: u64 = if data.len().is_multiple_of(2) { 1 << 20 } else { 16 };
    let whole = decode(data, max_body, data.len().max(1));
    for piece in [1, 7, data.len().div_ceil(2).max(1)] {
        let pieces = decode(data, max_body, piece);
        let same = match (&whole.error, &pieces.error) {
            (Some(a), Some(b)) => std::mem::discriminant(a) == std::mem::discriminant(b),
            (None, None) => whole.used == pieces.used && whole.out == pieces.out && whole.done == pieces.done,
            _ => false,
        };
        if !same {
            return Err(format!("pieces: whole input {} / pieces of {piece} bytes {}", whole.describe(), pieces.describe()));
        }
    }
    if u64::try_from(whole.out.len()).unwrap_or(u64::MAX) > max_body {
        return Err(format!("limit: {} bytes decoded with a limit of {max_body}", whole.out.len()));
    }
    Ok(match whole.error {
        Some(BodyError::Malformed(why)) => format!("malformed {why}"),
        Some(BodyError::TooLarge) => "too large".to_owned(),
        None if whole.done => format!("done, {} bytes left", data.len() - whole.used.min(data.len())),
        None => "incomplete".to_owned(),
    })
}

struct Decoded {
    used: usize,
    out: Vec<u8>,
    done: bool,
    error: Option<BodyError>,
}

impl Decoded {
    fn describe(&self) -> String {
        format!("(used {}, {} bytes out, done {}, error {:?})", self.used, self.out.len(), self.done, self.error)
    }
}

fn decode(wire: &[u8], max_body: u64, piece: usize) -> Decoded {
    let mut decoder = ChunkedDecoder::new(max_body);
    let mut result = Decoded { used: 0, out: Vec::new(), done: false, error: None };
    for chunk in wire.chunks(piece) {
        match decoder.feed(chunk, &mut result.out) {
            Ok(n) => result.used += n,
            Err(e) => {
                result.error = Some(e);
                return result;
            }
        }
        if decoder.is_done() {
            break;
        }
    }
    result.done = decoder.is_done();
    result
}

/// The tokens the head parser and the decoder give a meaning to.
pub const DICTIONARY: &[&[u8]] = &[
    b"GET ",
    b"POST ",
    b" HTTP/1.1\r\n",
    b" HTTP/1.0\r\n",
    b"HTTP/2.0",
    b"Host: a\r\n",
    b"Host: a:8080\r\n",
    b"Content-Length: 0\r\n",
    b"Content-Length: 5\r\n",
    b"Content-Length: 5, 5\r\n",
    b"Content-Length: +5\r\n",
    b"Transfer-Encoding: chunked\r\n",
    b"Transfer-Encoding: gzip, chunked\r\n",
    b"Transfer-Encoding: chunked, identity\r\n",
    b"transfer-encoding",
    b"content-length",
    b"Connection: close\r\n",
    b"Connection: keep-alive\r\n",
    b"Expect: 100-continue\r\n",
    b"\r\n\r\n",
    b" \r\n",
    b"\t",
    b":",
    b"/",
    b"?",
    b"#",
    b"0\r\n\r\n",
    b"5\r\nhello\r\n",
    b";ext=1",
    b"Trailer: x\r\n",
];

/// Valid requests, and the smuggling corpus of `pso-http/tests/parser.rs`.
pub fn head_seeds() -> Vec<Vec<u8>> {
    [
        "GET / HTTP/1.1\r\nHost: a\r\n\r\n",
        "GET /products?page=2 HTTP/1.1\r\nHost: shop.example:8443\r\nAccept: */*\r\n\r\n",
        "POST /products HTTP/1.1\r\nHost: a\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
        "POST /p HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n",
        "GET / HTTP/1.0\r\n\r\n",
        "\r\nGET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\nExpect: 100-continue\r\n\r\n",
        "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n",
        "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n",
        "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked, identity\r\n\r\n",
        "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding : chunked\r\n\r\n",
        "POST / HTTP/1.1\r\nHost: a\r\n Transfer-Encoding: chunked\r\n\r\n",
        "GET / HTTP/1.1\nHost: a\n\n",
        "GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n",
        "GET http://a/ HTTP/1.1\r\nHost: a\r\n\r\n",
        "GET / HTTP/1.1\r\nHost: a\r\nX: a\rb\r\n\r\n",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}

/// Valid and hostile chunked bodies.
pub fn chunked_seeds() -> Vec<Vec<u8>> {
    [
        &b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nTrailer: x\r\n\r\nNEXT"[..],
        b"0\r\n\r\n",
        b"10\r\n0123456789abcdef\r\n0\r\n\r\n",
        b"g\r\nx\r\n0\r\n\r\n",
        b"5\r\nhelloX\r\n0\r\n\r\n",
        b"5\nhello\r\n0\r\n\r\n",
        b" 5\r\nhello\r\n0\r\n\r\n",
        b"ffffffffffffffffff\r\n",
        b"5;e\x01=1\r\nhello\r\n0\r\n\r\n",
    ]
    .iter()
    .map(|s| s.to_vec())
    .collect()
}
