//! The checks after local validation: the revocation file reloaded when it changes, RFC 7662 introspection against local endpoints
//! (plain http and https with a private authority), and the authenticator that refuses with the ordinary `401` and logs the reason.
#![allow(clippy::unwrap_used, clippy::panic, clippy::missing_panics_doc)]

use std::io::Write;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use pso_client::{Introspector, Refusal};
use pso_core::base64::url::encode;
use pso_core::config::{
    IntrospectionOnFailure, IntrospectionSettings, JwtSettings, LogFormat, LogLevel, RevocationSettings, Secret, TlsSettings,
};
use pso_core::log::Logger;
use pso_core::url::Url;
use pso_http::Headers;
use pso_http::access::{AuthFailure, Authenticator, BoxFuture};
use pso_json::Value;
use pso_security::checks::{RevocationWatcher, TokenChecks};
use pso_security::jwks::{JwksCache, JwksSource};
use pso_security::{JwtAuthenticator, JwtVerifier, KeySource};
use pso_test_pki::Pki;
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

const NOW: f64 = 1_800_000_000.0;
const SECRET: &str = "intro spection:secret";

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

fn logger() -> (Arc<Logger>, Sink) {
    let sink = Sink::default();
    (Arc::new(Logger::with_sink("billing", LogLevel::Debug, LogFormat::Json, Box::new(sink.clone()))), sink)
}

fn claims(text: &str) -> Value {
    pso_json::parse(text).unwrap()
}

// ------------------------------------------------------------------------------------------------------------------ revocation file

