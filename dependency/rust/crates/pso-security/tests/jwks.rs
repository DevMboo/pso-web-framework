//! The key cache (refresh rules on a fixed clock) and the JWKS endpoint client against local servers.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use pso_core::config::{JwtSettings, TlsSettings};
use pso_core::url::Url;
use pso_http::access::BoxFuture;
use pso_json::Value;
use pso_security::fetch::HttpsJwks;
use pso_security::jwks::{JwksCache, JwksSource};
use pso_test_pki::Pki;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const KEY: &str = r#"{"kty":"EC","crv":"P-256","kid":"KID","x":"PkEDEC-iLfqYMZQTy7B4MSUVKzIxia1dEh8eiIJtimw","y":"38e45FjPkGNjIXFHL5uzzbKzTF57LerGZXeFpZqHvWU"}"#;

fn document(kids: &[&str]) -> String {
    let keys: Vec<String> = kids.iter().map(|k| KEY.replace("KID", k)).collect();
    format!(r#"{{"keys":[{}]}}"#, keys.join(","))
}

/// A source that serves the kids of its current document and counts the fetches.
struct Counting {
    kids: std::sync::Mutex<Vec<&'static str>>,
    fetches: AtomicUsize,
    fail: std::sync::atomic::AtomicBool,
}

impl JwksSource for Counting {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        self.fetches.fetch_add(1, Ordering::SeqCst);
        let result = if self.fail.load(Ordering::SeqCst) {
            Err("down".to_owned())
        } else {
            Ok(pso_json::parse(&document(&self.kids.lock().unwrap())).unwrap())
        };
        Box::pin(async move { result })
    }
}

fn cache(kids: &[&'static str]) -> (Arc<Counting>, Arc<AtomicU64>, JwksCache) {
    let source = Arc::new(Counting { kids: std::sync::Mutex::new(kids.to_vec()), fetches: AtomicUsize::new(0), fail: false.into() });
    let now = Arc::new(AtomicU64::new(0));
    let clock = Arc::clone(&now);
    #[allow(clippy::cast_precision_loss)]
    let cache =
        JwksCache::with_clock(Arc::clone(&source) as Arc<dyn JwksSource>, None, Box::new(move || clock.load(Ordering::SeqCst) as f64));
    (source, now, cache)
}

#[tokio::test]
async fn keys_are_fetched_once_and_refreshed_by_the_rules() {
    let (source, now, cache) = cache(&["a"]);
    assert!(cache.key("a").await.is_some());
    assert!(cache.key("a").await.is_some());
    assert_eq!(source.fetches.load(Ordering::SeqCst), 1, "fetched on first use only");

    *source.kids.lock().unwrap() = vec!["a", "b"];
    now.store(10_000, Ordering::SeqCst);
    assert!(cache.key("b").await.is_none(), "an unknown key id fetches at most every 30 s");
    assert_eq!(source.fetches.load(Ordering::SeqCst), 1);
    now.store(30_000, Ordering::SeqCst);
    assert!(cache.key("b").await.is_some(), "the rotated key is found after the back-off");
    assert_eq!(source.fetches.load(Ordering::SeqCst), 2);

    *source.kids.lock().unwrap() = vec!["c"];
    now.store(30_000 + 3_600_001, Ordering::SeqCst);
    assert!(cache.key("a").await.is_none(), "keys older than an hour are refreshed, and a removed key goes away");
    assert_eq!(source.fetches.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn a_failed_fetch_keeps_the_known_keys() {
    let (source, now, cache) = cache(&["a"]);
    assert!(cache.key("a").await.is_some());
    source.fail.store(true, Ordering::SeqCst);
    now.store(3_700_000, Ordering::SeqCst);
    assert!(cache.key("a").await.is_some(), "the provider is down: the old keys still verify");
    assert_eq!(source.fetches.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn without_keys_retries_are_spaced_by_a_second() {
    let (source, now, cache) = cache(&["a"]);
    source.fail.store(true, Ordering::SeqCst);
    assert!(cache.key("a").await.is_none());
    assert!(cache.key("a").await.is_none());
    assert_eq!(source.fetches.load(Ordering::SeqCst), 1);
    source.fail.store(false, Ordering::SeqCst);
    now.store(1_000, Ordering::SeqCst);
    assert!(cache.key("a").await.is_some(), "the provider is back: found a second later");
}

#[test]
fn only_signing_keys_with_an_id_are_kept() {
    let (_, _, cache) = cache(&[]);
    let doc = format!(
        r#"{{"keys":[{},{},{},{},{}]}}"#,
        KEY.replace("KID", "sig"),
        KEY.replace("KID", "enc").replace(r#""kty""#, r#""use":"enc","kty""#),
        KEY.replace(r#","kid":"KID""#, ""),
        r#"{"kty":"oct","kid":"hmac","k":"c2VjcmV0"}"#,
        KEY.replace("KID", "p521").replace("P-256", "P-521"),
    );
    assert_eq!(cache.load(&pso_json::parse(&doc).unwrap()), 1);
}

/// A server that answers every connection with `response`.
async fn serve(response: Vec<u8>, tls: Option<&Pki>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let acceptor = tls.map(|pki| {
        pso_http::tls::acceptor(&TlsSettings {
            cert_file: Some(pki.path("server.pem")),
            key_file: Some(pki.path("server.key")),
            client_ca_file: None,
            require_client_certificate: false,
        })
        .unwrap()
    });
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _)) = listener.accept().await else { return };
            let response = response.clone();
            let acceptor = acceptor.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                match acceptor {
                    None => {
                        let mut tcp = tcp;
                        let _ = tcp.read(&mut buf).await;
                        let _ = tcp.write_all(&response).await;
                    }
                    Some(acceptor) => {
                        let Ok(mut tls) = acceptor.accept(tcp).await else { return };
                        let _ = tls.read(&mut buf).await;
                        let _ = tls.write_all(&response).await;
                        let _ = tls.shutdown().await;
                    }
                }
            });
        }
    });
    port
}

