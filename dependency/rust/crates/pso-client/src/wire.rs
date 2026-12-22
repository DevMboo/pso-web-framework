//! HTTP/1.1 on the calling side, without I/O: the request written, and the response read as its bytes arrive ([`ResponseParser`]), so
//! the same code runs over a connection and under the fuzzer.
//!
//! The response is read strictly: a status line `HTTP/1.1` or `HTTP/1.0`, header fields without folding or control characters, at most
//! [`MAX_HEAD_BYTES`] and [`MAX_HEADERS`]. Its length is `Content-Length` (every value identical), the `chunked` coding alone, or the
//! end of the connection; `Transfer-Encoding` with `Content-Length`, another coding, or conflicting lengths are refused (the classic
//! request smuggling ambiguities). Interim `1xx` answers are skipped; `101` is refused. A connection is used again only after an
//! HTTP/1.1 answer that was complete, delimited, not followed by stray bytes and not closing.

use pso_http::body::{BodyError, ChunkedDecoder};

/// The largest response head read.
pub const MAX_HEAD_BYTES: usize = 16 * 1024;
/// The most header fields in a response.
pub const MAX_HEADERS: usize = 100;
const MAX_INTERIM: u8 = 5;

/// Why a response cannot be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireError {
    /// It does not follow HTTP/1.1.
    Malformed(&'static str),
    /// Its body is larger than the limit.
    TooLarge,
}

/// The status line and header fields of a response.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Head {
    /// The status code.
    pub status: u16,
    /// Whether the server spoke HTTP/1.1 (`false`: HTTP/1.0).
    pub http11: bool,
    /// The header fields, names in lower case, in order.
    pub headers: Vec<(String, String)>,
}

