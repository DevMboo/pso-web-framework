//! Connections to one destination: TCP, or TLS verified against the destination's authority with, for mutual TLS, this service's
//! client certificate; a few idle connections kept for the next calls.
//!
//! The name is resolved, the address connected and the handshake done within one time limit. A destination with an address policy
//! (the token endpoint) has every resolved address judged before connecting ([`pso_core::address`]): a blocked address is refused
//! unless the https `host:port` was approved, and the connection goes to an address that was judged (no second DNS answer).

use std::net::{IpAddr, SocketAddr};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use pso_core::address::is_blocked;
use pso_http::tls::{ClientStream, crypto_provider, root_store};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName};
use tokio::io::AsyncReadExt;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

/// The most idle connections kept per destination.
const MAX_IDLE: usize = 8;

/// Why a connection could not be made.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ConnectFailure {
    /// Not within the time limit.
    Timeout,
    /// The name could not be resolved.
    Dns,
    /// No address accepted the connection.
    Unavailable,
    /// The handshake failed (the certificate was not trusted, the name did not match, the client certificate was refused).
    Tls,
    /// The address policy refused the destination.
    Blocked,
}

/// How to reach a destination.
pub(crate) struct Destination<'a> {
    /// The host.
    pub host: &'a str,
    /// The port.
    pub port: u16,
    /// Whether the connection is TLS.
    pub tls: bool,
    /// The authority of the destination (`None`: the system's).
    pub ca_file: Option<&'a Path>,
    /// This service's certificate and key, for mutual TLS.
    pub client_identity: Option<(&'a Path, &'a Path)>,
    /// The variable that names the authority and the identity, for messages (`PSO_UPSTREAM_BILLING`).
    pub setting: &'a str,
    /// With an address policy: the approved `host:port` of private destinations.
    pub address_policy: Option<Vec<String>>,
}

struct Idle {
    stream: ClientStream,
    since: Instant,
}

/// A destination and its idle connections.
pub(crate) struct Endpoint {
    host: String,
    port: u16,
    tls: Option<(TlsConnector, ServerName<'static>)>,
    address_policy: Option<Vec<String>>,
    idle: Mutex<Vec<Idle>>,
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Endpoint")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("tls", &self.tls.is_some())
            .finish_non_exhaustive()
    }
}

impl Endpoint {
    /// The endpoint, its TLS configuration read now: a file that cannot be used fails the start, naming the variable.
    pub(crate) fn new(d: Destination<'_>) -> Result<Endpoint, String> {
        let tls = if d.tls {
            let ca_setting = format!("{}_TLS_CA_FILE", d.setting);
            let roots = root_store(d.ca_file, &ca_setting)?;
            let builder = rustls::ClientConfig::builder_with_provider(crypto_provider())
                .with_safe_default_protocol_versions()
                .map_err(|e| format!("TLS: {e}"))?
                .with_root_certificates(roots);
            let mut config = match d.client_identity {
                None => builder.with_no_client_auth(),
                Some((cert_file, key_file)) => {
                    let (cert_var, key_var) = (format!("{}_TLS_CERT_FILE", d.setting), format!("{}_TLS_KEY_FILE", d.setting));
                    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_file_iter(cert_file)
                        .and_then(Iterator::collect)
                        .map_err(|e| format!("{cert_var} {}: {e}", cert_file.display()))?;
                    if certs.is_empty() {
                        return Err(format!("{cert_var} {}: no certificate found", cert_file.display()));
                    }
                    let key = PrivateKeyDer::from_pem_file(key_file).map_err(|e| format!("{key_var} {}: {e}", key_file.display()))?;
                    builder.with_client_auth_cert(certs, key).map_err(|e| format!("{cert_var} / {key_var}: {e}"))?
                }
            };
            config.alpn_protocols = vec![b"http/1.1".to_vec()];
            let name = match d.host.parse::<IpAddr>() {
                Ok(ip) => ServerName::IpAddress(ip.into()),
                Err(_) => {
                    ServerName::try_from(d.host.to_owned()).map_err(|_| format!("{}: the host is not a valid server name", d.setting))?
                }
            };
            Some((TlsConnector::from(Arc::new(config)), name))
        } else {
            None
        };
        Ok(Endpoint { host: d.host.to_owned(), port: d.port, tls, address_policy: d.address_policy, idle: Mutex::new(Vec::new()) })
    }

