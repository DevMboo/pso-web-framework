//! The JWKS endpoint client: one `GET`, under the endpoint policy of the other runtimes.
//!
//! * https, or plain http only on loopback (the configuration enforces it);
//! * the host's addresses are resolved once and judged ([`crate::address`]): a private, link-local, metadata or otherwise blocked
//!   address is refused unless its https `host:port` is approved in `PSO_JWT_JWKS_PRIVATE_HOSTS`; the connection then goes to an address
//!   that was judged, so a second DNS answer cannot redirect it (DNS rebinding);
//! * the certificate is verified against `PSO_JWT_JWKS_CA_FILE` when set, otherwise against the system bundle (`SSL_CERT_FILE`, or the
//!   usual Linux and macOS locations);
//! * no redirects (only `200` is accepted), 5 seconds in all, at most 512 KiB.

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use pso_core::config::JwtSettings;
use pso_core::url::Url;
use pso_http::access::BoxFuture;
use pso_http::body::ChunkedDecoder;
use pso_json::{Limits, Value};
use rustls::pki_types::ServerName;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::address::is_blocked;
use crate::jwks::JwksSource;

/// The largest JWKS document read.
pub const MAX_DOCUMENT_BYTES: usize = 512 * 1024;
/// The time limit of one fetch, connection included.
pub const TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HEAD_BYTES: usize = 16 * 1024;

/// The JWKS endpoint of the configuration.
pub struct HttpsJwks {
    url: Url,
    private_hosts: Vec<String>,
    tls: Option<TlsConnector>,
}

impl std::fmt::Debug for HttpsJwks {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HttpsJwks").field("host", &self.url.host).finish_non_exhaustive()
    }
}

impl HttpsJwks {
    /// The client of the configured endpoint. The trusted authorities are read here, at start, so a missing file fails the start.
    ///
    /// # Errors
    /// A message naming the file that cannot be used.
    pub fn new(settings: &JwtSettings) -> Result<HttpsJwks, String> {
        let tls = if settings.jwks_uri.scheme == "https" {
            let roots = pso_http::tls::root_store(settings.ca_file.as_deref(), "PSO_JWT_JWKS_CA_FILE")?;
            let config = rustls::ClientConfig::builder_with_provider(pso_http::tls::crypto_provider())
                .with_safe_default_protocol_versions()
                .map_err(|e| format!("TLS: {e}"))?
                .with_root_certificates(roots)
                .with_no_client_auth();
            Some(TlsConnector::from(Arc::new(config)))
        } else {
            None
        };
        Ok(HttpsJwks { url: settings.jwks_uri.clone(), private_hosts: settings.private_hosts.clone(), tls })
    }

    async fn get(&self) -> Result<Value, String> {
        let tcp = self.connect().await?;
        let _ = tcp.set_nodelay(true);
        let host = &self.url.host;
        let host_header = match (self.url.port, host.contains(':')) {
            (Some(port), true) => format!("[{host}]:{port}"),
            (Some(port), false) => format!("{host}:{port}"),
            (None, true) => format!("[{host}]"),
            (None, false) => host.clone(),
        };
        let request = format!(
            "GET {} HTTP/1.1\r\nHost: {host_header}\r\nAccept: application/json\r\nUser-Agent: pso-rust\r\nConnection: close\r\n\r\n",
            self.url.path_and_query
        );
        let body = match &self.tls {
            None => exchange(tcp, request.as_bytes()).await?,
            Some(connector) => {
                let name = match host.parse::<IpAddr>() {
                    Ok(ip) => ServerName::IpAddress(ip.into()),
                    Err(_) => ServerName::try_from(host.clone()).map_err(|_| "the JWKS host is not a valid server name".to_owned())?,
                };
                let tls =
                    connector.connect(name, tcp).await.map_err(|e| format!("the TLS handshake with the JWKS endpoint failed: {e}"))?;
                exchange(tls, request.as_bytes()).await?
            }
        };
        pso_json::parse_bytes(&body, Limits::default()).map_err(|e| format!("the JWKS document is not valid JSON: {e}"))
    }

    /// A connection to the first address of the host that answers, after judging all of them.
    async fn connect(&self) -> Result<TcpStream, String> {
        let mut last = None;
        for address in self.vetted_addresses().await? {
            match TcpStream::connect(address).await {
                Ok(tcp) => return Ok(tcp),
                Err(e) => last = Some(e.kind()),
            }
        }
        Err(last.map_or_else(
            || format!("the JWKS host {} has no address", self.url.host),
            |kind| format!("cannot connect to the JWKS endpoint: {kind}"),
        ))
    }

    /// Every address of the host, judged together.
    async fn vetted_addresses(&self) -> Result<Vec<SocketAddr>, String> {
        let port = self.url.effective_port();
        let addresses: Vec<SocketAddr> = tokio::net::lookup_host((self.url.host.as_str(), port))
            .await
            .map_err(|_| format!("the JWKS host {} could not be resolved", self.url.host))?
            .collect();
        let approved = self.url.scheme == "https" && self.private_hosts.contains(&format!("{}:{port}", self.url.host));
        if !approved && addresses.iter().any(|a| is_blocked(a.ip())) {
            return Err(
                "the JWKS request was refused: the JWKS host is, or resolves to, a private, link-local, metadata or otherwise blocked \
                 address (an identity provider on a private network must be approved explicitly: PSO_JWT_JWKS_PRIVATE_HOSTS = host:port \
                 of the JWKS URI)"
                    .to_owned(),
            );
        }
        Ok(addresses)
    }
}

