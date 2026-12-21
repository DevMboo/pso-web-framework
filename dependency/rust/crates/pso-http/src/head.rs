//! The request head parser: request line and header fields, from bytes, without I/O.
//!
//! It accepts the HTTP/1.1 grammar strictly and refuses every construct that lets two parsers disagree about where a request ends (the
//! basis of request smuggling): `Content-Length` together with `Transfer-Encoding`, two `Content-Length` fields, a transfer coding other
//! than `chunked`, a bare LF as line end, a header folded onto the next line (obs-fold), white space before the colon, a missing or
//! repeated `Host`. Sizes are limited before anything is buffered beyond them.

use crate::headers::{Headers, is_tchar, is_token};

/// Limits on the request head.
#[derive(Clone, Copy, Debug)]
pub struct HeadLimits {
    /// The whole head: request line and header fields.
    pub max_head_bytes: usize,
    /// The number of header fields.
    pub max_headers: usize,
    /// The request target (path and query).
    pub max_target_bytes: usize,
}

impl Default for HeadLimits {
    fn default() -> HeadLimits {
        HeadLimits { max_head_bytes: 16 * 1024, max_headers: 100, max_target_bytes: 8 * 1024 }
    }
}

/// The request method.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Method {
    /// GET
    Get,
    /// HEAD
    Head,
    /// POST
    Post,
    /// PUT
    Put,
    /// PATCH
    Patch,
    /// DELETE
    Delete,
    /// OPTIONS
    Options,
    /// Any other method token; no route serves it.
    Other(String),
}

impl Method {
    /// The method of a token (methods are case-sensitive: `get` is not `GET`).
    pub fn from_token(token: &str) -> Method {
        match token {
            "GET" => Method::Get,
            "HEAD" => Method::Head,
            "POST" => Method::Post,
            "PUT" => Method::Put,
            "PATCH" => Method::Patch,
            "DELETE" => Method::Delete,
            "OPTIONS" => Method::Options,
            other => Method::Other(other.to_owned()),
        }
    }

    /// The token.
    pub fn as_str(&self) -> &str {
        match self {
            Method::Get => "GET",
            Method::Head => "HEAD",
            Method::Post => "POST",
            Method::Put => "PUT",
            Method::Patch => "PATCH",
            Method::Delete => "DELETE",
            Method::Options => "OPTIONS",
            Method::Other(token) => token,
        }
    }
}

/// The protocol version.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Version {
    /// HTTP/1.0
    Http10,
    /// HTTP/1.1
    Http11,
}

/// How the request body is delimited.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    /// No body.
    None,
    /// Exactly this many bytes.
    Length(u64),
    /// The chunked transfer coding.
    Chunked,
}

/// A parsed request head.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Head {
    /// The method.
    pub method: Method,
    /// The request target as sent: an origin-form path with an optional query (`/products?page=2`).
    pub target: String,
    /// The protocol version.
    pub version: Version,
    /// The header fields.
    pub headers: Headers,
    /// How the body is delimited.
    pub framing: Framing,
    /// Whether the connection may serve another request after this one.
    pub keep_alive: bool,
    /// Whether the client waits for `100 Continue` before it sends the body.
    pub expect_continue: bool,
}

/// Why a head is refused; each maps to the status the server answers with.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HeadError {
    /// 400: the head does not follow the grammar, or its framing is ambiguous. The text says what, for the log.
    Malformed(&'static str),
    /// 414: the request target is longer than the limit.
    TargetTooLong,
    /// 431: the head, or the number of fields, is beyond the limit.
    HeadersTooLarge,
    /// 501: a transfer coding other than `chunked`.
    UnsupportedTransferCoding,
    /// 505: a protocol version other than HTTP/1.0 and HTTP/1.1.
    UnsupportedVersion,
    /// 417: an `Expect` other than `100-continue`.
    ExpectationFailed,
}