impl Head {
    /// The first value of a header (`name` in lower case).
    pub fn get(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.headers.iter().filter(move |(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    /// Whether `Connection` lists `close`.
    fn closes(&self) -> bool {
        self.all("connection").flat_map(|v| v.split(',')).any(|t| t.trim().eq_ignore_ascii_case("close"))
    }
}

/// How the body of a response is delimited.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    /// No body (`HEAD`, `204`, `304`, or a length of 0).
    Empty,
    /// `Content-Length` bytes.
    Length(usize),
    /// The chunked coding.
    Chunked,
    /// Until the server closes the connection.
    UntilClose,
}

fn is_token(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Reads a head: its lines, each ending with CRLF, the blank line excluded.
///
/// # Errors
/// [`WireError::Malformed`] saying what is wrong.
pub fn parse_head(text: &[u8]) -> Result<Head, WireError> {
    let malformed = WireError::Malformed;
    let mut pieces: Vec<&[u8]> = text.split(|b| *b == b'\n').collect();
    if pieces.pop().is_none_or(|after_last| !after_last.is_empty()) {
        return Err(malformed("a line does not end with CRLF"));
    }
    let mut lines = pieces.into_iter().map(|line| line.strip_suffix(b"\r").ok_or(malformed("a line does not end with CRLF")));
    let status_line = lines.next().ok_or(malformed("no status line"))??;
    let (http11, rest) = if let Some(rest) = status_line.strip_prefix(b"HTTP/1.1 ") {
        (true, rest)
    } else if let Some(rest) = status_line.strip_prefix(b"HTTP/1.0 ") {
        (false, rest)
    } else {
        return Err(malformed("not an HTTP/1.1 or HTTP/1.0 status line"));
    };
    let (code, reason) = rest.split_at_checked(3).ok_or(malformed("no status code"))?;
    if !code.iter().all(u8::is_ascii_digit) || !(reason.is_empty() || reason[0] == b' ') {
        return Err(malformed("the status code is not three digits"));
    }
    if reason.iter().any(|b| (*b < 0x20 && *b != b'\t') || *b == 0x7f) {
        return Err(malformed("the reason phrase holds a control character"));
    }
    let status = code.iter().fold(0u16, |n, d| n * 10 + u16::from(d - b'0'));
    if !(100..=599).contains(&status) {
        return Err(malformed("the status code is out of range"));
    }
    let mut headers = Vec::new();
    for line in lines {
        let line = line?;
        if line.is_empty() {
            return Err(malformed("an empty line inside the head"));
        }
        if headers.len() == MAX_HEADERS {
            return Err(malformed("too many header fields"));
        }
        if line[0] == b' ' || line[0] == b'\t' {
            return Err(malformed("a folded header field (obsolete line folding)"));
        }
        let colon = line.iter().position(|b| *b == b':').ok_or(malformed("a header field without a colon"))?;
        let name = std::str::from_utf8(&line[..colon]).ok().filter(|n| is_token(n)).ok_or(malformed("an invalid header name"))?;
        let value = line[colon + 1..].trim_ascii();
        if value.iter().any(|b| (*b < 0x20 && *b != b'\t') || *b == 0x7f) {
            return Err(malformed("a header value holds a control character"));
        }
        // obs-text bytes are kept as text; one that decodes to a C1 control character (U+0080 to U+009F, CSI among them) is refused
        let value = String::from_utf8_lossy(value).into_owned();
        if value.chars().any(|c| c.is_control() && c != '\t') {
            return Err(malformed("a header value holds a control character"));
        }
        headers.push((name.to_ascii_lowercase(), value));
    }
    Ok(Head { status, http11, headers })
}

/// How the body of `head` is delimited; `head_request` is a `HEAD` request (no body whatever the fields say).
///
/// # Errors
/// [`WireError::Malformed`] for an ambiguous or unsupported framing, [`WireError::TooLarge`] for a length beyond `max_body`.
pub fn framing(head: &Head, head_request: bool, max_body: usize) -> Result<Framing, WireError> {
    if head_request || head.status == 204 || head.status == 304 {
        return Ok(Framing::Empty);
    }
    let codings: Vec<String> = head.all("transfer-encoding").flat_map(|v| v.split(',')).map(|t| t.trim().to_ascii_lowercase()).collect();
    let lengths: Vec<&str> = head.all("content-length").flat_map(|v| v.split(',')).map(str::trim).collect();
    if !codings.is_empty() {
        if !lengths.is_empty() {
            return Err(WireError::Malformed("both Transfer-Encoding and Content-Length"));
        }
        if !head.http11 || codings != ["chunked"] {
            return Err(WireError::Malformed("a transfer coding other than chunked"));
        }
        return Ok(Framing::Chunked);
    }
    let Some(first) = lengths.first() else { return Ok(Framing::UntilClose) };
    if lengths.iter().any(|l| l != first) || first.is_empty() || first.len() > 15 || !first.bytes().all(|b| b.is_ascii_digit()) {
        return Err(WireError::Malformed("an invalid or conflicting Content-Length"));
    }
    let length = first.parse::<u64>().map_err(|_| WireError::Malformed("an invalid Content-Length"))?;
    match usize::try_from(length) {
        Ok(0) => Ok(Framing::Empty),
        Ok(n) if n <= max_body => Ok(Framing::Length(n)),
        _ => Err(WireError::TooLarge),
    }
}

#[derive(Debug)]
enum State {
    Head,
    Body(Framing),
    Done,
}

/// A response read as its bytes arrive.
#[derive(Debug)]
pub struct ResponseParser {
    head_request: bool,
    max_body: usize,
    state: State,
    buffer: Vec<u8>,
    interim: u8,
    head: Option<Head>,
    framing: Option<Framing>,
    body: Vec<u8>,
    chunked: Option<ChunkedDecoder>,
    stray: bool,
}

impl ResponseParser {
    /// A parser for the answer to a request (`head_request`: a `HEAD` request), refusing bodies over `max_body` bytes.
    pub fn new(head_request: bool, max_body: usize) -> ResponseParser {
        ResponseParser {
            head_request,
            max_body,
            state: State::Head,
            buffer: Vec::new(),
            interim: 0,
            head: None,
            framing: None,
            body: Vec::new(),
            chunked: None,
            stray: false,
        }
    }

    /// Reads more bytes.
    ///
    /// # Errors
    /// A [`WireError`]; the parser is then of no further use.
    pub fn feed(&mut self, input: &[u8]) -> Result<(), WireError> {
        let mut input = input;
        let mut leftover;
        loop {
            match self.state {
                State::Head => {
                    self.buffer.extend_from_slice(input);
                    let Some(end) = self.buffer.windows(4).position(|w| w == b"\r\n\r\n") else {
                        if self.buffer.len() > MAX_HEAD_BYTES {
                            return Err(WireError::Malformed("the response head is too large"));
                        }
                        return Ok(());
                    };
                    if end + 4 > MAX_HEAD_BYTES {
                        return Err(WireError::Malformed("the response head is too large"));
                    }
                    let head = parse_head(&self.buffer[..end + 2])?;
                    leftover = self.buffer.split_off(end + 4);
                    self.buffer.clear();
                    if head.status < 200 {
                        if head.status == 101 || self.interim == MAX_INTERIM {
                            return Err(WireError::Malformed("an unexpected interim answer"));
                        }
                        self.interim += 1;
                        input = &[];
                        self.buffer = leftover;
                        continue;
                    }
                    let framing = framing(&head, self.head_request, self.max_body);
                    self.head = Some(head); // kept on an error too: a body too large still has a status
                    let framing = framing?;
                    self.framing = Some(framing);
                    if framing == Framing::Chunked {
                        self.chunked = Some(ChunkedDecoder::new(self.max_body as u64));
                    }
                    self.state = if framing == Framing::Empty { State::Done } else { State::Body(framing) };
                    input = &leftover;
                }
                State::Body(framing) => {
                    self.body_bytes(framing, input)?;
                    return Ok(());
                }
                State::Done => {
                    self.stray |= !input.is_empty();
                    return Ok(());
                }
            }
        }
    }

    fn body_bytes(&mut self, framing: Framing, input: &[u8]) -> Result<(), WireError> {
        match framing {
            Framing::Length(n) => {
                let take = (n - self.body.len()).min(input.len());
                self.body.extend_from_slice(&input[..take]);
                self.stray |= take < input.len();
                if self.body.len() == n {
                    self.state = State::Done;
                }
            }
            Framing::Chunked => {
                let decoder = self.chunked.as_mut().ok_or(WireError::Malformed("no chunked decoder"))?;
                let used = decoder.feed(input, &mut self.body).map_err(|e| match e {
                    BodyError::TooLarge => WireError::TooLarge,
                    BodyError::Malformed(why) => WireError::Malformed(why),
                })?;
                if decoder.is_done() {
                    self.stray |= used < input.len();
                    self.state = State::Done;
                }
            }
            Framing::UntilClose => {
                self.body.extend_from_slice(input);
                if self.body.len() > self.max_body {
                    return Err(WireError::TooLarge);
                }
            }
            Framing::Empty => self.state = State::Done,
        }
        Ok(())
    }

    /// The connection ended: a body delimited by the end is complete; anything else unfinished is an error.
    ///
    /// # Errors
    /// [`WireError::Malformed`] when the response was cut short.
    pub fn finish(&mut self) -> Result<(), WireError> {
        match self.state {
            State::Done => Ok(()),
            State::Body(Framing::UntilClose) => {
                self.state = State::Done;
                Ok(())
            }
            State::Head => Err(WireError::Malformed("the connection closed before an answer")),
            State::Body(_) => Err(WireError::Malformed("the response was cut short")),
        }
    }

    /// Whether the whole response has been read.
    pub fn is_done(&self) -> bool {
        matches!(self.state, State::Done)
    }

    /// The head, once read (the server answered).
    pub fn head(&self) -> Option<&Head> {
        self.head.as_ref()
    }

    /// Whether the connection may carry another request after this response.
    pub fn reusable(&self) -> bool {
        let delimited = self.framing.is_some_and(|f| f != Framing::UntilClose);
        self.is_done() && delimited && !self.stray && self.head.as_ref().is_some_and(|h| h.http11 && !h.closes())
    }

    /// The head and the body, once done.
    pub fn into_parts(self) -> Option<(Head, Vec<u8>)> {
        let ResponseParser { state, head, body, .. } = self;
        matches!(state, State::Done).then_some(())?;
        head.map(|h| (h, body))
    }
}

/// A request: `target` is the path and query, `host` the `Host` value; a body (or a method that carries one) gets its
/// `Content-Length`. `headers` were checked by the caller.
pub fn encode_request(method: &str, target: &str, host: &str, headers: &[(String, String)], body: Option<&[u8]>) -> Vec<u8> {
    let mut out = Vec::with_capacity(256 + body.map_or(0, <[u8]>::len));
    out.extend_from_slice(format!("{method} {target} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: pso-rust\r\n").as_bytes());
    for (name, value) in headers {
        out.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
    }
    let length = body.map(<[u8]>::len).or_else(|| matches!(method, "POST" | "PUT" | "PATCH").then_some(0));
    if let Some(n) = length {
        out.extend_from_slice(format!("Content-Length: {n}\r\n").as_bytes());
    }
    out.extend_from_slice(b"\r\n");
    if let Some(b) = body {
        out.extend_from_slice(b);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(bytes: &[u8], head_request: bool, max: usize) -> Result<(Head, Vec<u8>, bool), WireError> {
        let mut p = ResponseParser::new(head_request, max);
        p.feed(bytes)?;
        if !p.is_done() {
            p.finish()?;
        }
        let reusable = p.reusable();
        let (head, body) = p.into_parts().ok_or(WireError::Malformed("no answer"))?;
        Ok((head, body, reusable))
    }

    #[test]
    fn a_delimited_answer_is_read_and_the_connection_may_be_reused() {
        let (head, body, reusable) =
            read(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}", false, 64).unwrap();
        assert_eq!((head.status, head.get("content-type"), body.as_slice(), reusable), (200, Some("application/json"), &b"{}"[..], true));
    }

    #[test]
    fn a_body_may_arrive_one_byte_at_a_time() {
        let text = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n";
        let mut p = ResponseParser::new(false, 64);
        for b in text {
            p.feed(std::slice::from_ref(b)).unwrap();
        }
        assert!(p.is_done() && p.reusable());
        assert_eq!(p.into_parts().unwrap().1, b"abcde");
    }

    #[test]
    fn interim_answers_are_skipped_and_101_is_refused() {
        let (head, body, _) = read(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nContent-Length: 1\r\n\r\nx", false, 64).unwrap();
        assert_eq!((head.status, body.as_slice()), (201, &b"x"[..]));
        assert!(read(b"HTTP/1.1 101 Switching Protocols\r\n\r\n", false, 64).is_err());
    }

    #[test]
    fn an_answer_without_length_ends_with_the_connection_and_is_not_reused() {
        let (_, body, reusable) = read(b"HTTP/1.1 200 OK\r\n\r\nuntil close", false, 64).unwrap();
        assert_eq!((body.as_slice(), reusable), (&b"until close"[..], false));
        let (_, _, reusable) = read(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", false, 64).unwrap();
        assert!(!reusable);
        let (_, _, reusable) = read(b"HTTP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n", false, 64).unwrap();
        assert!(!reusable);
    }

    #[test]
    fn head_204_and_304_have_no_body() {
        let (_, body, reusable) = read(b"HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n", true, 64).unwrap();
        assert!(body.is_empty() && reusable);
        let (head, body, _) = read(b"HTTP/1.1 204 No Content\r\n\r\n", false, 64).unwrap();
        assert!(head.status == 204 && body.is_empty());
    }

    #[test]
    fn ambiguous_framing_is_refused() {
        for bad in [
            &b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n"[..],
            b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\n\r\n",
            b"HTTP/1.0 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n",
        ] {
            assert!(matches!(read(bad, false, 64), Err(WireError::Malformed(_))), "{}", String::from_utf8_lossy(bad));
        }
        let (_, body, _) = read(b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 1\r\n\r\nx", false, 64).unwrap();
        assert_eq!(body, b"x");
    }

    #[test]
    fn malformed_heads_are_refused() {
        for bad in [
            &b"HTTP/1.1 20 OK\r\n\r\n"[..],
            b"HTTP/2 200 OK\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nBad Name: x\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX: a\r\n folded\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX: a\x01b\r\n\r\n",
            b"HTTP/1.1 200 OK\r\nX: a\xc2\x9bb\r\n\r\n",
        ] {
            assert!(read(bad, false, 64).is_err(), "{}", String::from_utf8_lossy(bad));
        }
    }

    #[test]
    fn a_body_over_the_limit_is_too_large_and_a_cut_body_is_an_error() {
        assert_eq!(read(b"HTTP/1.1 200 OK\r\nContent-Length: 65\r\n\r\n", false, 64).unwrap_err(), WireError::TooLarge);
        assert_eq!(read(b"HTTP/1.1 200 OK\r\n\r\n", false, 0).map(|r| r.1.len()), Ok(0));
        assert!(read(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nab", false, 64).is_err());
        assert!(read(b"", false, 64).is_err());
    }

    #[test]
    fn bytes_after_a_delimited_answer_forbid_reuse() {
        let (_, _, reusable) = read(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\nHTTP/1.1 200 OK\r\n", false, 64).unwrap();
        assert!(!reusable);
    }

    #[test]
    fn requests_are_framed() {
        let text = encode_request("POST", "/a?b=1", "svc:80", &[("Accept".to_owned(), "application/json".to_owned())], None);
        assert_eq!(
            String::from_utf8(text).unwrap(),
            "POST /a?b=1 HTTP/1.1\r\nHost: svc:80\r\nUser-Agent: pso-rust\r\nAccept: application/json\r\nContent-Length: 0\r\n\r\n"
        );
        let text = encode_request("GET", "/", "svc:80", &[], None);
        assert!(!String::from_utf8(text).unwrap().contains("Content-Length"));
    }
}
