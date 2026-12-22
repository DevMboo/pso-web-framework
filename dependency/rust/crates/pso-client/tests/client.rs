//! The service client against local servers: what a call sends, how answers and failures are classified, retries, the circuit
//! breaker, kept connections, TLS and mutual TLS, and service credentials.
#![allow(clippy::unwrap_used, clippy::panic, clippy::missing_panics_doc)]

use std::collections::BTreeMap;
use std::io::Write;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_client::{Caller, ServiceClient, UpstreamKind};
use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel, TlsSettings};
use pso_core::log::Logger;
use pso_core::trace::{AttributeValue, Queue, SpanKind, Tracer};
use pso_http::{Headers, Method, Request};
use pso_json::Value;
use pso_test_pki::Pki;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

/// What the server answers: the bytes, and whether it closes the connection afterwards.
type Reply = Arc<dyn Fn(&str) -> (Vec<u8>, bool) + Send + Sync>;

#[derive(Clone)]
struct Server {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<String>>>,
    connections: Arc<AtomicUsize>,
}

impl Server {
    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }

    fn port(&self) -> String {
        self.addr.port().to_string()
    }
}

fn answer(status: &str, extra: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}\r\n{body}", body.len()).into_bytes()
}

async fn serve(reply: Reply, tls: Option<TlsAcceptor>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = Server {
        addr: listener.local_addr().unwrap(),
        requests: Arc::new(Mutex::new(Vec::new())),
        connections: Arc::new(AtomicUsize::new(0)),
    };
    let s = server.clone();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else { return };
            s.connections.fetch_add(1, Ordering::SeqCst);
            let (reply, requests, tls) = (Arc::clone(&reply), Arc::clone(&s.requests), tls.clone());
            tokio::spawn(async move {
                match tls {
                    None => connection(tcp, reply, requests).await,
                    Some(acceptor) => {
                        if let Ok(stream) = acceptor.accept(tcp).await {
                            connection(stream, reply, requests).await;
                        }
                    }
                }
            });
        }
    });
    server
}

/// Reads requests (head and `Content-Length` body) and answers each with `reply`.
async fn connection<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, reply: Reply, requests: Arc<Mutex<Vec<String>>>) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let end = loop {
            if let Some(end) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break end + 4;
            }
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            }
        };
        let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
        let length = head
            .lines()
            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap()))
            .unwrap_or(0);
        while buffer.len() < end + length {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            }
        }
        let text = String::from_utf8_lossy(&buffer[..end + length]).into_owned();
        buffer.drain(..end + length);
        requests.lock().unwrap().push(text.clone());
        let (bytes, close) = reply(&text);
        if bytes.is_empty() {
            tokio::time::sleep(Duration::from_secs(30)).await; // never answers
            return;
        }
        if stream.write_all(&bytes).await.is_err() {
            return;
        }
        if close {
            let _ = stream.shutdown().await;
            return;
        }
    }
}

#[derive(Clone, Default)]
struct Sink(Arc<Mutex<Vec<u8>>>);

