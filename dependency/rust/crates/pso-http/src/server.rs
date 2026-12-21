//! The connection loop: reads heads and bodies with time limits, answers through the [`App`] pipeline, keeps connections alive when that
//! is safe, and shuts down gracefully (no new connections, new requests answered `503`, requests in flight finished within a deadline).
//!
//! A connection is closed after the response whenever the request body was not read to its end (a request refused before its body), so
//! leftover bytes can never be taken for the next request.

use std::future::Future;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use pso_core::config::LogLevel;
use pso_core::problem::CONTENT_TYPE;
use pso_core::time::Timestamp;
use pso_json::{Map, Value};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinSet;
use tokio_rustls::TlsAcceptor;

use crate::access::BoxFuture;
use crate::app::{App, BodySource, SECURITY_HEADERS, new_correlation_id};
use crate::body::{BodyError, ChunkedDecoder};
use crate::head::{Framing, Head, HeadError, HeadLimits, Method, parse_head};
use crate::response::{Response, reason};

/// Time limits and capacities of the server.
#[derive(Clone, Copy, Debug)]
pub struct ServerOptions {
    /// Limits on the request head.
    pub head_limits: HeadLimits,
    /// The longest a client may take to send a head once it started (slow clients cannot hold a connection).
    pub header_timeout: Duration,
    /// The longest a client may take to send a body.
    pub body_timeout: Duration,
    /// How long an idle keep-alive connection waits for the next request.
    pub keep_alive_timeout: Duration,
    /// The most connections served at once; more wait in the listen queue.
    pub max_connections: usize,
    /// How long requests in flight may take to finish after shutdown starts.
    pub shutdown_grace: Duration,
}

impl Default for ServerOptions {
    fn default() -> ServerOptions {
        ServerOptions {
            head_limits: HeadLimits::default(),
            header_timeout: Duration::from_secs(10),
            body_timeout: Duration::from_secs(30),
            keep_alive_timeout: Duration::from_secs(75),
            max_connections: 1024,
            shutdown_grace: Duration::from_secs(30),
        }
    }
}

/// Serves `app` on `listener` until `shutdown` completes, then drains.
///
/// # Errors
/// An I/O error of the listener.
pub async fn serve<S: Send + Sync + 'static>(
    app: Arc<App<S>>,
    listener: TcpListener,
    tls: Option<TlsAcceptor>,
    options: ServerOptions,
    shutdown: impl Future<Output = ()> + Send,
) -> io::Result<()> {
    let (stop_tx, stop_rx) = watch::channel(false);
    let permits = Arc::new(Semaphore::new(options.max_connections.max(1)));
    let mut tasks = JoinSet::new();
    tokio::pin!(shutdown);
    loop {
        let permit = tokio::select! {
            () = &mut shutdown => break,
            permit = Arc::clone(&permits).acquire_owned() => permit.map_err(io::Error::other)?,
        };
        let (stream, remote) = tokio::select! {
            () = &mut shutdown => break,
            accepted = listener.accept() => match accepted {
                Ok(pair) => pair,
                Err(e) => {
                    app.logger().warn("pso.http", "accept failed", &[("error", Value::from(e.kind().to_string()))]);
                    continue;
                }
            },
        };
        let _ = stream.set_nodelay(true);
        let (app, tls, stop) = (Arc::clone(&app), tls.clone(), stop_rx.clone());
        tasks.spawn(async move {
            let _permit = permit;
            match tls {
                None => connection(app, stream, remote, options, stop).await,
                Some(acceptor) => {
                    // a failed handshake is the client's problem (wrong certificate, plain HTTP on the TLS port): nothing to answer
                    if let Ok(Ok(stream)) = tokio::time::timeout(options.header_timeout, acceptor.accept(stream)).await {
                        connection(app, stream, remote, options, stop).await;
                    }
                }
            }
        });
        while tasks.try_join_next().is_some() {}
    }
    app.drain();
    let _ = stop_tx.send(true);
    let finished = tokio::time::timeout(options.shutdown_grace, async { while tasks.join_next().await.is_some() {} }).await;
    if finished.is_err() {
        app.logger().warn("pso.http", "requests still running at the end of the shutdown grace period were stopped", &[]);
        tasks.abort_all();
    }
    Ok(())
}

