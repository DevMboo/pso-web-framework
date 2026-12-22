//! What PSO's service client reads from another service: the response head and body (`pso_client::wire`).
//!
//! The first byte chooses how: bit 0 a `HEAD` request (no body whatever the head says), bit 1 a body limit of 4 KiB instead of 64
//! bytes. The rest is what the server sent.

use pso_client::wire::{Head, ResponseParser, WireError};

/// The outcome of reading an answer: the head, the body and whether the connection may carry another request.
type Read = Result<(Head, Vec<u8>, bool), WireError>;

/// One input. Properties:
///
/// - `split`: the answer read whole, byte by byte, and in two pieces at several points, is the same (or refused in each case);
/// - `bounded`: an accepted body fits in the limit, and an answer to `HEAD` (or a `204` or `304`) has none;
/// - `accepted`: an accepted head is final (`200` to `599`), its names are lower-case tokens and its values have no control bytes;
/// - `reuse`: a connection is reusable only after a complete, delimited HTTP/1.1 answer without `Connection: close`.
///
/// # Errors
/// The property that was broken.
pub fn http_response(data: &[u8]) -> Result<String, String> {
    let Some((&selector, wire)) = data.split_first() else { return Ok("empty".to_owned()) };
    let head_request = selector & 1 == 1;
    let max_body = if selector & 2 == 2 { 4096 } else { 64 };
    let whole = read(&[wire], head_request, max_body);
    let bytes: Vec<&[u8]> = wire.chunks(1).collect();
    if read(&bytes, head_request, max_body) != whole {
        return Err(format!("split: read byte by byte, the answer differs from {whole:?}"));
    }
    for k in [1, wire.len() / 3, wire.len() / 2, wire.len().saturating_sub(1)] {
        if k > 0 && k < wire.len() && read(&[&wire[..k], &wire[k..]], head_request, max_body) != whole {
            return Err(format!("split: read in two pieces at {k}, the answer differs from {whole:?}"));
        }
    }
    let Ok((head, body, reusable)) = &whole else { return Ok(format!("refused {whole:?}")) };
    if body.len() > max_body || ((head_request || head.status == 204 || head.status == 304) && !body.is_empty()) {
        return Err(format!("bounded: a body of {} bytes (limit {max_body}, HEAD {head_request}, status {})", body.len(), head.status));
    }
    if !(200..=599).contains(&head.status) {
        return Err(format!("accepted: the final status is {}", head.status));
    }
    for (name, value) in &head.headers {
        let token =
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$%&'*+-.^_`|~".contains(&b));
        if !token || value.chars().any(|c| (c.is_control() && c != '\t') || c == '\u{7f}') {
            return Err(format!("accepted: the field {name:?}: {value:?}"));
        }
    }
    let closes = head.headers.iter().any(|(n, v)| n == "connection" && v.split(',').any(|t| t.trim().eq_ignore_ascii_case("close")));
    if *reusable && (!head.http11 || closes) {
        return Err("reuse: a connection that HTTP/1.0 or `Connection: close` ends is kept".to_owned());
    }
    Ok(format!("{} {} bytes{}", head.status, body.len(), if *reusable { " reusable" } else { "" }))
}

/// The answer fed in `pieces`, then the end of the connection when it is not complete.
fn read(pieces: &[&[u8]], head_request: bool, max_body: usize) -> Read {
    let mut parser = ResponseParser::new(head_request, max_body);
    for piece in pieces {
        parser.feed(piece)?; // after a complete answer, bytes are kept as stray bytes, which forbid reuse
    }
    if !parser.is_done() {
        parser.finish()?;
    }
    let reusable = parser.reusable();
    let (head, body) = parser.into_parts().ok_or(WireError::Malformed("no answer after the end"))?;
    Ok((head, body, reusable))
}

/// Words of HTTP responses, for the mutations.
pub const DICTIONARY: &[&[u8]] = &[
    b"HTTP/1.1 ",
    b"HTTP/1.0 ",
    b"200 OK",
    b"100 Continue",
    b"101 Switching Protocols",
    b"204 No Content",
    b"304 Not Modified",
    b"\r\n",
    b"\r\n\r\n",
    b"Content-Length: ",
    b"Transfer-Encoding: chunked",
    b"Connection: close",
    b"Connection: keep-alive",
    b"0\r\n\r\n",
    b";ext=1",
    b"Trailer: x\r\n",
];

/// Answers of each framing.
pub fn seeds() -> Vec<Vec<u8>> {
    [
        &b"\x02HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"[..],
        b"\x02HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\nx-t: 1\r\n\r\n",
        b"\x00HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 1\r\n\r\nx",
        b"\x02HTTP/1.0 200 OK\r\n\r\nuntil the end",
        b"\x03HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n",
        b"\x00HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n",
        b"\x00HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\nHTTP/1.1 200 OK\r\n",
    ]
    .iter()
    .map(|s| s.to_vec())
    .collect()
}