    /// The `Host` header value.
    pub(crate) fn authority(&self) -> String {
        if self.host.contains(':') { format!("[{}]:{}", self.host, self.port) } else { format!("{}:{}", self.host, self.port) }
    }

    /// A new connection, within `limit`.
    pub(crate) async fn connect(&self, limit: Duration) -> Result<ClientStream, ConnectFailure> {
        tokio::time::timeout(limit, self.open()).await.unwrap_or(Err(ConnectFailure::Timeout))
    }

    async fn open(&self) -> Result<ClientStream, ConnectFailure> {
        let addresses: Vec<SocketAddr> =
            tokio::net::lookup_host((self.host.as_str(), self.port)).await.map_err(|_| ConnectFailure::Dns)?.collect();
        if let Some(approved) = &self.address_policy {
            let bare = format!("{}:{}", self.host.to_ascii_lowercase(), self.port);
            let allowed = self.tls.is_some() && approved.iter().any(|a| a.eq_ignore_ascii_case(&self.authority()) || *a == bare);
            if !allowed && addresses.iter().any(|a| is_blocked(a.ip())) {
                return Err(ConnectFailure::Blocked);
            }
        }
        let mut tcp = None;
        for address in addresses {
            if let Ok(stream) = TcpStream::connect(address).await {
                tcp = Some(stream);
                break;
            }
        }
        let tcp = tcp.ok_or(ConnectFailure::Unavailable)?;
        let _ = tcp.set_nodelay(true);
        match &self.tls {
            None => Ok(ClientStream::Plain(tcp)),
            Some((connector, name)) => {
                let stream = connector.connect(name.clone(), tcp).await.map_err(|_| ConnectFailure::Tls)?;
                Ok(ClientStream::Tls(Box::new(stream)))
            }
        }
    }

    /// The most recent idle connection that has waited no longer than `max_idle` and that the server has not closed.
    pub(crate) async fn take_live(&self, max_idle: Duration) -> Option<ClientStream> {
        while let Some(mut stream) = self.take_idle(max_idle) {
            if still_open(&mut stream).await {
                return Some(stream);
            }
        }
        None
    }

    fn take_idle(&self, max_idle: Duration) -> Option<ClientStream> {
        let mut idle = self.idle.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        idle.retain(|c| c.since.elapsed() <= IDLE_LIMIT);
        let i = idle.iter().rposition(|c| c.since.elapsed() <= max_idle)?;
        Some(idle.remove(i).stream)
    }

    /// Keeps a connection for a later call.
    pub(crate) fn put_idle(&self, stream: ClientStream) {
        let mut idle = self.idle.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if idle.len() == MAX_IDLE {
            idle.remove(0);
        }
        idle.push(Idle { stream, since: Instant::now() });
    }

    /// Drops the idle connections.
    pub(crate) fn clear(&self) {
        self.idle.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
    }
}

/// Whether an idle connection is still open: a read that would wait means the server has neither closed it nor sent anything (a
/// close, a TLS `close_notify` or stray bytes all end its use).
async fn still_open(stream: &mut ClientStream) -> bool {
    let mut probe = [0u8; 1];
    // the read is polled once before the zero time limit is looked at
    tokio::time::timeout(Duration::ZERO, stream.read(&mut probe)).await.is_err()
}

/// How long an idle connection is kept at most (servers close theirs after a few seconds of silence).
pub(crate) const IDLE_LIMIT: Duration = Duration::from_secs(15);