async fn connection<S, IO>(app: Arc<App<S>>, mut io: IO, remote: SocketAddr, options: ServerOptions, mut stop: watch::Receiver<bool>)
where
    S: Send + Sync + 'static,
    IO: AsyncRead + AsyncWrite + Unpin + Send,
{
    let mut buf: Vec<u8> = Vec::with_capacity(8 * 1024);
    let mut first = true;
    loop {
        let head = match read_head(&mut io, &mut buf, &options, first, &mut stop).await {
            HeadRead::Head(head) => head,
            HeadRead::Closed => return,
            HeadRead::Refused(error) => {
                let response = refusal(&error, &app.settings().correlation_header);
                let _ = write_response(&mut io, &response, false, true).await;
                let _ = io.shutdown().await;
                return;
            }
        };
        first = false;
        let mut source = ConnectionBody {
            io: &mut io,
            buf: &mut buf,
            framing: head.framing,
            expect_continue: head.expect_continue,
            timeout: options.body_timeout,
            consumed: head.framing == Framing::None,
        };
        let response = app.respond(&head, remote, &mut source).await;
        let consumed = source.consumed;
        let close = !head.keep_alive || !consumed || app.is_draining() || response.headers().has_token("connection", "close");
        let head_only = head.method == Method::Head;
        if write_response(&mut io, &response, head_only, close).await.is_err() || close {
            let _ = io.shutdown().await;
            return;
        }
    }
}

enum HeadRead {
    Head(Head),
    Closed,
    Refused(HeadError),
}

async fn read_head<IO: AsyncRead + Unpin>(
    io: &mut IO,
    buf: &mut Vec<u8>,
    options: &ServerOptions,
    first: bool,
    stop: &mut watch::Receiver<bool>,
) -> HeadRead {
    let mut deadline = tokio::time::Instant::now() + if first { options.header_timeout } else { options.keep_alive_timeout };
    let mut chunk = vec![0u8; 8 * 1024];
    loop {
        match parse_head(buf, &options.head_limits) {
            Ok(Some((head, used))) => {
                buf.drain(..used);
                return HeadRead::Head(head);
            }
            Err(error) => return HeadRead::Refused(error),
            Ok(None) => {}
        }
        if buf.is_empty() && *stop.borrow() {
            return HeadRead::Closed; // draining: an idle connection is closed instead of waiting for a request
        }
        let read = tokio::select! {
            read = tokio::time::timeout_at(deadline, io.read(&mut chunk)) => read,
            _ = stop.changed(), if buf.is_empty() => return HeadRead::Closed,
        };
        match read {
            Ok(Ok(0) | Err(_)) | Err(_) => return HeadRead::Closed,
            Ok(Ok(n)) => {
                if buf.is_empty() {
                    // the request started: from here the client has the header time limit
                    deadline = tokio::time::Instant::now() + options.header_timeout;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
        }
    }
}

struct ConnectionBody<'a, IO> {
    io: &'a mut IO,
    buf: &'a mut Vec<u8>,
    framing: Framing,
    expect_continue: bool,
    timeout: Duration,
    consumed: bool,
}

impl<IO: AsyncRead + AsyncWrite + Unpin + Send> BodySource for ConnectionBody<'_, IO> {
    fn read(&mut self, limit: u64) -> BoxFuture<'_, Result<Vec<u8>, BodyError>> {
        Box::pin(async move {
            if self.framing == Framing::None {
                self.consumed = true;
                return Ok(Vec::new());
            }
            if let Framing::Length(n) = self.framing
                && n > limit
            {
                return Err(BodyError::TooLarge);
            }
            if self.expect_continue {
                // the access decision is taken: now the client may send the body
                self.io.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await.map_err(|_| BodyError::Malformed("the connection failed"))?;
                self.expect_continue = false;
            }
            let deadline = tokio::time::Instant::now() + self.timeout;
            let mut chunk = vec![0u8; 16 * 1024];
            let body = match self.framing {
                Framing::Length(n) => {
                    let n = usize::try_from(n).map_err(|_| BodyError::TooLarge)?;
                    while self.buf.len() < n {
                        let read = fill(self.io, &mut chunk, deadline).await?;
                        self.buf.extend_from_slice(&chunk[..read]);
                    }
                    self.buf.drain(..n).collect()
                }
                Framing::Chunked => {
                    let mut decoder = ChunkedDecoder::new(limit);
                    let mut out = Vec::new();
                    loop {
                        let used = decoder.feed(self.buf, &mut out)?;
                        self.buf.drain(..used);
                        if decoder.is_done() {
                            break out;
                        }
                        let read = fill(self.io, &mut chunk, deadline).await?;
                        self.buf.extend_from_slice(&chunk[..read]);
                    }
                }
                Framing::None => Vec::new(),
            };
            self.consumed = true;
            Ok(body)
        })
    }
}

async fn fill<IO: AsyncRead + Unpin>(io: &mut IO, chunk: &mut [u8], deadline: tokio::time::Instant) -> Result<usize, BodyError> {
    match tokio::time::timeout_at(deadline, io.read(chunk)).await {
        Ok(Ok(0)) => Err(BodyError::Malformed("the client closed the connection before the end of the body")),
        Ok(Ok(n)) => Ok(n),
        Ok(Err(_)) => Err(BodyError::Malformed("the connection failed")),
        Err(_) => Err(BodyError::Malformed("the body did not arrive in time")),
    }
}

