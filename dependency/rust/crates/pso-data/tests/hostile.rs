//! The client against fake servers that misbehave: no real PostgreSQL needed.
#![allow(clippy::unwrap_used, clippy::panic)]

use pso_core::config::{DatabaseSettings, Secret, SslMode};
use pso_data::{ConnectOptions, Connection, DataError};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

fn msg(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    out.extend_from_slice(&i32::try_from(body.len() + 4).unwrap().to_be_bytes());
    out.extend_from_slice(body);
    out
}

fn auth(code: i32, extra: &[u8]) -> Vec<u8> {
    msg(b'R', &[&code.to_be_bytes()[..], extra].concat())
}

/// A server that answers the TLS request with `tls_answer` (when asked) and then sends `script` after the startup message.
async fn fake(tls_answer: &'static [u8], script: Vec<Vec<u8>>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let Ok((mut tcp, _)) = listener.accept().await else { return };
        let mut head = [0u8; 8];
        if tcp.read_exact(&mut head).await.is_err() {
            return;
        }
        if head[4..] == [4, 210, 22, 47] {
            let _ = tcp.write_all(tls_answer).await;
            if tls_answer != b"N" {
                let mut rest = [0u8; 512];
                let _ = tcp.read(&mut rest).await;
                return;
            }
            let _ = tcp.read_exact(&mut head).await;
        }
        let len = usize::try_from(i32::from_be_bytes([head[0], head[1], head[2], head[3]])).unwrap();
        let mut startup = vec![0u8; len - 8];
        let _ = tcp.read_exact(&mut startup).await;
        for step in script {
            let _ = tcp.write_all(&step).await;
            let mut answer = [0u8; 1024];
            let _ = tokio::time::timeout(std::time::Duration::from_millis(300), tcp.read(&mut answer)).await;
        }
    });
    port
}

fn options(port: u16, ssl_mode: SslMode) -> ConnectOptions {
    let settings = DatabaseSettings {
        host: "127.0.0.1".to_owned(),
        port,
        name: "app".to_owned(),
        user: "app".to_owned(),
        password: Secret::new("secret"),
        ssl_mode,
        pool_size: 1,
    };
    ConnectOptions::with_root_cert(&settings, "test", None).unwrap()
}

async fn outcome(port: u16, mode: SslMode) -> DataError {
    Connection::connect(&options(port, mode)).await.err().unwrap()
}

#[tokio::test]
async fn refuses_clear_text_and_md5_passwords() {
    let port = fake(b"N", vec![auth(3, b"")]).await;
    assert!(matches!(outcome(port, SslMode::Disable).await, DataError::Auth(m) if m.contains("SCRAM-SHA-256")));
    let port = fake(b"N", vec![auth(5, b"salt")]).await;
    assert!(matches!(outcome(port, SslMode::Disable).await, DataError::Auth(_)));
}

#[tokio::test]
async fn refuses_a_server_that_skips_its_scram_proof() {
    let sasl = auth(10, b"SCRAM-SHA-256\0\0");
    let port = fake(b"N", vec![sasl, auth(0, b"")]).await;
    assert!(matches!(outcome(port, SslMode::Disable).await, DataError::Auth(m) if m.contains("skipped")));
}

#[tokio::test]
async fn refuses_a_server_without_scram() {
    let port = fake(b"N", vec![auth(10, b"SCRAM-SHA-1\0\0")]).await;
    assert!(matches!(outcome(port, SslMode::Disable).await, DataError::Auth(_)));
}

#[tokio::test]
async fn refuses_a_forged_scram_challenge() {
    let sasl = auth(10, b"SCRAM-SHA-256\0\0");
    let challenge = auth(11, b"r=not-our-nonce,s=c2FsdA==,i=4096");
    let port = fake(b"N", vec![sasl, challenge]).await;
    assert!(matches!(outcome(port, SslMode::Disable).await, DataError::Auth(m) if m.contains("nonce")));
}

#[tokio::test]
async fn never_reads_clear_bytes_into_the_tls_session() {
    // "S" followed by bytes a man in the middle injected in clear: they must break the handshake, not become protocol messages
    let injected: &'static [u8] = b"SZ\0\0\0\x05I";
    let port = fake(injected, Vec::new()).await;
    assert!(matches!(outcome(port, SslMode::Require).await, DataError::Tls(_)));
}

#[tokio::test]
async fn tls_modes_handle_a_server_without_tls() {
    let port = fake(b"N", vec![auth(0, b""), msg(b'Z', b"I")]).await;
    let connection = Connection::connect(&options(port, SslMode::Prefer)).await.unwrap();
    assert!(!connection.is_encrypted(), "prefer falls back to clear text");
    let port = fake(b"N", Vec::new()).await;
    assert!(matches!(outcome(port, SslMode::Require).await, DataError::Tls(m) if m.contains("does not offer TLS")));
    let port = fake(b"X", Vec::new()).await;
    assert!(matches!(outcome(port, SslMode::Require).await, DataError::Protocol(_)));
}

#[tokio::test]
async fn an_unreachable_server_is_unavailable() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let error = outcome(port, SslMode::Disable).await;
    assert!(matches!(error, DataError::Unavailable(_)));
    assert_eq!(error.to_problem().status(), 503);
}
