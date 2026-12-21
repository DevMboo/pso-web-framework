//! TLS and mutual TLS over real sockets. The certificates (an authority, a server certificate for `localhost` and `127.0.0.1`, a client
//! certificate) come from `pso-test-pki`, made at run time, so no private key is kept in the repository.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use pso_core::Settings;
use pso_core::config::{LogFormat, LogLevel, TlsSettings};
use pso_core::log::Logger;
use pso_http::access::Access;
use pso_http::app::App;
use pso_http::server::{ServerOptions, serve};
use pso_http::{Request, Response, Router};
use pso_test_pki::Pki;
use rustls::RootCertStore;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::TlsConnector;

async fn start(tls: &TlsSettings) -> (std::net::SocketAddr, tokio::sync::oneshot::Sender<()>) {
    let env = [("PSO_SERVICE_NAME", "orders")].iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
    let settings = Arc::new(Settings::load(&env, Path::new("no-secrets-dir"), None).unwrap());
    let routes = Router::new()
        .get("/ping", Access::public(), |_: Arc<()>, _: Request| async { Ok(Response::ok(&pso_json::object! { "pong" => true })) });
    let logger = Arc::new(Logger::with_sink("orders", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())));
    let app = Arc::new(App::builder(Arc::new(()), settings).routes(routes).logger(logger).build().unwrap());
    let acceptor = pso_http::tls::acceptor(tls).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    tokio::spawn(serve(app, listener, Some(acceptor), ServerOptions::default(), async move {
        let _ = rx.await;
    }));
    (address, tx)
}

fn connector(pki: &Pki, with_client_certificate: bool) -> TlsConnector {
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(pki.ca.der.clone())).unwrap();
    let builder = rustls::ClientConfig::builder_with_provider(pso_http::tls::crypto_provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots);
    let config = if with_client_certificate {
        let chain = vec![CertificateDer::from(pki.client.der.clone())];
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pki.client.pkcs8.clone()));
        builder.with_client_auth_cert(chain, key).unwrap()
    } else {
        builder.with_no_client_auth()
    };
    TlsConnector::from(Arc::new(config))
}

/// `Some(response text)` when the handshake and the request succeed.
async fn get(address: std::net::SocketAddr, connector: &TlsConnector) -> Option<String> {
    let tcp = TcpStream::connect(address).await.unwrap();
    let mut tls = connector.connect(ServerName::try_from("localhost").unwrap(), tcp).await.ok()?;
    tls.write_all(b"GET /ping HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await.ok()?;
    let mut out = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), tls.read_to_end(&mut out)).await.unwrap().ok()?;
    Some(String::from_utf8(out).unwrap())
}

#[tokio::test]
async fn serves_https() {
    let pki = Pki::new("plain");
    let settings = TlsSettings {
        cert_file: Some(pki.path("server.pem")),
        key_file: Some(pki.path("server.key")),
        client_ca_file: None,
        require_client_certificate: false,
    };
    let (address, _stop) = start(&settings).await;
    let response = get(address, &connector(&pki, false)).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 200 OK\r\n"), "{response}");
    assert!(response.ends_with(r#"{"pong":true}"#));
}

#[tokio::test]
async fn mutual_tls_requires_a_client_certificate_of_the_authority() {
    let pki = Pki::new("mutual");
    let settings = TlsSettings {
        cert_file: Some(pki.path("server.pem")),
        key_file: Some(pki.path("server.key")),
        client_ca_file: Some(pki.path("ca.pem")),
        require_client_certificate: true,
    };
    let (address, _stop) = start(&settings).await;
    assert!(get(address, &connector(&pki, true)).await.unwrap().starts_with("HTTP/1.1 200 OK\r\n"));
    assert_eq!(get(address, &connector(&pki, false)).await, None, "no answer without a client certificate");
    let stranger = Pki::new("stranger");
    // a client certificate from another authority, with the server's authority trusted by the client
    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from(pki.ca.der.clone())).unwrap();
    let chain = vec![CertificateDer::from(stranger.client.der.clone())];
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(stranger.client.pkcs8.clone()));
    let config = rustls::ClientConfig::builder_with_provider(pso_http::tls::crypto_provider())
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_client_auth_cert(chain, key)
        .unwrap();
    let foreign = TlsConnector::from(Arc::new(config));
    assert_eq!(get(address, &foreign).await, None, "a certificate of another authority is refused");
}

#[test]
fn reports_unusable_files_by_name() {
    let settings = TlsSettings {
        cert_file: Some(PathBuf::from("missing-cert.pem")),
        key_file: Some(PathBuf::from("missing-key.pem")),
        client_ca_file: None,
        require_client_certificate: false,
    };
    let error = pso_http::tls::acceptor(&settings).err().unwrap();
    assert!(error.starts_with("PSO_TLS_CERT_FILE missing-cert.pem"), "{error}");
}