impl JwksSource for HttpsJwks {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(
            async move { tokio::time::timeout(TIMEOUT, self.get()).await.unwrap_or_else(|_| Err("the JWKS request timed out".to_owned())) },
        )
    }
}

/// Sends the request and reads one response: status `200` only, the body within the limit.
async fn exchange<IO: AsyncRead + AsyncWrite + Unpin>(mut io: IO, request: &[u8]) -> Result<Vec<u8>, String> {
    io.write_all(request).await.map_err(|e| format!("the JWKS request failed: {}", e.kind()))?;
    io.flush().await.map_err(|e| format!("the JWKS request failed: {}", e.kind()))?;
    let mut buf = Vec::new();
    let mut chunk = vec![0u8; 16 * 1024];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i + 4;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err("the JWKS response head is too large".to_owned());
        }
        let n = io.read(&mut chunk).await.map_err(|e| format!("the JWKS response failed: {}", e.kind()))?;
        if n == 0 {
            return Err("the JWKS endpoint closed the connection without answering".to_owned());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = std::str::from_utf8(&buf[..head_end]).map_err(|_| "the JWKS response head is not text".to_owned())?;
    let framing = response_framing(head)?;
    let mut rest = buf[head_end..].to_vec();
    match framing {
        Framing::Length(n) => {
            if n > MAX_DOCUMENT_BYTES {
                return Err("the JWKS document is unreasonably large".to_owned());
            }
            while rest.len() < n {
                if read_more(&mut io, &mut rest, &mut chunk).await? == 0 {
                    return Err("the JWKS document was cut short".to_owned());
                }
            }
            rest.truncate(n);
            Ok(rest)
        }
        Framing::Chunked => {
            let mut decoder = ChunkedDecoder::new(MAX_DOCUMENT_BYTES as u64);
            let mut body = Vec::new();
            loop {
                let used = decoder.feed(&rest, &mut body).map_err(|_| "the JWKS document is malformed or unreasonably large".to_owned())?;
                rest.drain(..used);
                if decoder.is_done() {
                    return Ok(body);
                }
                if read_more(&mut io, &mut rest, &mut chunk).await? == 0 {
                    return Err("the JWKS document was cut short".to_owned());
                }
            }
        }
        Framing::UntilClose => loop {
            if rest.len() > MAX_DOCUMENT_BYTES {
                return Err("the JWKS document is unreasonably large".to_owned());
            }
            if read_more(&mut io, &mut rest, &mut chunk).await? == 0 {
                return Ok(rest);
            }
        },
    }
}

/// Reads what is available into `rest`; `0` at the end of the stream.
async fn read_more<IO: AsyncRead + Unpin>(io: &mut IO, rest: &mut Vec<u8>, chunk: &mut [u8]) -> Result<usize, String> {
    let n = io.read(chunk).await.map_err(|e| format!("the JWKS response failed: {}", e.kind()))?;
    rest.extend_from_slice(&chunk[..n]);
    Ok(n)
}

#[derive(Debug, PartialEq, Eq)]
enum Framing {
    Length(usize),
    Chunked,
    UntilClose,
}

/// The status must be `200`; the body framing comes from the head (a response with both or two lengths is refused).
fn response_framing(head: &str) -> Result<Framing, String> {
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .strip_prefix("HTTP/1.1 ")
        .or_else(|| status_line.strip_prefix("HTTP/1.0 "))
        .and_then(|rest| rest.get(..3))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| "the JWKS endpoint did not answer HTTP".to_owned())?;
    if status != 200 {
        return Err(format!("JWKS answered HTTP {status}"));
    }
    let (mut length, mut chunked) = (None, false);
    for line in lines.filter(|l| !l.is_empty()) {
        let (name, value) = line.split_once(':').ok_or_else(|| "the JWKS response head is malformed".to_owned())?;
        let value = value.trim();
        if name.eq_ignore_ascii_case("content-length") {
            let n = value.parse::<usize>().map_err(|_| "the JWKS response length is malformed".to_owned())?;
            if length.is_some_and(|l| l != n) {
                return Err("the JWKS response has two lengths".to_owned());
            }
            length = Some(n);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if !value.eq_ignore_ascii_case("chunked") {
                return Err("the JWKS response uses a transfer coding other than chunked".to_owned());
            }
            chunked = true;
        }
    }
    match (length, chunked) {
        (Some(_), true) => Err("the JWKS response has both a length and chunked framing".to_owned()),
        (Some(n), false) => Ok(Framing::Length(n)),
        (None, true) => Ok(Framing::Chunked),
        (None, false) => Ok(Framing::UntilClose),
    }
}

#[cfg(test)]
mod tests {
    use super::{Framing, response_framing};

    #[test]
    fn reads_the_response_framing() {
        assert_eq!(response_framing("HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n"), Ok(Framing::Length(12)));
        assert_eq!(response_framing("HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\n\r\n"), Ok(Framing::Chunked));
        assert_eq!(response_framing("HTTP/1.0 200 OK\r\n\r\n"), Ok(Framing::UntilClose));
        assert_eq!(
            response_framing("HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/\r\n\r\n"),
            Err("JWKS answered HTTP 302".to_owned())
        );
        assert!(response_framing("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n").is_err());
        assert!(response_framing("HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n").is_err());
        assert!(response_framing("SSH-2.0-OpenSSH\r\n\r\n").is_err());
    }
}
