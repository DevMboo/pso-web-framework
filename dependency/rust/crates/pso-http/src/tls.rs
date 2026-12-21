//! Inbound TLS from `PSO_TLS_*`: the certificate chain and key (PEM), and, for mutual TLS, the authority of accepted client certificates.
//! TLS 1.2 and 1.3 through rustls with the `ring` provider; HTTP/1.1 is announced by ALPN.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use pso_core::config::TlsSettings;
use rustls::RootCertStore;
use rustls::crypto::CryptoProvider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::WebPkiClientVerifier;
use tokio_rustls::TlsAcceptor;

/// The cryptography of every PSO TLS connection, inbound and outbound: rustls with the `ring` provider.
///
/// `ring` has no post-quantum key exchange (ML-KEM), which is why rustls marks it deprecated; the `aws-lc-rs` provider has it but
/// needs a C toolchain (`CMake`, `NASM`) to build. Kept on purpose for the experimental runtime: X25519, P-256 and P-384 over TLS 1.2 and
/// 1.3 remain the safe defaults. Moving to a post-quantum provider is an open item of the runtime plan.
pub fn crypto_provider() -> Arc<CryptoProvider> {
    #[expect(deprecated, reason = "the ring provider is chosen on purpose; see the documentation above")]
    let provider = rustls::crypto::ring::default_provider();
    Arc::new(provider)
}

/// The acceptor of the configured TLS settings.
///
/// # Errors
/// A message naming the file or setting that cannot be used (never its content).
pub fn acceptor(settings: &TlsSettings) -> Result<TlsAcceptor, String> {
    let (Some(cert_file), Some(key_file)) = (&settings.cert_file, &settings.key_file) else {
        return Err("PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together".to_owned());
    };
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_file)
        .and_then(Iterator::collect)
        .map_err(|e| format!("PSO_TLS_CERT_FILE {}: {e}", cert_file.display()))?;
    if certs.is_empty() {
        return Err(format!("PSO_TLS_CERT_FILE {}: no certificate found", cert_file.display()));
    }
    let key = PrivateKeyDer::from_pem_file(key_file).map_err(|e| format!("PSO_TLS_KEY_FILE {}: {e}", key_file.display()))?;
    let provider = crypto_provider();
    let builder = rustls::ServerConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS: {e}"))?;
    let builder = match (&settings.client_ca_file, settings.require_client_certificate) {
        (Some(ca_file), require) => {
            let mut roots = RootCertStore::empty();
            for cert in CertificateDer::pem_file_iter(ca_file).map_err(|e| format!("PSO_TLS_CLIENT_CA_FILE {}: {e}", ca_file.display()))? {
                let cert = cert.map_err(|e| format!("PSO_TLS_CLIENT_CA_FILE {}: {e}", ca_file.display()))?;
                roots.add(cert).map_err(|e| format!("PSO_TLS_CLIENT_CA_FILE {}: {e}", ca_file.display()))?;
            }
            let verifier = WebPkiClientVerifier::builder_with_provider(Arc::new(roots), provider);
            let verifier = if require { verifier } else { verifier.allow_unauthenticated() };
            builder.with_client_cert_verifier(verifier.build().map_err(|e| format!("PSO_TLS_CLIENT_CA_FILE: {e}"))?)
        }
        (None, _) => builder.with_no_client_auth(),
    };
    let mut config = builder.with_single_cert(certs, key).map_err(|e| format!("PSO_TLS_CERT_FILE / PSO_TLS_KEY_FILE: {e}"))?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// Where the system certificate bundle usually is (Debian and Ubuntu, Fedora and RHEL, openSUSE, Alpine and macOS).
const SYSTEM_BUNDLES: [&str; 4] =
    ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem", "/etc/ssl/cert.pem"];

/// The authorities an outbound TLS connection trusts: the configured file alone (`setting` names the variable that holds it), or the
/// system bundle (`SSL_CERT_FILE`, then the usual Linux and macOS locations). Read at start, so a missing file fails the start.
///
/// # Errors
/// A message naming the file that cannot be used, or saying that no bundle was found.
pub fn root_store(ca_file: Option<&Path>, setting: &str) -> Result<RootCertStore, String> {
    let (path, source) = if let Some(path) = ca_file {
        (path.to_path_buf(), setting)
    } else {
        let from_env = std::env::var_os("SSL_CERT_FILE").map(PathBuf::from);
        let found = from_env.or_else(|| SYSTEM_BUNDLES.iter().map(PathBuf::from).find(|p| p.is_file()));
        let path = found
            .ok_or_else(|| format!("no system certificate bundle was found: set SSL_CERT_FILE, or {setting} for a private authority"))?;
        (path, "SSL_CERT_FILE")
    };
    let mut store = RootCertStore::empty();
    let certificates = CertificateDer::pem_file_iter(&path).map_err(|e| format!("{source} {}: {e}", path.display()))?;
    for certificate in certificates {
        let certificate = certificate.map_err(|e| format!("{source} {}: {e}", path.display()))?;
        // a bundle may hold certificates this verifier cannot use (old formats): they are skipped, the others stay trusted
        let _ = store.add(certificate);
    }
    if store.is_empty() {
        return Err(format!("{source} {}: no usable certificate", path.display()));
    }
    Ok(store)
}