/// The answer to a head that is refused: the catalog problem of the status when there is one, the PSO status form otherwise.
fn refusal(error: &HeadError, correlation_header: &str) -> Response {
    let status = error.status();
    let correlation_id = new_correlation_id();
    let body = match status {
        400 => pso_core::Problem::bad_request().body(&correlation_id, None),
        431 => pso_core::Problem::named("header_fields_too_large").body(&correlation_id, None),
        _ => {
            let mut m = Map::new();
            m.insert("type", Value::String(format!("urn:pso:problem:http-{status}")));
            m.insert("title", Value::String(format!("HTTP {status}")));
            m.insert("status", Value::from(i64::from(status)));
            m.insert("detail", Value::from(reason(status)));
            m.insert("code", Value::String(format!("PSO_HTTP_ERROR_{status}")));
            m.insert("correlationId", Value::String(correlation_id.clone()));
            m.insert("error", Value::String(format!("http_{status}")));
            Value::Object(m)
        }
    };
    let mut response = Response::bytes(status, CONTENT_TYPE, body.to_json_string().into_bytes());
    response.headers.set(correlation_header, correlation_id.as_str());
    for (name, value) in SECURITY_HEADERS {
        response.headers.set(name, value);
    }
    response
}

async fn write_response<IO: AsyncWrite + Unpin>(io: &mut IO, response: &Response, head_only: bool, close: bool) -> io::Result<()> {
    let mut out = format!("HTTP/1.1 {} {}\r\n", response.status, reason(response.status)).into_bytes();
    let mut header = |name: &str, value: &str| {
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(b": ");
        out.extend_from_slice(value.as_bytes());
        out.extend_from_slice(b"\r\n");
    };
    header("date", &http_date(Timestamp::now()));
    for (name, value) in response.headers.iter() {
        // the framing is the server's: a handler cannot set it, and values never carry a line break
        if matches!(name, "content-length" | "transfer-encoding" | "connection" | "date") || value.contains(['\r', '\n']) {
            continue;
        }
        header(name, value);
    }
    if response.status != 204 && response.status != 304 {
        header("content-length", &response.body.len().to_string());
    }
    if close {
        header("connection", "close");
    }
    out.extend_from_slice(b"\r\n");
    if !head_only && response.status != 204 && response.status != 304 {
        out.extend_from_slice(&response.body);
    }
    io.write_all(&out).await?;
    io.flush().await
}

/// The IMF-fixdate of the `Date` header (`Mon, 21 Dec 2026 09:15:00 GMT`).
pub fn http_date(t: Timestamp) -> String {
    const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let iso = t.to_string(); // YYYY-MM-DDTHH:MM:SS.mmmZ
    let day_index = usize::try_from(t.unix_seconds().div_euclid(86_400).rem_euclid(7)).unwrap_or(0);
    let month = iso[5..7].parse::<usize>().unwrap_or(1).clamp(1, 12);
    format!("{}, {} {} {} {} GMT", DAYS[day_index], &iso[8..10], MONTHS[month - 1], &iso[0..4], &iso[11..19])
}

/// Binds the configured address, builds TLS from `PSO_TLS_*`, serves until Ctrl+C or SIGTERM, then drains.
///
/// # Errors
/// A message when the address cannot be bound or the TLS files cannot be used.
pub async fn run<S: Send + Sync + 'static>(app: App<S>, options: ServerOptions) -> Result<(), String> {
    let settings = app.settings().clone();
    let tls = if settings.tls.enabled() { Some(crate::tls::acceptor(&settings.tls)?) } else { None };
    let address = format!("{}:{}", settings.host, settings.port);
    let listener = TcpListener::bind(&address).await.map_err(|e| format!("cannot listen on {address}: {e}"))?;
    let app = Arc::new(app);
    app.logger().log(
        LogLevel::Info,
        "pso.http",
        "service started",
        None,
        &[
            ("address", Value::String(address)),
            ("prefix", Value::from(if settings.prefix.is_empty() { "/" } else { settings.prefix.as_str() })),
            ("tls", Value::Bool(tls.is_some())),
        ],
    );
    serve(Arc::clone(&app), listener, tls, options, shutdown_signal()).await.map_err(|e| format!("the server failed: {e}"))?;
    app.logger().info("pso.http", "service stopped", &[]);
    Ok(())
}

/// Ctrl+C, or SIGTERM on Unix (what a container runtime and systemd send).
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(mut term) = signal(SignalKind::terminate()) else {
            let _ = tokio::signal::ctrl_c().await;
            return;
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