impl Write for Sink {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Sink {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

fn client(pairs: &[(&str, &str)]) -> (ServiceClient, Sink) {
    let mut env: BTreeMap<String, String> = pairs.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    env.insert("PSO_SERVICE_NAME".to_owned(), "orders".to_owned());
    let settings = Settings::load(&env, Path::new("does-not-exist"), None).unwrap();
    let sink = Sink::default();
    let logger = Arc::new(Logger::with_sink("orders", LogLevel::Debug, LogFormat::Json, Box::new(sink.clone())));
    (ServiceClient::new(&settings, logger).unwrap(), sink)
}

fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
    request.lines().find_map(|l| {
        let (n, v) = l.split_once(':')?;
        n.eq_ignore_ascii_case(name).then_some(v.trim())
    })
}

fn by_path(reply: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static) -> Reply {
    Arc::new(move |request: &str| {
        let path = request.split(' ').nth(1).unwrap_or_default().to_owned();
        (reply(&path), false)
    })
}

#[tokio::test]
async fn a_call_carries_the_callers_context_and_reuses_its_connection() {
    let server = serve(by_path(|_| answer("200 OK", "", r#"{"id":1,"name":"a b"}"#)), None).await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, _) =
        client(&[("PSO_UPSTREAM_INVENTORY", &addr), ("PSO_UPSTREAM_INVENTORY_TLS", "false"), ("PSO_UPSTREAM_INVENTORY_PREFIX", "/api")]);
    let spans = Arc::new(Queue::new(16));
    let client = client.with_tracer(Tracer::recording(Arc::clone(&spans)));
    let traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    let mut headers = Headers::new();
    headers.append("tracestate", "vendor=1");
    let req = Request::new(Method::Get, "/orders/1", headers, Vec::new()).with_trace("corr-1", traceparent);

    let product: Value = client.get("inventory", "/products/1").query("q", "a b&c").caller(&req).send().await.unwrap().json().unwrap();
    assert_eq!(product.get("name").and_then(Value::as_str), Some("a b"));
    let posted = client.post("inventory", "/products").json(&product).send().await.unwrap();
    assert_eq!(posted.status(), 200);

    let requests = server.requests();
    assert!(requests[0].starts_with("GET /api/products/1?q=a%20b%26c HTTP/1.1\r\n"), "{}", requests[0]);
    assert_eq!(header(&requests[0], "host"), Some(addr.as_str()));
    assert_eq!(header(&requests[0], "accept"), Some("application/json"));
    assert_eq!(header(&requests[0], "x-correlation-id"), Some("corr-1"));
    assert_eq!(header(&requests[0], "authorization"), None, "the caller's token is never sent unless passed");
    assert!(requests[1].ends_with(r#"{"id":1,"name":"a b"}"#));
    assert_eq!(header(&requests[1], "content-type"), Some("application/json"));
    assert_eq!(server.connections.load(Ordering::SeqCst), 1, "the second call reused the connection");

    // each call is a client span: the first a child of the request's span, the second (no caller) the root of a new trace
    let recorded = spans.drain(10);
    assert_eq!(recorded.len(), 2);
    let first = &recorded[0];
    assert_eq!(header(&requests[0], "traceparent"), Some(format!("00-{}-{}-01", first.trace_id, first.span_id).as_str()));
    assert_eq!(first.trace_id, "0af7651916cd43dd8448eb211c80319c");
    assert_eq!(first.parent_span_id.as_deref(), Some("b7ad6b7169203331"));
    assert_eq!(header(&requests[0], "tracestate"), None, "Request::new carries no tracestate of a server");
    assert_eq!((first.name.as_str(), first.kind, first.error), ("GET", SpanKind::Client, false));
    let attributes: Vec<(&str, &AttributeValue)> = first.attributes.iter().map(|(k, v)| (k.as_str(), v)).collect();
    assert_eq!(
        attributes,
        [
            ("http.request.method", &AttributeValue::from("GET")),
            ("server.address", &AttributeValue::from("inventory")),
            ("url.path", &AttributeValue::from("/products/1")),
            ("http.response.status_code", &AttributeValue::Int(200)),
        ]
    );
    let second = &recorded[1];
    assert_ne!(second.trace_id, first.trace_id);
    assert_eq!(second.parent_span_id, None);
    assert_eq!(header(&requests[1], "traceparent"), Some(format!("00-{}-{}-01", second.trace_id, second.span_id).as_str()));
}

#[tokio::test]
async fn a_failed_call_is_an_error_span_and_the_trace_headers_are_the_clients() {
    let server = serve(by_path(|_| answer("404 Not Found", "", "{}")), None).await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, _) = client(&[("PSO_UPSTREAM_INVENTORY", &addr), ("PSO_UPSTREAM_INVENTORY_TLS", "false")]);
    let spans = Arc::new(Queue::new(16));
    let client = client.with_tracer(Tracer::recording(Arc::clone(&spans)));
    let caller = Caller::traced("corr-1", "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01", Some("vendor=1"));
    let error = client.get("inventory", "/products/9").with(caller).send().await.unwrap_err();
    assert_eq!(error.kind, UpstreamKind::NotFound);
    let requests = server.requests();
    assert_eq!(header(&requests[0], "tracestate"), Some("vendor=1"));
    let span = &spans.drain(10)[0];
    assert!(span.error);
    assert!(span.attributes.contains(&("error.type".to_owned(), AttributeValue::from("upstream_not_found"))), "{:?}", span.attributes);
    assert!(span.attributes.contains(&("http.response.status_code".to_owned(), AttributeValue::Int(404))));

    let refused = client.get("inventory", "/x").header("traceparent", "00-1-2-01").send().await.unwrap_err();
    assert_eq!(refused.kind, UpstreamKind::Policy, "the trace headers are the client's own");
}

#[tokio::test]
async fn answers_of_400_or_more_are_errors_of_their_kind() {
    let server = serve(
        by_path(|path| match path {
            "/404" => answer("404 Not Found", "", "{}"),
            "/409" => answer("409 Conflict", "", "{}"),
            "/422" => answer("422 Unprocessable Content", "", "{}"),
            "/500" => answer("500 Internal Server Error", "", "{}"),
            "/302" => answer("302 Found", "Location: http://elsewhere/\r\n", ""),
            _ => answer("504 Gateway Timeout", "", "{}"),
        }),
        None,
    )
    .await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, _) =
        client(&[("PSO_UPSTREAM_SVC", &addr), ("PSO_UPSTREAM_SVC_TLS", "false"), ("PSO_UPSTREAM_SVC_RETRY_MAX_ATTEMPTS", "1")]);
    for (path, kind) in [
        ("/404", UpstreamKind::NotFound),
        ("/409", UpstreamKind::Conflict),
        ("/422", UpstreamKind::Rejected),
        ("/500", UpstreamKind::BadGateway),
        ("/504", UpstreamKind::Timeout),
    ] {
        let e = client.get("svc", path).send().await.unwrap_err();
        assert_eq!((e.kind, e.status), (kind, Some(path[1..].parse().unwrap())), "{path}");
        assert_eq!(pso_core::Problem::from(e).status(), pso_core::Problem::named(kind.code()).status());
    }
    let redirect = client.get("svc", "/302").send().await.unwrap();
    assert_eq!((redirect.status(), redirect.header("Location")), (302, Some("http://elsewhere/")), "a redirect is not followed");
}

#[tokio::test]
async fn transient_answers_are_retried_only_for_calls_that_may_be_repeated() {
    let server = serve(by_path(|_| answer("503 Service Unavailable", "Retry-After: 0\r\n", "{}")), None).await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, sink) =
        client(&[("PSO_UPSTREAM_SVC", &addr), ("PSO_UPSTREAM_SVC_TLS", "false"), ("PSO_UPSTREAM_SVC_RETRY_NON_IDEMPOTENT", "true")]);

    let e = client.get("svc", "/a").send().await.unwrap_err();
    assert_eq!((e.kind, e.status), (UpstreamKind::Unavailable, Some(503)));
    assert_eq!(server.requests().len(), 2, "GET: two attempts");
    client.post("svc", "/a").send().await.unwrap_err();
    assert_eq!(server.requests().len(), 3, "POST without an Idempotency-Key: one attempt");
    client.post("svc", "/a").header("Idempotency-Key", "k-1").send().await.unwrap_err();
    assert_eq!(server.requests().len(), 5, "POST with an Idempotency-Key and RETRY_NON_IDEMPOTENT: two attempts");
    assert_eq!(client.retry_counts()["svc"], 2);
    assert!(sink.text().contains("retrying upstream svc after attempt 1"), "{}", sink.text());
}

#[tokio::test]
async fn the_circuit_opens_after_failures_in_a_row_and_closes_after_a_probe() {
    let failing = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let f = Arc::clone(&failing);
    let server = serve(
        by_path(move |_| if f.load(Ordering::SeqCst) { answer("500 Internal Server Error", "", "{}") } else { answer("200 OK", "", "{}") }),
        None,
    )
    .await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, sink) = client(&[
        ("PSO_UPSTREAM_SVC", &addr),
        ("PSO_UPSTREAM_SVC_TLS", "false"),
        ("PSO_UPSTREAM_SVC_CIRCUIT_BREAKER", "true"),
        ("PSO_UPSTREAM_SVC_CIRCUIT_FAILURE_THRESHOLD", "2"),
        ("PSO_UPSTREAM_SVC_CIRCUIT_OPEN_MS", "200"),
    ]);
    for _ in 0..2 {
        assert_eq!(client.get("svc", "/").send().await.unwrap_err().kind, UpstreamKind::BadGateway);
    }
    let open = client.get("svc", "/").send().await.unwrap_err();
    assert!(open.circuit_open && open.kind == UpstreamKind::Unavailable && open.retry_after == Some(1), "{open:?}");
    assert_eq!(server.requests().len(), 2, "nothing is sent while the circuit is open");
    assert_eq!(client.circuit_states()["svc"].state.name(), "open");

    failing.store(false, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert_eq!(client.get("svc", "/").send().await.unwrap().status(), 200);
    let state = &client.circuit_states()["svc"];
    assert_eq!((state.state.name(), state.opens), ("closed", 1));
    let logs = sink.text();
    for line in ["circuit of upstream svc open", "circuit of upstream svc half-open", "circuit of upstream svc closed"] {
        assert!(logs.contains(line), "{line}: {logs}");
    }
}

#[tokio::test]
async fn the_client_refuses_what_breaks_its_policy() {
    let (client, _) = client(&[("PSO_UPSTREAM_SVC", "127.0.0.1:9"), ("PSO_UPSTREAM_SVC_TLS", "false")]);
    let e = client.get("billing-api", "/").send().await.unwrap_err();
    assert_eq!(e.kind, UpstreamKind::UnknownService);
    assert!(e.to_string().contains("PSO_UPSTREAM_BILLING_API"), "{e}");
    for call in [
        client.get("svc", "http://evil/"),
        client.get("svc", "relative"),
        client.get("svc", "/a b"),
        client.get("svc", "/a#f"),
        client.get("svc", "/").header("Host", "evil"),
        client.get("svc", "/").header("Transfer-Encoding", "chunked"),
        client.get("svc", "/").header("X-A", "1\r\nX-Injected: 1"),
        client.get("svc", "/").bearer("two words"),
    ] {
        assert_eq!(call.send().await.unwrap_err().kind, UpstreamKind::Policy);
    }
}

#[tokio::test]
async fn failures_without_an_answer_are_classified() {
    let closed = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = closed.local_addr().unwrap().port();
    drop(closed);
    let large = serve(by_path(|_| format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", 3 * 1024 * 1024).into_bytes()), None).await;
    let silent = serve(by_path(|_| Vec::new()), None).await;
    let (client, _) = client(&[
        ("PSO_UPSTREAM_CLOSED", &format!("127.0.0.1:{port}")),
        ("PSO_UPSTREAM_CLOSED_TLS", "false"),
        ("PSO_UPSTREAM_LARGE", &format!("127.0.0.1:{}", large.port())),
        ("PSO_UPSTREAM_LARGE_TLS", "false"),
        ("PSO_UPSTREAM_SILENT", &format!("127.0.0.1:{}", silent.port())),
        ("PSO_UPSTREAM_SILENT_TLS", "false"),
    ]);
    // refused at once on Linux; Windows tries a refused port again for about 2 s, which the connect limit ends
    let e = client.get("closed", "/").send().await.unwrap_err();
    assert!(matches!(e.kind, UpstreamKind::Unavailable | UpstreamKind::Timeout), "{e:?}");
    let e = client.get("large", "/").send().await.unwrap_err();
    assert_eq!((e.kind, e.status), (UpstreamKind::ResponseTooLarge, Some(200)));
    assert_eq!(large.requests().len(), 1, "a too-large answer is not retried");
    let started = std::time::Instant::now();
    assert_eq!(client.post("silent", "/").send().await.unwrap_err().kind, UpstreamKind::Timeout);
    assert!(started.elapsed() >= Duration::from_secs(5) && started.elapsed() < Duration::from_secs(7));
}

#[tokio::test]
async fn a_connection_the_server_closed_is_not_used_again() {
    let server = serve(Arc::new(|_: &str| (answer("200 OK", "", "{}"), true)), None).await;
    let addr = format!("127.0.0.1:{}", server.port());
    let (client, _) = client(&[("PSO_UPSTREAM_SVC", &addr), ("PSO_UPSTREAM_SVC_TLS", "false")]);
    for _ in 0..3 {
        assert_eq!(client.get("svc", "/").send().await.unwrap().status(), 200);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(client.post("svc", "/").send().await.unwrap().status(), 200, "the POST went to a new connection");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(server.connections.load(Ordering::SeqCst), 6);
}

fn tls_server(pki: &Pki, require_client: bool) -> TlsAcceptor {
    pso_http::tls::acceptor(&TlsSettings {
        cert_file: Some(pki.path("server.pem")),
        key_file: Some(pki.path("server.key")),
        client_ca_file: Some(pki.path("ca.pem")),
        require_client_certificate: require_client,
    })
    .unwrap()
}

#[tokio::test]
async fn tls_and_mutual_tls_verify_both_sides() {
    let pki = Pki::new("client");
    let other = Pki::new("other");
    let other_ca = other.path("ca.pem");
    let mutual = serve(by_path(|_| answer("200 OK", "", "{}")), Some(tls_server(&pki, true))).await;
    let ca = pki.path("ca.pem");
    let (cert, key) = (pki.path("client.pem"), pki.path("client.key"));
    let (ca, cert, key) = (ca.to_str().unwrap(), cert.to_str().unwrap(), key.to_str().unwrap());
    let addr = format!("127.0.0.1:{}", mutual.port());
    let (client, _) = client(&[
        ("PSO_UPSTREAM_MUTUAL", &addr),
        ("PSO_UPSTREAM_MUTUAL_TLS_CA_FILE", ca),
        ("PSO_UPSTREAM_MUTUAL_TLS_CERT_FILE", cert),
        ("PSO_UPSTREAM_MUTUAL_TLS_KEY_FILE", key),
        ("PSO_UPSTREAM_NO_CERT", &addr),
        ("PSO_UPSTREAM_NO_CERT_TLS_CA_FILE", ca),
        ("PSO_UPSTREAM_NO_CERT_RETRY_MAX_ATTEMPTS", "1"),
        ("PSO_UPSTREAM_UNTRUSTED", &addr),
        ("PSO_UPSTREAM_UNTRUSTED_TLS_CA_FILE", other_ca.to_str().unwrap()),
    ]);
    assert_eq!(client.get("mutual", "/").send().await.unwrap().status(), 200);
    assert_eq!(client.get("mutual", "/").send().await.unwrap().status(), 200);
    assert_eq!(mutual.connections.load(Ordering::SeqCst), 1, "the TLS connection was kept");
    // TLS 1.3: the server refuses the missing certificate after the client's handshake, on the first read
    let e = client.get("no-cert", "/").send().await.unwrap_err();
    assert!(matches!(e.kind, UpstreamKind::Unavailable | UpstreamKind::Tls), "{e:?}");
    assert_eq!(
        client.get("untrusted", "/").send().await.unwrap_err().kind,
        UpstreamKind::Tls,
        "another authority signed the server's certificate"
    );
    assert_eq!(mutual.requests().len(), 2, "only the verified calls reached the server");

    let mut env = BTreeMap::new();
    env.insert("PSO_SERVICE_NAME".to_owned(), "orders".to_owned());
    env.insert("PSO_UPSTREAM_SVC".to_owned(), addr.clone());
    env.insert("PSO_UPSTREAM_SVC_TLS_CA_FILE".to_owned(), "missing-ca.pem".to_owned());
    let settings = Settings::load(&env, Path::new("does-not-exist"), None).unwrap();
    let e = ServiceClient::new(&settings, Arc::new(Logger::with_sink("o", LogLevel::Info, LogFormat::Json, Box::new(Sink::default()))))
        .unwrap_err();
    assert!(e.contains("PSO_UPSTREAM_SVC_TLS_CA_FILE"), "{e}");
}

fn form(request: &str) -> BTreeMap<String, String> {
    let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();
    body.split('&').filter_map(|pair| pair.split_once('=')).map(|(k, v)| (k.to_owned(), v.replace("%3A", ":").replace('+', " "))).collect()
}

#[tokio::test]
async fn service_credentials_are_obtained_once_and_sent_instead_of_the_callers_token() {
    let issued = Arc::new(AtomicUsize::new(0));
    let i = Arc::clone(&issued);
    let tokens = serve(
        Arc::new(move |request: &str| {
            let n = i.fetch_add(1, Ordering::SeqCst) + 1;
            let f = form(request);
            let body = if f.get("subject_token").is_some_and(|s| s == "bad") {
                return (answer("400 Bad Request", "", r#"{"error":"invalid_grant","error_description":"secret detail"}"#), false);
            } else {
                format!(r#"{{"access_token":"tok-{n}-{}","token_type":"Bearer","expires_in":3600}}"#, f["grant_type"].len())
            };
            (answer("200 OK", "", &body), false)
        }),
        None,
    )
    .await;
    let upstream = serve(by_path(|_| answer("200 OK", "", "{}")), None).await;
    let addr = format!("127.0.0.1:{}", upstream.port());
    let token_uri = format!("http://127.0.0.1:{}/oauth/token", tokens.port());
    let (client, sink) = client(&[
        ("PSO_OAUTH_TOKEN_URI", &token_uri),
        ("PSO_OAUTH_CLIENT_ID", "orders"),
        ("PSO_OAUTH_CLIENT_SECRET", "s3 cret"),
        ("PSO_UPSTREAM_BILLING", &addr),
        ("PSO_UPSTREAM_BILLING_TLS", "false"),
        ("PSO_UPSTREAM_BILLING_AUTH", "client-credentials"),
        ("PSO_UPSTREAM_BILLING_AUTH_SCOPE", "billing:read"),
        ("PSO_UPSTREAM_LEDGER", &addr),
        ("PSO_UPSTREAM_LEDGER_TLS", "false"),
        ("PSO_UPSTREAM_LEDGER_AUTH", "token-exchange"),
        ("PSO_UPSTREAM_LEDGER_AUTH_AUDIENCE", "ledger"),
    ]);

    client.get("billing", "/").send().await.unwrap();
    client.get("billing", "/").send().await.unwrap();
    assert_eq!(tokens.requests().len(), 1, "the token is cached");
    let token_request = &tokens.requests()[0];
    assert!(token_request.starts_with("POST /oauth/token HTTP/1.1\r\n"));
    let basic = pso_core::base64::standard::encode(b"orders:s3+cret");
    assert_eq!(header(token_request, "authorization"), Some(format!("Basic {basic}").as_str()));
    let f = form(token_request);
    assert_eq!((f["grant_type"].as_str(), f["scope"].as_str()), ("client_credentials", "billing:read"));
    assert_eq!(header(&upstream.requests()[0], "authorization"), Some("Bearer tok-1-18"));

    assert_eq!(client.get("billing", "/").bearer("caller").send().await.unwrap_err().kind, UpstreamKind::Policy);
    assert_eq!(client.get("billing", "/").header("Authorization", "Bearer x").send().await.unwrap_err().kind, UpstreamKind::Policy);
    assert_eq!(client.get("ledger", "/").send().await.unwrap_err().kind, UpstreamKind::Policy, "token exchange needs the caller's token");

    client.get("ledger", "/").bearer("caller-token").send().await.unwrap();
    let f = form(&tokens.requests()[1]);
    assert_eq!(f["grant_type"], "urn:ietf:params:oauth:grant-type:token-exchange");
    assert_eq!((f["subject_token"].as_str(), f["audience"].as_str()), ("caller-token", "ledger"));
    assert_eq!(f["subject_token_type"], "urn:ietf:params:oauth:token-type:access_token");
    assert_eq!(header(&upstream.requests()[2], "authorization"), Some("Bearer tok-2-47"));

    let e = client.get("ledger", "/").bearer("bad").send().await.unwrap_err();
    assert_eq!(e.kind, UpstreamKind::Unavailable);
    assert!(e.to_string().contains("(status_400)"), "{e}");
    let logs = sink.text();
    assert!(logs.contains(r#""oauthError":"invalid_grant""#), "{logs}");
    assert!(!logs.contains("secret detail") && !logs.contains("s3 cret") && !logs.contains("tok-1"), "{logs}");
}