impl HeadError {
    /// The HTTP status of the answer.
    pub fn status(self) -> u16 {
        match self {
            HeadError::Malformed(_) => 400,
            HeadError::TargetTooLong => 414,
            HeadError::HeadersTooLarge => 431,
            HeadError::UnsupportedTransferCoding => 501,
            HeadError::UnsupportedVersion => 505,
            HeadError::ExpectationFailed => 417,
        }
    }
}

/// Parses the head at the start of `buf`. `Ok(None)` means more bytes are needed; `Ok(Some((head, n)))` means the head used `n` bytes
/// (leading empty lines included) and the body, if any, starts at `buf[n..]`.
///
/// # Errors
/// A [`HeadError`] when the head is refused; the connection is then answered and closed.
pub fn parse_head(buf: &[u8], limits: &HeadLimits) -> Result<Option<(Head, usize)>, HeadError> {
    // a few empty lines before the request line are tolerated (RFC 9112 2.2): clients send a stray CRLF after a body
    let mut start = 0;
    while buf[start..].starts_with(b"\r\n") && start < 8 {
        start += 2;
    }
    let window = &buf[start..buf.len().min(start + limits.max_head_bytes)];
    // every line ends with CRLF: a bare LF or a bare CR is where parsers disagree, so it is refused as soon as it is seen
    for (i, &b) in window.iter().enumerate() {
        if b == b'\n' && (i == 0 || window[i - 1] != b'\r') {
            return Err(HeadError::Malformed("a line ends with a bare LF"));
        }
        if b == b'\r' && window.get(i + 1).is_some_and(|&next| next != b'\n') {
            return Err(HeadError::Malformed("a bare CR"));
        }
    }
    let Some(end) = find(window, b"\r\n\r\n") else {
        if buf.len() - start > limits.max_head_bytes {
            // say which limit: the request line alone, or the fields
            let line_end = window.iter().position(|&b| b == b'\r').unwrap_or(window.len());
            return Err(if line_end >= limits.max_target_bytes { HeadError::TargetTooLong } else { HeadError::HeadersTooLarge });
        }
        return Ok(None);
    };
    let text = &window[..end];
    let mut lines = text.split(|&b| b == b'\n').map(|l| l.strip_suffix(b"\r").unwrap_or(l));
    let request_line = lines.next().unwrap_or_default();
    let (method, target, version) = request_line_parts(request_line, limits)?;
    let mut headers = Headers::new();
    for line in lines {
        if headers.len() >= limits.max_headers {
            return Err(HeadError::HeadersTooLarge);
        }
        let (name, value) = field(line)?;
        headers.append(name, value);
    }
    let head = semantics(method, target, version, headers)?;
    Ok(Some((head, start + end + 4)))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn request_line_parts(line: &[u8], limits: &HeadLimits) -> Result<(Method, String, Version), HeadError> {
    let mut parts = line.split(|&b| b == b' ');
    let (Some(method), Some(target), Some(version), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return Err(HeadError::Malformed("the request line is not METHOD SP target SP version"));
    };
    let method = std::str::from_utf8(method).ok().filter(|m| is_token(m)).ok_or(HeadError::Malformed("the method is not a token"))?;
    if target.len() > limits.max_target_bytes {
        return Err(HeadError::TargetTooLong);
    }
    if target.first() != Some(&b'/') || !target.iter().all(|&b| (0x21..=0x7e).contains(&b) && b != b'#') {
        return Err(HeadError::Malformed("the request target is not an origin-form path"));
    }
    let version = match version {
        b"HTTP/1.1" => Version::Http11,
        b"HTTP/1.0" => Version::Http10,
        v if v.len() == 8 && v.starts_with(b"HTTP/") && v[5].is_ascii_digit() && v[6] == b'.' && v[7].is_ascii_digit() => {
            return Err(HeadError::UnsupportedVersion);
        }
        _ => return Err(HeadError::Malformed("the protocol version is not HTTP/x.y")),
    };
    // the target holds only visible ASCII (checked above), so it is valid UTF-8
    let target = String::from_utf8(target.to_vec()).map_err(|_| HeadError::Malformed("the request target is not ASCII"))?;
    Ok((Method::from_token(method), target, version))
}

fn field(line: &[u8]) -> Result<(&str, String), HeadError> {
    if line.first().is_some_and(|&b| b == b' ' || b == b'\t') {
        return Err(HeadError::Malformed("a header field is folded onto the next line (obs-fold)"));
    }
    let colon = line.iter().position(|&b| b == b':').ok_or(HeadError::Malformed("a header line has no colon"))?;
    let name = &line[..colon];
    if name.is_empty() || !name.iter().all(|&b| is_tchar(b)) {
        return Err(HeadError::Malformed("a header name is not a token (white space before the colon?)"));
    }
    let value = trim_ows(&line[colon + 1..]);
    if !value.iter().all(|&b| b == b'\t' || (0x20..=0x7e).contains(&b)) {
        return Err(HeadError::Malformed("a header value holds a control or non-ASCII byte"));
    }
    // both parts are ASCII (checked above)
    let name = std::str::from_utf8(name).map_err(|_| HeadError::Malformed("a header name is not ASCII"))?;
    let value = String::from_utf8(value.to_vec()).map_err(|_| HeadError::Malformed("a header value is not ASCII"))?;
    Ok((name, value))
}

fn trim_ows(mut v: &[u8]) -> &[u8] {
    while let [b' ' | b'\t', rest @ ..] = v {
        v = rest;
    }
    while let [rest @ .., b' ' | b'\t'] = v {
        v = rest;
    }
    v
}

fn semantics(method: Method, target: String, version: Version, headers: Headers) -> Result<Head, HeadError> {
    let hosts: Vec<&str> = headers.get_all("host").collect();
    match (version, hosts.as_slice()) {
        (_, [_, _, ..]) => return Err(HeadError::Malformed("more than one Host field")),
        (Version::Http11, []) => return Err(HeadError::Malformed("HTTP/1.1 requires a Host field")),
        (_, [host]) if !valid_host(host) => return Err(HeadError::Malformed("the Host field is not host[:port]")),
        _ => {}
    }
    let lengths: Vec<&str> = headers.get_all("content-length").collect();
    let codings: Vec<&str> = headers.get_all("transfer-encoding").collect();
    let framing = match (lengths.as_slice(), codings.is_empty()) {
        ([_, _, ..], _) => return Err(HeadError::Malformed("more than one Content-Length field")),
        ([_], false) => return Err(HeadError::Malformed("both Content-Length and Transfer-Encoding")),
        ([length], true) => Framing::Length(content_length(length)?),
        ([], false) => {
            if version == Version::Http10 {
                return Err(HeadError::Malformed("Transfer-Encoding in an HTTP/1.0 request"));
            }
            let list: Vec<&str> = codings.iter().flat_map(|v| v.split(',')).map(str::trim).collect();
            if list.len() != 1 || !list[0].eq_ignore_ascii_case("chunked") {
                return Err(HeadError::UnsupportedTransferCoding);
            }
            Framing::Chunked
        }
        ([], true) => Framing::None,
    };
    let keep_alive = match version {
        Version::Http11 => !headers.has_token("connection", "close"),
        Version::Http10 => headers.has_token("connection", "keep-alive") && !headers.has_token("connection", "close"),
    };
    let expect_continue = match headers.get("expect") {
        None => false,
        Some(v) if v.eq_ignore_ascii_case("100-continue") && headers.count("expect") == 1 => true,
        Some(_) => return Err(HeadError::ExpectationFailed),
    };
    Ok(Head { method, target, version, headers, framing, keep_alive, expect_continue })
}

fn content_length(value: &str) -> Result<u64, HeadError> {
    if value.is_empty() || value.len() > 19 || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Err(HeadError::Malformed("Content-Length is not a number"));
    }
    value.parse().map_err(|_| HeadError::Malformed("Content-Length is not a number"))
}

fn valid_host(host: &str) -> bool {
    !host.is_empty() && host.len() <= 255 && host.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_:[]".contains(&b))
}
