//! The protocol messages over bytes: what the client writes, and how it reads well-formed, partial and hostile server messages.
#![allow(clippy::unwrap_used, clippy::panic)]

use pso_data::wire::{self, Auth, Backend, MAX_MESSAGE, read_message};

fn msg(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    out.extend_from_slice(&i32::try_from(body.len() + 4).unwrap().to_be_bytes());
    out.extend_from_slice(body);
    out
}

#[test]
fn writes_the_startup_and_the_extended_query() {
    let mut out = Vec::new();
    wire::startup(&mut out, &[("user", "app"), ("database", "orders")]).unwrap();
    assert_eq!(&out[..8], &[0, 0, 0, 34, 0, 3, 0, 0]);
    assert_eq!(&out[8..], b"user\0app\0database\0orders\0\0");
    assert_eq!(wire::ssl_request(), [0, 0, 0, 8, 4, 210, 22, 47]);

    let mut out = Vec::new();
    wire::extended_query(&mut out, "SELECT $1, $2", &[(25, Some("a'; DROP TABLE x;--".to_owned())), (20, None)]).unwrap();
    let tags: Vec<u8> = {
        let mut tags = Vec::new();
        let mut at = 0;
        while at < out.len() {
            tags.push(out[at]);
            at += 1 + usize::try_from(i32::from_be_bytes([out[at + 1], out[at + 2], out[at + 3], out[at + 4]])).unwrap();
        }
        tags
    };
    assert_eq!(tags, b"PBDES", "Parse, Bind, Describe, Execute, Sync");
    let text = String::from_utf8_lossy(&out);
    assert!(text.contains("SELECT $1, $2\0"), "the SQL text never contains the values");
    assert!(out.windows(4).any(|w| w == (-1i32).to_be_bytes()), "NULL is length -1");
}

#[test]
fn refuses_nul_in_sql_and_values() {
    let mut out = Vec::new();
    assert!(wire::extended_query(&mut out, "SELECT 1\0; DROP", &[]).is_err());
    assert!(wire::extended_query(&mut out, "SELECT $1", &[(25, Some("a\0b".to_owned()))]).is_err());
    assert!(wire::simple_query(&mut out, "SELECT\0").is_err());
    assert!(wire::startup(&mut out, &[("user", "a\0b")]).is_err());
}

#[test]
fn reads_server_messages_and_waits_for_partial_ones() {
    let mut sasl = 10i32.to_be_bytes().to_vec();
    sasl.extend_from_slice(b"SCRAM-SHA-256-PLUS\0SCRAM-SHA-256\0\0");
    let bytes = msg(b'R', &sasl);
    for cut in 0..bytes.len() {
        assert_eq!(read_message(&bytes[..cut]).unwrap(), None, "a message cut at {cut} waits for more");
    }
    let (message, used) = read_message(&bytes).unwrap().unwrap();
    assert_eq!(used, bytes.len());
    assert_eq!(message, Backend::Authentication(Auth::Sasl(vec!["SCRAM-SHA-256-PLUS".to_owned(), "SCRAM-SHA-256".to_owned()])));

    let mut row = 2u16.to_be_bytes().to_vec();
    row.extend_from_slice(&3i32.to_be_bytes());
    row.extend_from_slice(b"abc");
    row.extend_from_slice(&(-1i32).to_be_bytes());
    assert_eq!(read_message(&msg(b'D', &row)).unwrap().unwrap().0, Backend::DataRow(vec![Some("abc".to_owned()), None]));

    let error = b"SERROR\0VERROR\0C23505\0Mduplicate key value\0Dthe secret value\0nuk_products_sku\0\0";
    match read_message(&msg(b'E', error)).unwrap().unwrap().0 {
        Backend::Error(e) => {
            assert_eq!((e.severity.as_str(), e.code.as_str()), ("ERROR", "23505"));
            assert_eq!(e.constraint.as_deref(), Some("uk_products_sku"));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn refuses_hostile_server_messages() {
    let cases: [(&str, Vec<u8>); 7] = [
        ("a length below 4", vec![b'Z', 0, 0, 0, 3]),
        ("a negative length", vec![b'Z', 0xff, 0xff, 0xff, 0xff]),
        ("a length beyond the limit", [vec![b'D'], i32::try_from(MAX_MESSAGE + 5).unwrap().to_be_bytes().to_vec()].concat()),
        ("a value longer than its message", msg(b'D', &[0, 1, 0, 0, 0, 9, b'a'])),
        ("a string without its end", msg(b'C', b"INSERT 0 1")),
        ("bytes after the content", msg(b'Z', b"II")),
        ("an unknown message type", msg(b'?', b"")),
    ];
    for (name, bytes) in cases {
        assert!(read_message(&bytes).is_err(), "{name}");
    }
    assert!(read_message(&msg(b'G', &[0, 0, 0])).unwrap_err().0.contains("COPY"));
    let value_not_utf8 = msg(b'D', &[0, 1, 0, 0, 0, 1, 0xff]);
    assert!(read_message(&value_not_utf8).is_err());
}