fn settings(uri: &str, ca_file: Option<std::path::PathBuf>, private_hosts: &[&str]) -> JwtSettings {
    JwtSettings {
        issuer: "https://idp.test".to_owned(),
        audience: "pso-api".to_owned(),
        jwks_uri: Url::parse(uri).unwrap(),
        algorithms: vec!["ES256".to_owned()],
        ca_file,
        private_hosts: private_hosts.iter().map(|h| (*h).to_owned()).collect(),
        roles_claim: "roles".to_owned(),
        clock_skew_seconds: 30,
        revocation: None,
        introspection: None,
    }
}

fn ok(body: &str) -> Vec<u8> {
    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).into_bytes()
}

async fn fetch(settings: &JwtSettings) -> Result<Value, String> {
    HttpsJwks::new(settings)?.fetch().await
}

#[tokio::test]
async fn fetches_over_loopback_http_with_any_framing() {
    let body = document(&["a"]);
    let port = serve(ok(&body), None).await;
    let doc = fetch(&settings(&format!("http://127.0.0.1:{port}/jwks"), None, &[])).await.unwrap();
    assert_eq!(doc.to_json_string(), body);
    let chunked = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n", body.len());
    let port = serve(chunked.into_bytes(), None).await;
    assert!(fetch(&settings(&format!("http://localhost:{port}/jwks"), None, &[])).await.is_ok());
}

#[tokio::test]
async fn fetches_over_https_with_a_private_authority() {
    let pki = Pki::new("jwks");
    let port = serve(ok(&document(&["a"])), Some(&pki)).await;
    let uri = format!("https://localhost:{port}/jwks");
    assert!(fetch(&settings(&uri, Some(pki.path("ca.pem")), &[])).await.is_ok());
    let other = Pki::new("other");
    let error = fetch(&settings(&uri, Some(other.path("ca.pem")), &[])).await.unwrap_err();
    assert!(error.contains("TLS handshake"), "a certificate of another authority is refused: {error}");
}

#[tokio::test]
async fn refuses_redirects_errors_and_oversized_documents() {
    let redirect = b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data\r\nContent-Length: 0\r\n\r\n".to_vec();
    let port = serve(redirect, None).await;
    assert_eq!(fetch(&settings(&format!("http://127.0.0.1:{port}/"), None, &[])).await.unwrap_err(), "JWKS answered HTTP 302");
    let big = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", 600 * 1024).into_bytes();
    let port = serve(big, None).await;
    assert!(fetch(&settings(&format!("http://127.0.0.1:{port}/"), None, &[])).await.unwrap_err().contains("unreasonably large"));
    let endless = [b"HTTP/1.0 200 OK\r\n\r\n".to_vec(), vec![b' '; 600 * 1024]].concat();
    let port = serve(endless, None).await;
    assert!(fetch(&settings(&format!("http://127.0.0.1:{port}/"), None, &[])).await.unwrap_err().contains("unreasonably large"));
    let port = serve(ok("not json"), None).await;
    assert!(fetch(&settings(&format!("http://127.0.0.1:{port}/"), None, &[])).await.unwrap_err().contains("not valid JSON"));
}

#[tokio::test]
async fn refuses_blocked_addresses_unless_approved() {
    let pki = Pki::new("blocked");
    for uri in ["https://10.0.0.1/jwks", "https://169.254.169.254/jwks", "https://[fd00::1]:8443/jwks", "https://[::ffff:192.168.0.1]/jwks"]
    {
        let error = fetch(&settings(uri, Some(pki.path("ca.pem")), &[])).await.unwrap_err();
        assert!(error.contains("PSO_JWT_JWKS_PRIVATE_HOSTS"), "{uri}: {error}");
    }
    // approved by exact host:port: the policy lets it through (the connection itself then fails or times out here)
    let error = fetch(&settings("https://10.255.255.1:9/jwks", Some(pki.path("ca.pem")), &["10.255.255.1:9"])).await.unwrap_err();
    assert!(!error.contains("PSO_JWT_JWKS_PRIVATE_HOSTS"), "{error}");
}

#[test]
fn a_missing_authority_file_fails_at_start() {
    let error = HttpsJwks::new(&settings("https://idp.example/jwks", Some("missing-ca.pem".into()), &[])).unwrap_err();
    assert!(error.starts_with("PSO_JWT_JWKS_CA_FILE missing-ca.pem"), "{error}");
}
