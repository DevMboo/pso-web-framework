//! The request parser: valid heads, and a corpus of the ambiguous or hostile heads behind request smuggling, each refused with its status.
#![allow(clippy::unwrap_used, clippy::panic)]

use pso_http::body::{BodyError, ChunkedDecoder};
use pso_http::head::{Framing, HeadError, HeadLimits, Method, Version, parse_head};

fn parse(text: &str) -> Result<Option<(pso_http::head::Head, usize)>, HeadError> {
    parse_head(text.as_bytes(), &HeadLimits::default())
}

fn status(text: &str) -> u16 {
    match parse(text) {
        Err(error) => error.status(),
        Ok(Some(_)) => 200,
        Ok(None) => 0,
    }
}

#[test]
fn reads_a_valid_head() {
    let (head, used) =
        parse("POST /api/items?x=1 HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nX-A: 1\r\nx-a: 2\r\n\r\nhello").unwrap().unwrap();
    assert_eq!(head.method, Method::Post);
    assert_eq!(head.target, "/api/items?x=1");
    assert_eq!(head.version, Version::Http11);
    assert_eq!(head.framing, Framing::Length(5));
    assert!(head.keep_alive);
    assert_eq!(head.headers.get_all("x-a").collect::<Vec<_>>(), ["1", "2"]);
    assert_eq!(used, "POST /api/items?x=1 HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nX-A: 1\r\nx-a: 2\r\n\r\n".len());
}

#[test]
fn waits_for_the_end_of_the_head() {
    assert!(parse("GET / HTTP/1.1\r\nHost: a\r\n").unwrap().is_none());
    assert!(parse("").unwrap().is_none());
}

#[test]
fn knows_the_connection_rules() {
    let (head, _) = parse("GET / HTTP/1.0\r\n\r\n").unwrap().unwrap();
    assert!(!head.keep_alive, "HTTP/1.0 closes unless asked");
    let (head, _) = parse("GET / HTTP/1.0\r\nConnection: keep-alive\r\n\r\n").unwrap().unwrap();
    assert!(head.keep_alive);
    let (head, _) = parse("GET / HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n").unwrap().unwrap();
    assert!(!head.keep_alive);
    let (head, _) = parse("POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nExpect: 100-continue\r\n\r\n").unwrap().unwrap();
    assert_eq!(head.framing, Framing::Chunked);
    assert!(head.expect_continue);
}

#[test]
fn refuses_the_smuggling_corpus() {
    let cases: [(&str, &str, u16); 22] = [
        (
            "Content-Length and Transfer-Encoding",
            "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n",
            400,
        ),
        ("two different Content-Length", "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nContent-Length: 5\r\n\r\n", 400),
        ("two equal Content-Length", "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4\r\nContent-Length: 4\r\n\r\n", 400),
        ("a list in Content-Length", "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 4, 4\r\n\r\n", 400),
        ("a signed Content-Length", "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: +4\r\n\r\n", 400),
        ("a huge Content-Length", "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 99999999999999999999999\r\n\r\n", 400),
        ("an obfuscated Transfer-Encoding", "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: xchunked\r\n\r\n", 501),
        ("chunked twice", "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked, chunked\r\n\r\n", 501),
        ("gzip before chunked", "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: gzip, chunked\r\n\r\n", 501),
        ("Transfer-Encoding in HTTP/1.0", "POST / HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n", 400),
        ("a space before the colon", "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding : chunked\r\n\r\n", 400),
        ("a folded line", "GET / HTTP/1.1\r\nHost: a\r\nX-A: 1\r\n 2\r\n\r\n", 400),
        ("a bare LF", "GET / HTTP/1.1\nHost: a\n\n", 400),
        ("a bare CR", "GET / HTTP/1.1\r\nHost: a\rX: 1\r\n\r\n", 400),
        ("a control character in a value", "GET / HTTP/1.1\r\nHost: a\r\nX-A: 1\x002\r\n\r\n", 400),
        ("a name that is not a token", "GET / HTTP/1.1\r\nHost: a\r\nX(A): 1\r\n\r\n", 400),
        ("no Host in HTTP/1.1", "GET / HTTP/1.1\r\n\r\n", 400),
        ("two Host fields", "GET / HTTP/1.1\r\nHost: a\r\nHost: b\r\n\r\n", 400),
        ("an absolute target", "GET http://evil/ HTTP/1.1\r\nHost: a\r\n\r\n", 400),
        ("an unknown version", "GET / HTTP/2.0\r\nHost: a\r\n\r\n", 505),
        ("an unknown expectation", "GET / HTTP/1.1\r\nHost: a\r\nExpect: 200-ok\r\n\r\n", 417),
        ("a request line with extra spaces", "GET  / HTTP/1.1\r\nHost: a\r\n\r\n", 400),
    ];
    for (name, text, expected) in cases {
        assert_eq!(status(text), expected, "{name}");
    }
}

#[test]
fn enforces_the_size_limits() {
    let long_target = format!("GET /{} HTTP/1.1\r\nHost: a\r\n\r\n", "a".repeat(9 * 1024));
    assert_eq!(status(&long_target), 414);
    let many = "X-A: 1\r\n".repeat(101);
    assert_eq!(status(&format!("GET / HTTP/1.1\r\nHost: a\r\n{many}\r\n")), 431);
    let big = format!("GET / HTTP/1.1\r\nHost: a\r\nX-A: {}\r\n", "a".repeat(17 * 1024));
    assert_eq!(status(&big), 431, "an unfinished head beyond the limit is refused without waiting for its end");
}

#[test]
fn decodes_chunked_bodies_in_pieces() {
    let wire = b"5;ext=1\r\nhello\r\n6\r\n world\r\n0\r\nTrailer: x\r\n\r\nNEXT";
    for split in 1..wire.len() {
        let mut decoder = ChunkedDecoder::new(1024);
        let mut out = Vec::new();
        let mut buf = wire[..split].to_vec();
        let used = decoder.feed(&buf, &mut out).unwrap();
        buf.drain(..used);
        buf.extend_from_slice(&wire[split..]);
        let used = decoder.feed(&buf, &mut out).unwrap();
        assert!(decoder.is_done(), "split at {split}");
        assert_eq!(out, b"hello world");
        assert_eq!(&buf[used..], b"NEXT", "the bytes after the body stay for the next request");
    }
}

#[test]
fn refuses_hostile_chunked_bodies() {
    let cases: [(&[u8], &str); 6] = [
        (b"g\r\nx\r\n0\r\n\r\n", "a size that is not hexadecimal"),
        (b"5\r\nhelloX\r\n0\r\n\r\n", "data longer than the size"),
        (b"5\nhello\r\n0\r\n\r\n", "a bare LF after the size"),
        (b" 5\r\nhello\r\n0\r\n\r\n", "a space before the size"),
        (b"ffffffffffffffffff\r\n", "a size that overflows"),
        (b"5;e\x01=1\r\nhello\r\n0\r\n\r\n", "a control character in an extension"),
    ];
    for (wire, name) in cases {
        let mut out = Vec::new();
        let result = ChunkedDecoder::new(1024).feed(wire, &mut out);
        assert!(matches!(result, Err(BodyError::Malformed(_))), "{name}: {result:?}");
    }
    let mut out = Vec::new();
    assert_eq!(ChunkedDecoder::new(4).feed(b"5\r\nhello\r\n0\r\n\r\n", &mut out), Err(BodyError::TooLarge));
}