fn temp_file(name: &str, content: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("pso-security-checks-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    path
}

#[test]
fn the_revocation_file_is_reloaded_when_it_changes_and_a_bad_version_keeps_the_last_good_list() {
    let path = temp_file("reload.json", r#"{"jti":["a"]}"#);
    let now = Arc::new(Mutex::new(0.0_f64));
    let clock = Arc::clone(&now);
    let (logger, sink) = logger();
    let settings = RevocationSettings { file: path.clone(), reload_seconds: 5 };
    let watcher = RevocationWatcher::with_clock(&settings, Some(logger), Box::new(move || *clock.lock().unwrap())).unwrap();
    let advance = |seconds: f64| *now.lock().unwrap() += seconds;
    let revoked = |jti: &str| watcher.current().revoked(&claims(&format!(r#"{{"sub":"u","jti":"{jti}"}}"#)));
    assert!(revoked("a") && !revoked("b"));

    std::fs::write(&path, r#"{"jti":["b","c"]}"#).unwrap();
    advance(4.0);
    assert!(revoked("a"), "not checked again before the reload interval");
    advance(1.0);
    assert!(revoked("b") && !revoked("a"), "reloaded after the interval");
    assert!(sink.text().contains("the revocation list was reloaded"));

    std::fs::write(&path, r#"{"jti":["b"],"users":[]}"#).unwrap();
    advance(5.0);
    assert!(revoked("b") && revoked("c"), "an invalid version is ignored");
    advance(5.0);
    assert!(revoked("c"));
    assert_eq!(sink.text().matches("could not be reloaded").count(), 1, "warned once per version of the file");
    assert!(!sink.text().contains("users"), "the warning describes the structure, not the content: {}", sink.text());

    std::fs::remove_file(&path).unwrap();
    advance(5.0);
    assert!(revoked("c"), "a deleted file keeps the last good list");

    let missing = RevocationWatcher::new(&settings, None).unwrap_err();
    assert!(missing.starts_with("PSO_JWT_REVOCATION_FILE: ") && missing.ends_with("cannot be read (NotFound)"), "{missing}");
}

// ------------------------------------------------------------------------------------------------------------------ introspection

/// The answer to a request.
type Reply = Arc<dyn Fn(&str) -> Vec<u8> + Send + Sync>;

#[derive(Clone)]
struct Server {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<String>>>,
}

impl Server {
    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

fn json(status: &str, body: &str) -> Vec<u8> {
    format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
}

async fn serve(reply: Reply, tls: Option<TlsAcceptor>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let server = Server { addr: listener.local_addr().unwrap(), requests: Arc::new(Mutex::new(Vec::new())) };
    let s = server.clone();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else { return };
            let (reply, requests, tls) = (Arc::clone(&reply), Arc::clone(&s.requests), tls.clone());
            tokio::spawn(async move {
                match tls {
                    None => answer_one(tcp, reply, requests).await,
                    Some(acceptor) => {
                        if let Ok(stream) = acceptor.accept(tcp).await {
                            answer_one(stream, reply, requests).await;
                        }
                    }
                }
            });
        }
    });
    server
}

/// Reads one request (head and `Content-Length` body), answers it and closes.
async fn answer_one<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, reply: Reply, requests: Arc<Mutex<Vec<String>>>) {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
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
    requests.lock().unwrap().push(text.clone());
    let bytes = reply(&text);
    if bytes.is_empty() {
        tokio::time::sleep(Duration::from_secs(30)).await; // never answers
        return;
    }
    let _ = stream.write_all(&bytes).await;
    let _ = stream.shutdown().await;
}

fn token_of(request: &str) -> String {
    let body = request.split("\r\n\r\n").nth(1).unwrap_or_default();
    body.split('&').find_map(|p| p.strip_prefix("token=")).unwrap_or_default().to_owned()
}

/// The identity provider of the tests: what it answers depends on the token.
fn provider() -> Reply {
    Arc::new(|request: &str| match token_of(request).as_str() {
        "tok-active" => json("200 OK", r#"{"active":true,"sub":"user-1","exp":1800000300}"#),
        "tok-inactive" => json("200 OK", r#"{"active":false}"#),
        "tok-other" => json("200 OK", r#"{"active":true,"sub":"someone-else"}"#),
        "tok-503" => json("503 Service Unavailable", "{}"),
        "tok-redirect" => b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/\r\nContent-Length: 0\r\n\r\n".to_vec(),
        "tok-no-active" => json("200 OK", r#"{"sub":"user-1"}"#),
        "tok-slow" => Vec::new(),
        _ => json("200 OK", r#"{"active":true}"#),
    })
}

fn settings(uri: &str, on_failure: IntrospectionOnFailure, ca_file: Option<PathBuf>) -> IntrospectionSettings {
    IntrospectionSettings {
        uri: Url::parse(uri).unwrap(),
        client_id: "billing api".to_owned(),
        client_secret: Secret::new(SECRET),
        timeout_ms: 300,
        cache_ttl_seconds: 60,
        negative_cache_ttl_seconds: 300,
        cache_max_entries: 100,
        on_failure,
        ca_file,
        private_hosts: Vec::new(),
    }
}

fn introspector(server: &Server, on_failure: IntrospectionOnFailure) -> (Introspector, Sink) {
    let (logger, sink) = logger();
    let uri = format!("http://127.0.0.1:{}/oauth2/introspect", server.addr.port());
    (Introspector::with_clock(&settings(&uri, on_failure, None), Some(logger), Arc::new(|| NOW)).unwrap(), sink)
}

fn header<'a>(request: &'a str, name: &str) -> Option<&'a str> {
    request.lines().find_map(|l| {
        let (n, v) = l.split_once(':')?;
        n.eq_ignore_ascii_case(name).then_some(v.trim())
    })
}

#[tokio::test]
async fn introspection_sends_the_rfc_7662_request_and_caches_answers_under_the_tokens_hash() {
    let server = serve(provider(), None).await;
    let (intro, sink) = introspector(&server, IntrospectionOnFailure::Closed);
    let user = claims(r#"{"sub":"user-1","exp":1800000600}"#);

    assert_eq!(intro.check("tok-active", &user).await, Ok(()));
    assert_eq!(intro.check("tok-active", &user).await, Ok(()), "served from the cache");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let request = &requests[0];
    assert!(request.starts_with("POST /oauth2/introspect HTTP/1.1\r\n"), "{request}");
    assert_eq!(header(request, "content-type"), Some("application/x-www-form-urlencoded"));
    assert_eq!(header(request, "accept"), Some("application/json"));
    // RFC 6749 2.3.1: both parts form-urlencoded before the Basic encoding
    let basic = pso_core::base64::standard::encode(b"billing+api:intro+spection%3Asecret");
    assert_eq!(header(request, "authorization"), Some(format!("Basic {basic}").as_str()));
    assert!(request.ends_with("\r\n\r\ntoken=tok-active&token_type_hint=access_token"), "{request}");

    assert_eq!(intro.check("tok-inactive", &user).await, Err(Refusal::Inactive));
    assert_eq!(intro.check("tok-inactive", &user).await, Err(Refusal::Inactive), "an inactive answer is cached too");
    assert_eq!(server.requests().len(), 2);
    assert_eq!(intro.cache_size(), 2);

    assert_eq!(intro.check("tok-other", &user).await, Err(Refusal::Inactive), "active for another subject");
    assert!(sink.text().contains("answered for another subject"));

    let no_exp = claims(r#"{"sub":"user-1"}"#);
    assert_eq!(intro.check("tok-plain", &no_exp).await, Ok(()));
    assert_eq!(intro.check("tok-plain", &no_exp).await, Ok(()));
    assert_eq!(server.requests().iter().filter(|r| token_of(r) == "tok-plain").count(), 2, "a token without exp is not cached");

    let log = sink.text();
    assert!(
        !log.contains("tok-") && !log.contains(SECRET) && !log.contains("intro+spection"),
        "neither a token nor the secret is logged: {log}"
    );
}

#[tokio::test]
async fn without_a_usable_answer_the_token_is_refused_unless_the_policy_is_open() {
    let server = serve(provider(), None).await;
    let (closed, sink) = introspector(&server, IntrospectionOnFailure::Closed);
    let user = claims(r#"{"sub":"user-1","exp":1800000600}"#);
    for token in ["tok-503", "tok-redirect", "tok-no-active", "tok-slow"] {
        assert_eq!(closed.check(token, &user).await, Err(Refusal::Unavailable), "{token}");
    }
    assert_eq!(closed.check("tok-503", &user).await, Err(Refusal::Unavailable));
    assert_eq!(server.requests().iter().filter(|r| token_of(r) == "tok-503").count(), 2, "a failure is never cached");
    let log = sink.text();
    for code in ["status_503", "redirect", "invalid_response", "timeout"] {
        assert!(log.contains(&format!("\"error\":\"{code}\"")), "{code} in {log}");
    }
    assert!(log.contains("the token is refused (PSO_JWT_INTROSPECTION_ON_FAILURE=closed)"));

    let (open, sink) = introspector(&server, IntrospectionOnFailure::Open);
    assert_eq!(open.check("tok-503", &user).await, Ok(()));
    assert_eq!(open.check("tok-inactive", &user).await, Err(Refusal::Inactive), "open never accepts an inactive answer");
    assert!(sink.text().contains("PSO_JWT_INTROSPECTION_ON_FAILURE=open accepts the locally validated token"));

    let gone =
        Introspector::with_clock(&settings("http://127.0.0.1:9/introspect", IntrospectionOnFailure::Closed, None), None, Arc::new(|| NOW))
            .unwrap();
    assert_eq!(gone.check("tok-active", &user).await, Err(Refusal::Unavailable), "no endpoint listening");
}

#[test]
fn a_cached_answer_never_outlives_the_token() {
    let intro =
        Introspector::with_clock(&settings("http://127.0.0.1:9/i", IntrospectionOnFailure::Closed, None), None, Arc::new(|| NOW)).unwrap();
    assert!((intro.cache_ttl(true, Some(NOW + 600.0), None, NOW) - 60.0).abs() < 1e-9);
    assert!((intro.cache_ttl(true, Some(NOW + 20.0), None, NOW) - 20.0).abs() < 1e-9, "capped by the token's exp");
    assert!((intro.cache_ttl(true, Some(NOW + 600.0), Some(NOW + 10.0), NOW) - 10.0).abs() < 1e-9, "capped by the answer's exp");
    assert!((intro.cache_ttl(false, Some(NOW + 600.0), Some(NOW + 10.0), NOW) - 300.0).abs() < 1e-9, "the answer's exp: active only");
    assert!(intro.cache_ttl(true, None, None, NOW) <= 0.0, "no exp: not cached");
}

#[tokio::test]
async fn introspection_over_https_verifies_the_private_authority() {
    let pki = Pki::new("introspection");
    let other = Pki::new("introspection-other");
    let acceptor = pso_http::tls::acceptor(&TlsSettings {
        cert_file: Some(pki.path("server.pem")),
        key_file: Some(pki.path("server.key")),
        client_ca_file: None,
        require_client_certificate: false,
    })
    .unwrap();
    let server = serve(provider(), Some(acceptor)).await;
    let uri = format!("https://127.0.0.1:{}/introspect", server.addr.port());
    let user = claims(r#"{"sub":"user-1","exp":1800000600}"#);

    let trusted =
        Introspector::with_clock(&settings(&uri, IntrospectionOnFailure::Closed, Some(pki.path("ca.pem"))), None, Arc::new(|| NOW))
            .unwrap();
    assert_eq!(trusted.check("tok-active", &user).await, Ok(()));
    assert_eq!(trusted.check("tok-inactive", &user).await, Err(Refusal::Inactive));

    let (logger, sink) = logger();
    let untrusted = Introspector::with_clock(
        &settings(&uri, IntrospectionOnFailure::Closed, Some(other.path("ca.pem"))),
        Some(logger),
        Arc::new(|| NOW),
    )
    .unwrap();
    assert_eq!(untrusted.check("tok-active", &user).await, Err(Refusal::Unavailable));
    assert!(sink.text().contains("\"error\":\"tls\""), "{}", sink.text());
    assert_eq!(server.requests().len(), 2, "the untrusted endpoint never got the token");

    let e = Introspector::new(&settings(&uri, IntrospectionOnFailure::Closed, Some(PathBuf::from("missing-ca.pem"))), None).unwrap_err();
    assert!(e.contains("PSO_JWT_INTROSPECTION_CA_FILE"), "{e}");
}

// ------------------------------------------------------------------------------------------------------------------ authenticator

struct Offline;

impl JwksSource for Offline {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err("offline".to_owned()) })
    }
}

fn signed(key: &EcdsaKeyPair, claims: &Value) -> String {
    let header = pso_json::object! { "alg" => "ES256", "kid" => "k1" };
    let input = format!("{}.{}", encode(header.to_json_string().as_bytes()), encode(claims.to_json_string().as_bytes()));
    format!("{input}.{}", encode(key.sign(&SystemRandom::new(), input.as_bytes()).unwrap().as_ref()))
}

#[tokio::test]
async fn the_authenticator_refuses_a_revoked_or_inactive_token_with_the_ordinary_401_and_logs_why() {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
    let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap();
    let point = key.public_key().as_ref();
    let jwk =
        pso_json::object! { "kty" => "EC", "crv" => "P-256", "kid" => "k1", "x" => encode(&point[1..33]), "y" => encode(&point[33..65]) };
    let jwt = JwtSettings {
        issuer: "https://idp.test".to_owned(),
        audience: "pso-api".to_owned(),
        jwks_uri: Url::parse("https://idp.test/jwks").unwrap(),
        algorithms: vec!["ES256".to_owned()],
        ca_file: None,
        private_hosts: Vec::new(),
        roles_claim: "roles".to_owned(),
        clock_skew_seconds: 30,
        revocation: None,
        introspection: None,
    };
    let cache = JwksCache::new(Arc::new(Offline), None);
    cache.load(&pso_json::object! { "keys" => vec![jwk] });
    let keys: Arc<dyn KeySource> = Arc::new(cache);
    let verifier = JwtVerifier::with_clock(jwt, keys, Box::new(|| NOW));

    let server = serve(provider(), None).await;
    let (logger, sink) = logger();
    let file = temp_file("authenticator.json", r#"{"jti":["stolen"],"subjects":[{"sub":"user-out","issuedBefore":1800000000}]}"#);
    let watcher = RevocationWatcher::new(&RevocationSettings { file, reload_seconds: 5 }, Some(Arc::clone(&logger))).unwrap();
    let uri = format!("http://127.0.0.1:{}/introspect", server.addr.port());
    let intro =
        Introspector::with_clock(&settings(&uri, IntrospectionOnFailure::Closed, None), Some(Arc::clone(&logger)), Arc::new(|| NOW))
            .unwrap();
    let checks = TokenChecks::new(Some(watcher), Some(intro), Some(logger));
    assert!(checks.enabled());
    let auth = JwtAuthenticator::with_checks(verifier, checks);

    let token = |sub: &str, jti: &str| {
        signed(
            &key,
            &pso_json::object! { "iss" => "https://idp.test", "aud" => "pso-api", "sub" => sub, "jti" => jti, "iat" => 1_799_999_000_i64, "exp" => 1_800_000_600_i64 },
        )
    };
    let attempt = |token: String| {
        let mut headers = Headers::new();
        headers.set("authorization", format!("Bearer {token}"));
        let auth = &auth;
        async move { auth.authenticate(&headers).await.map(|p| p.subject) }
    };
    assert_eq!(attempt(token("user-1", "fresh")).await, Ok("user-1".to_owned()));
    assert_eq!(attempt(token("user-1", "stolen")).await, Err(AuthFailure::Invalid), "a listed jti");
    assert_eq!(attempt(token("user-out", "x")).await, Err(AuthFailure::Invalid), "a subject logged out after the token was issued");
    assert_eq!(server.requests().len(), 1, "a revoked token never reaches the introspection endpoint");

    let log = sink.text();
    assert_eq!(log.matches("\"reason\":\"revoked\"").count(), 2, "{log}");
    assert!(!log.contains("eyJ"), "no token in the log: {log}");
}
