//! The server over real sockets: keep-alive, pipelining, chunked bodies, `100-continue`, refusals that close the connection, time limits
//! and graceful shutdown.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_http::access::Access;
use pso_http::app::App;
use pso_http::server::{ServerOptions, serve};
use pso_http::{Request, Response, Router};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

struct Running {
    address: SocketAddr,
    stop: Option<oneshot::Sender<()>>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Running {
    async fn stop(mut self) {
        let _ = self.stop.take().unwrap().send(());
        tokio::time::timeout(Duration::from_secs(10), self.task).await.unwrap().unwrap().unwrap();
    }
}

async fn start(options: ServerOptions) -> Running {
    let env: BTreeMap<String, String> = [("PSO_SERVICE_NAME", "orders"), ("PSO_SERVICE_PREFIX", "/api"), ("PSO_HTTP_MAX_BODY_BYTES", "64")]
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    let settings = Arc::new(Settings::load(&env, Path::new("no-secrets-dir"), None).unwrap());
    let routes = Router::new()
        .get("/ping", Access::public(), |_: Arc<()>, _: Request| async { Ok(Response::ok(&pso_json::object! { "pong" => true })) })
        .post("/echo", Access::public(), |_: Arc<()>, r: Request| async move {
            Ok(Response::bytes(201, "application/octet-stream", r.body().to_vec()))
        })
        .post("/private", Access::authenticated(), |_: Arc<()>, _: Request| async { Ok(Response::no_content()) })
        .get("/slow", Access::public(), |_: Arc<()>, _: Request| async {
            tokio::time::sleep(Duration::from_millis(400)).await;
            Ok(Response::ok(&pso_json::object! { "done" => true }))
        });
    let logger = Arc::new(Logger::with_sink("orders", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())));
    let app = Arc::new(App::builder(Arc::new(()), settings).routes(routes).logger(logger).build().unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = oneshot::channel::<()>();
    let task = tokio::spawn(serve(app, listener, None, options, async move {
        let _ = rx.await;
    }));
    Running { address, stop: Some(tx), task }
}

/// One response read from the connection: status, lower-case head text, body.
async fn read_response(stream: &mut TcpStream, buf: &mut Vec<u8>, head_only: bool) -> Option<(u16, String, Vec<u8>)> {
    let mut chunk = [0u8; 4096];
    let end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        let n = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await.unwrap().unwrap();
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8(buf[..end].to_vec()).unwrap().to_ascii_lowercase();
    buf.drain(..end);
    let status: u16 = head[9..12].parse().unwrap();
    let length: usize = head.lines().find_map(|l| l.strip_prefix("content-length: ")).map_or(0, |v| v.trim().parse().unwrap());
    let length = if head_only { 0 } else { length };
    while buf.len() < length {
        let n = stream.read(&mut chunk).await.unwrap();
        assert!(n > 0, "the connection closed in the middle of a body");
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = buf.drain(..length).collect();
    Some((status, head, body))
}

async fn closed(stream: &mut TcpStream) -> bool {
    let mut byte = [0u8; 1];
    matches!(tokio::time::timeout(Duration::from_secs(5), stream.read(&mut byte)).await, Ok(Ok(0) | Err(_)))
}

const PING: &[u8] = b"GET /api/ping HTTP/1.1\r\nHost: t\r\n\r\n";

#[tokio::test]
async fn keeps_connections_alive_and_answers_pipelined_requests_in_order() {
    let server = start(ServerOptions::default()).await;
    let mut stream = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    stream.write_all(PING).await.unwrap();
    let (status, head, body) = read_response(&mut stream, &mut buf, false).await.unwrap();
    assert_eq!(status, 200);
    assert!(head.contains("\r\ndate: ") && head.contains(" gmt\r\n"), "{head}");
    assert!(!head.contains("connection: close"));
    assert_eq!(body, br#"{"pong":true}"#);
    let mut both = PING.to_vec();
    both.extend_from_slice(b"POST /api/echo HTTP/1.1\r\nHost: t\r\nContent-Length: 3\r\n\r\nabc");
    stream.write_all(&both).await.unwrap();
    assert_eq!(read_response(&mut stream, &mut buf, false).await.unwrap().0, 200);
    let (status, _, body) = read_response(&mut stream, &mut buf, false).await.unwrap();
    assert_eq!((status, body.as_slice()), (201, &b"abc"[..]));
    server.stop().await;
}

#[tokio::test]
async fn reads_chunked_bodies_and_answers_head_without_a_body() {
    let server = start(ServerOptions::default()).await;
    let mut stream = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    stream
        .write_all(b"POST /api/echo HTTP/1.1\r\nHost: t\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n")
        .await
        .unwrap();
    let (status, _, body) = read_response(&mut stream, &mut buf, false).await.unwrap();
    assert_eq!((status, body.as_slice()), (201, &b"abcde"[..]));
    stream.write_all(b"HEAD /api/ping HTTP/1.1\r\nHost: t\r\n\r\n").await.unwrap();
    let (status, head, _) = read_response(&mut stream, &mut buf, true).await.unwrap();
    assert_eq!(status, 200);
    assert!(head.contains("content-length: 13"), "{head}");
    stream.write_all(PING).await.unwrap();
    assert_eq!(read_response(&mut stream, &mut buf, false).await.unwrap().2, br#"{"pong":true}"#, "no body was sent for HEAD");
    server.stop().await;
}

#[tokio::test]
async fn sends_100_continue_only_after_access_is_granted() {
    let server = start(ServerOptions::default()).await;
    let mut stream = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    stream.write_all(b"POST /api/echo HTTP/1.1\r\nHost: t\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n").await.unwrap();
    assert_eq!(read_response(&mut stream, &mut buf, true).await.unwrap().0, 100);
    stream.write_all(b"ok").await.unwrap();
    assert_eq!(read_response(&mut stream, &mut buf, false).await.unwrap().2, b"ok");

    let mut refused = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    refused.write_all(b"POST /api/private HTTP/1.1\r\nHost: t\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\n").await.unwrap();
    let (status, head, _) = read_response(&mut refused, &mut buf, false).await.unwrap();
    assert_eq!(status, 401, "no 100 Continue for a request that is refused");
    assert!(head.contains("connection: close"), "the unread body must not be read as a request");
    assert!(closed(&mut refused).await);

    let mut large = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    large.write_all(b"POST /api/echo HTTP/1.1\r\nHost: t\r\nContent-Length: 1000\r\nExpect: 100-continue\r\n\r\n").await.unwrap();
    assert_eq!(read_response(&mut large, &mut buf, false).await.unwrap().0, 413);
    assert!(closed(&mut large).await);
    server.stop().await;
}

#[tokio::test]
async fn refuses_ambiguous_framing_and_closes_the_connection() {
    let server = start(ServerOptions::default()).await;
    let mut stream = TcpStream::connect(server.address).await.unwrap();
    let mut buf = Vec::new();
    let smuggle = b"POST /api/echo HTTP/1.1\r\nHost: t\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /api/ping HTTP/1.1\r\nHost: t\r\n\r\n";
    stream.write_all(smuggle).await.unwrap();
    let (status, head, body) = read_response(&mut stream, &mut buf, false).await.unwrap();
    assert_eq!(status, 400);
    assert!(head.contains("content-type: application/problem+json") && head.contains("x-correlation-id: "), "{head}");
    assert!(String::from_utf8(body).unwrap().contains("\"correlationId\""));
    assert!(closed(&mut stream).await, "the smuggled request is never answered");
    server.stop().await;
}

#[tokio::test]
async fn closes_connections_that_send_too_slowly() {
    let options = ServerOptions { header_timeout: Duration::from_millis(200), ..ServerOptions::default() };
    let server = start(options).await;
    let mut stream = TcpStream::connect(server.address).await.unwrap();
    stream.write_all(b"GET /api/ping HTTP/1.1\r\nHo").await.unwrap();
    let started = std::time::Instant::now();
    assert!(closed(&mut stream).await);
    assert!(started.elapsed() < Duration::from_secs(3));
    server.stop().await;
}

#[tokio::test]
async fn shuts_down_gracefully() {
    let server = start(ServerOptions::default()).await;
    let address = server.address;
    let mut slow = TcpStream::connect(address).await.unwrap();
    let mut idle = TcpStream::connect(address).await.unwrap();
    let mut buf = Vec::new();
    idle.write_all(PING).await.unwrap();
    assert_eq!(read_response(&mut idle, &mut buf, false).await.unwrap().0, 200);
    slow.write_all(b"GET /api/slow HTTP/1.1\r\nHost: t\r\n\r\n").await.unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    let stopping = tokio::spawn(server.stop());
    let mut buf = Vec::new();
    let (status, head, body) = read_response(&mut slow, &mut buf, false).await.unwrap();
    assert_eq!((status, body.as_slice()), (200, &br#"{"done":true}"#[..]), "the request in flight finishes");
    assert!(head.contains("connection: close"));
    assert!(closed(&mut idle).await, "an idle keep-alive connection is closed");
    stopping.await.unwrap();
    assert!(TcpStream::connect(address).await.is_err(), "no new connections after shutdown");
}
