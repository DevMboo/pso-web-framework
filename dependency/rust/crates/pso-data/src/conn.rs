//! One PostgreSQL session: TLS as `PSO_DB_SSLMODE` says, SCRAM-SHA-256 authentication, then statements.
//!
//! * `disable`: no TLS. `prefer`: TLS when the server offers it, plain otherwise. `require`: TLS always, the certificate not checked
//!   (libpq semantics: protects against listening, not against a server in the middle). `verify-ca`: the certificate must chain to a
//!   trusted authority. `verify-full`: and must name the host. The authorities are `PGSSLROOTCERT` (as for libpq) or the system bundle.
//! * After asking for TLS exactly one byte is read, so nothing the network sent in clear can be taken into the encrypted session.
//! * Only SCRAM-SHA-256 is accepted (clear-text and MD5 passwords are refused), and once SCRAM started the server must prove it knows
//!   the password before the session is accepted.
//! * Statements run through the extended protocol with typed parameters. A connection whose protocol state is uncertain (I/O error,
//!   protocol violation, time limit) is marked broken and never reused.

use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use pso_core::config::{DatabaseSettings, Secret, SslMode};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{CertificateError, DigitallySignedStruct, SignatureScheme};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::client::TlsStream;

use crate::error::DataError;
use crate::row::Row;
use crate::scram::{MECHANISM, Scram};
use crate::types::ToSql;
use crate::wire::{self, Auth, Backend, Field};

/// How to open sessions: built once (TLS authorities are read here, so a missing file fails the start).
pub struct ConnectOptions {
    host: String,
    port: u16,
    database: String,
    user: String,
    password: Secret,
    ssl_mode: SslMode,
    application_name: String,
    tls: Option<TlsConnector>,
    /// The time limit to open a session (connection, TLS and authentication).
    pub connect_timeout: Duration,
}

impl std::fmt::Debug for ConnectOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectOptions")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("database", &self.database)
            .field("user", &self.user)
            .field("ssl_mode", &self.ssl_mode)
            .finish_non_exhaustive()
    }
}

impl ConnectOptions {
    /// The options of the configuration; `PGSSLROOTCERT` names the trusted authority of `verify-ca` and `verify-full`.
    ///
    /// # Errors
    /// A message when the trusted authorities cannot be read.
    pub fn new(settings: &DatabaseSettings, application_name: &str) -> Result<ConnectOptions, DataError> {
        let root_cert = std::env::var_os("PGSSLROOTCERT").map(PathBuf::from);
        ConnectOptions::with_root_cert(settings, application_name, root_cert.as_deref())
    }

    /// The options with an explicit trusted authority (tests, or a service that keeps it elsewhere).
    ///
    /// # Errors
    /// A message when the trusted authorities cannot be read.
    pub fn with_root_cert(
        settings: &DatabaseSettings,
        application_name: &str,
        root_cert: Option<&Path>,
    ) -> Result<ConnectOptions, DataError> {
        let tls = tls_connector(settings.ssl_mode, root_cert)?;
        Ok(ConnectOptions {
            host: settings.host.clone(),
            port: settings.port,
            database: settings.name.clone(),
            user: settings.user.clone(),
            password: settings.password.clone(),
            ssl_mode: settings.ssl_mode,
            application_name: application_name.to_owned(),
            tls,
            connect_timeout: Duration::from_secs(10),
        })
    }
}

fn tls_connector(mode: SslMode, root_cert: Option<&Path>) -> Result<Option<TlsConnector>, DataError> {
    let provider = pso_http::tls::crypto_provider();
    let builder = rustls::ClientConfig::builder_with_provider(Arc::clone(&provider))
        .with_safe_default_protocol_versions()
        .map_err(|e| DataError::Tls(e.to_string()))?;
    let config = match mode {
        SslMode::Disable => return Ok(None),
        SslMode::Prefer | SslMode::Require => {
            builder.dangerous().with_custom_certificate_verifier(Arc::new(AnyCertificate(provider))).with_no_client_auth()
        }
        SslMode::VerifyCa | SslMode::VerifyFull => {
            let roots = pso_http::tls::root_store(root_cert, "PGSSLROOTCERT").map_err(DataError::Tls)?;
            let webpki = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider)
                .build()
                .map_err(|e| DataError::Tls(e.to_string()))?;
            if mode == SslMode::VerifyCa {
                builder.dangerous().with_custom_certificate_verifier(Arc::new(AnyName(webpki))).with_no_client_auth()
            } else {
                builder.with_webpki_verifier(webpki).with_no_client_auth()
            }
        }
    };
    Ok(Some(TlsConnector::from(Arc::new(config))))
}

/// `require` and `prefer`: the certificate is not checked; the handshake signatures still are.
#[derive(Debug)]
struct AnyCertificate(Arc<CryptoProvider>);

impl ServerCertVerifier for AnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.signature_verification_algorithms.supported_schemes()
    }
}

/// `verify-ca`: the full chain check of `verify-full`, except that the certificate may name another host.
#[derive(Debug)]
struct AnyName(Arc<WebPkiServerVerifier>);

impl ServerCertVerifier for AnyName {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        // the chain is verified before the name: a name error means the chain is trusted
        match self.0.verify_server_cert(end_entity, intermediates, server_name, ocsp, now) {
            Err(rustls::Error::InvalidCertificate(CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. })) => {
                Ok(ServerCertVerified::assertion())
            }
            other => other,
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.0.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.0.supported_verify_schemes()
    }
}

enum Stream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl AsyncRead for Stream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(s) => Pin::new(s).poll_read(cx, buf),
            Stream::Tls(s) => Pin::new(s.as_mut()).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Stream::Plain(s) => Pin::new(s).poll_write(cx, buf),
            Stream::Tls(s) => Pin::new(s.as_mut()).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(s) => Pin::new(s).poll_flush(cx),
            Stream::Tls(s) => Pin::new(s.as_mut()).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match self.get_mut() {
            Stream::Plain(s) => Pin::new(s).poll_shutdown(cx),
            Stream::Tls(s) => Pin::new(s.as_mut()).poll_shutdown(cx),
        }
    }
}

fn unavailable(e: &std::io::Error) -> DataError {
    DataError::Unavailable(e.kind().to_string())
}

/// One session.
pub struct Connection {
    stream: Stream,
    buf: Vec<u8>,
    broken: bool,
    needs_rollback: bool,
    encrypted: bool,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection").field("broken", &self.broken).field("encrypted", &self.encrypted).finish_non_exhaustive()
    }
}

impl Connection {
    /// Opens a session.
    ///
    /// # Errors
    /// [`DataError::Unavailable`], [`DataError::Tls`], [`DataError::Auth`] or the server's refusal.
    pub async fn connect(options: &ConnectOptions) -> Result<Connection, DataError> {
        tokio::time::timeout(options.connect_timeout, Connection::open(options))
            .await
            .unwrap_or_else(|_| Err(DataError::Unavailable("the connection timed out".to_owned())))
    }

    async fn open(options: &ConnectOptions) -> Result<Connection, DataError> {
        let mut last = None;
        let addresses = tokio::net::lookup_host((options.host.as_str(), options.port))
            .await
            .map_err(|_| DataError::Unavailable(format!("the host {} could not be resolved", options.host)))?;
        let mut tcp = None;
        for address in addresses {
            match TcpStream::connect(address).await {
                Ok(s) => {
                    tcp = Some(s);
                    break;
                }
                Err(e) => last = Some(e),
            }
        }
        let mut tcp =
            tcp.ok_or_else(|| last.map_or_else(|| DataError::Unavailable("the host has no address".to_owned()), |e| unavailable(&e)))?;
        let _ = tcp.set_nodelay(true);
        let stream = match &options.tls {
            None => Stream::Plain(tcp),
            Some(connector) => {
                tcp.write_all(&wire::ssl_request()).await.map_err(|e| unavailable(&e))?;
                let mut answer = [0u8; 1];
                tcp.read_exact(&mut answer).await.map_err(|e| unavailable(&e))?;
                match answer[0] {
                    b'S' => {
                        let name = match options.host.parse::<IpAddr>() {
                            Ok(ip) => ServerName::IpAddress(ip.into()),
                            Err(_) => ServerName::try_from(options.host.clone())
                                .map_err(|_| DataError::Tls("the host is not a valid server name".to_owned()))?,
                        };
                        let tls = connector.connect(name, tcp).await.map_err(|e| DataError::Tls(format!("the handshake failed: {e}")))?;
                        Stream::Tls(Box::new(tls))
                    }
                    b'N' if options.ssl_mode == SslMode::Prefer => Stream::Plain(tcp),
                    b'N' => return Err(DataError::Tls("the server does not offer TLS, which PSO_DB_SSLMODE requires".to_owned())),
                    _ => return Err(DataError::Protocol("unexpected answer to the TLS request".to_owned())),
                }
            }
        };
        let encrypted = matches!(stream, Stream::Tls(_));
        let mut connection = Connection { stream, buf: Vec::with_capacity(8 * 1024), broken: false, needs_rollback: false, encrypted };
        connection.startup(options).await?;
        Ok(connection)
    }

    async fn startup(&mut self, options: &ConnectOptions) -> Result<(), DataError> {
        let mut out = Vec::new();
        wire::startup(
            &mut out,
            &[
                ("user", &options.user),
                ("database", &options.database),
                ("application_name", &options.application_name),
                ("client_encoding", "UTF8"),
                ("DateStyle", "ISO, YMD"),
                ("TimeZone", "UTC"),
            ],
        )?;
        self.send(&out).await?;
        let mut scram: Option<Scram> = None;
        let mut server_proven = false;
        loop {
            match self.recv().await? {
                Backend::Authentication(Auth::Ok) => {
                    if scram.is_some() && !server_proven {
                        return Err(DataError::Auth("the server skipped its SCRAM proof".to_owned()));
                    }
                    break;
                }
                Backend::Authentication(Auth::Sasl(mechanisms)) if scram.is_none() => {
                    if !mechanisms.iter().any(|m| m == MECHANISM) {
                        return Err(DataError::Auth(format!("the server offers {}, not {MECHANISM}", mechanisms.join(", "))));
                    }
                    let exchange = Scram::random().map_err(|e| DataError::Auth(e.0))?;
                    let mut out = Vec::new();
                    wire::sasl_initial(&mut out, MECHANISM, exchange.client_first().as_bytes())?;
                    self.send(&out).await?;
                    scram = Some(exchange);
                }
                Backend::Authentication(Auth::SaslContinue(challenge)) => {
                    let exchange =
                        scram.as_mut().ok_or_else(|| DataError::Protocol("a SCRAM challenge before SCRAM started".to_owned()))?;
                    let answer = exchange.client_final(&challenge, options.password.expose()).map_err(|e| DataError::Auth(e.0))?;
                    let mut out = Vec::new();
                    wire::sasl_response(&mut out, answer.as_bytes())?;
                    self.send(&out).await?;
                }
                Backend::Authentication(Auth::SaslFinal(proof)) => {
                    let exchange = scram.as_ref().ok_or_else(|| DataError::Protocol("a SCRAM proof before SCRAM started".to_owned()))?;
                    exchange.verify_server(&proof).map_err(|e| DataError::Auth(e.0))?;
                    server_proven = true;
                }
                Backend::Authentication(Auth::Cleartext | Auth::Md5) => {
                    return Err(DataError::Auth(
                        "the server asked for a clear-text or MD5 password; PSO requires SCRAM-SHA-256 (password_encryption = scram-sha-256)"
                            .to_owned(),
                    ));
                }
                Backend::Authentication(other) => {
                    return Err(DataError::Auth(format!("the server asked for an authentication method PSO does not use ({other:?})")));
                }
                Backend::Error(e) => {
                    return Err(if e.code.starts_with("28") { DataError::Auth(e.message) } else { DataError::Database(Box::new(e)) });
                }
                Backend::Notice(_) | Backend::ParameterStatus(..) => {}
                other => return Err(DataError::Protocol(format!("unexpected message during authentication: {other:?}"))),
            }
        }
        loop {
            match self.recv().await? {
                Backend::ReadyForQuery(_) => return Ok(()),
                Backend::ParameterStatus(..) | Backend::BackendKeyData | Backend::Notice(_) => {}
                Backend::Error(e) => return Err(DataError::Database(Box::new(e))),
                other => return Err(DataError::Protocol(format!("unexpected message after authentication: {other:?}"))),
            }
        }
    }

    /// Whether the session runs over TLS.
    pub fn is_encrypted(&self) -> bool {
        self.encrypted
    }

    /// Whether the session can no longer be used (it is then discarded, never returned to a pool).
    pub fn is_broken(&self) -> bool {
        self.broken
    }

    async fn send(&mut self, bytes: &[u8]) -> Result<(), DataError> {
        if let Err(e) = self.stream.write_all(bytes).await {
            self.broken = true;
            return Err(unavailable(&e));
        }
        if let Err(e) = self.stream.flush().await {
            self.broken = true;
            return Err(unavailable(&e));
        }
        Ok(())
    }

    async fn recv(&mut self) -> Result<Backend, DataError> {
        loop {
            match wire::read_message(&self.buf) {
                Ok(Some((message, used))) => {
                    self.buf.drain(..used);
                    return Ok(message);
                }
                Ok(None) => {}
                Err(e) => {
                    self.broken = true;
                    return Err(e.into());
                }
            }
            self.buf.reserve(16 * 1024);
            match self.stream.read_buf(&mut self.buf).await {
                Ok(0) => {
                    self.broken = true;
                    return Err(DataError::Unavailable("the server closed the connection".to_owned()));
                }
                Ok(_) => {}
                Err(e) => {
                    self.broken = true;
                    return Err(unavailable(&e));
                }
            }
        }
    }

    /// Ends a transaction a dropped [`Transaction`] left open.
    async fn settle(&mut self) -> Result<(), DataError> {
        if self.broken {
            return Err(DataError::Unavailable("the connection is broken".to_owned()));
        }
        if self.needs_rollback {
            self.needs_rollback = false;
            self.simple("ROLLBACK").await?;
        }
        Ok(())
    }

    /// Runs a statement and returns its rows.
    ///
    /// # Errors
    /// The server's refusal, or a broken connection.
    pub async fn query(&mut self, sql: &str, params: &[&dyn ToSql]) -> Result<Vec<Row>, DataError> {
        self.settle().await?;
        self.extended(sql, params).await.map(|(rows, _)| rows)
    }

    /// Runs a statement and returns how many rows it changed.
    ///
    /// # Errors
    /// The server's refusal, or a broken connection.
    pub async fn execute(&mut self, sql: &str, params: &[&dyn ToSql]) -> Result<u64, DataError> {
        self.settle().await?;
        self.extended(sql, params).await.map(|(_, count)| count)
    }

    /// Runs a statement that must return exactly one row.
    ///
    /// # Errors
    /// [`DataError::NoRows`], [`DataError::TooManyRows`], the server's refusal, or a broken connection.
    pub async fn query_one(&mut self, sql: &str, params: &[&dyn ToSql]) -> Result<Row, DataError> {
        self.query_opt(sql, params).await?.ok_or(DataError::NoRows)
    }

    /// Runs a statement that returns at most one row.
    ///
    /// # Errors
    /// [`DataError::TooManyRows`], the server's refusal, or a broken connection.
    pub async fn query_opt(&mut self, sql: &str, params: &[&dyn ToSql]) -> Result<Option<Row>, DataError> {
        let mut rows = self.query(sql, params).await?;
        if rows.len() > 1 {
            return Err(DataError::TooManyRows);
        }
        Ok(rows.pop())
    }

    /// Runs one or more statements without parameters (migrations, `SET`).
    ///
    /// # Errors
    /// The server's refusal, or a broken connection.
    pub async fn batch(&mut self, sql: &str) -> Result<(), DataError> {
        self.settle().await?;
        self.simple(sql).await
    }

    /// Starts a transaction; it is rolled back unless [`Transaction::commit`] is called.
    ///
    /// # Errors
    /// The server's refusal, or a broken connection.
    pub async fn transaction(&mut self) -> Result<Transaction<'_>, DataError> {
        self.batch("BEGIN").await?;
        Ok(Transaction { connection: self, finished: false })
    }

    /// Ends the session politely.
    pub async fn close(mut self) {
        let _ = self.stream.write_all(&wire::terminate()).await;
        let _ = self.stream.shutdown().await;
    }

    async fn extended(&mut self, sql: &str, params: &[&dyn ToSql]) -> Result<(Vec<Row>, u64), DataError> {
        let values: Vec<(wire::Oid, Option<String>)> = params.iter().map(|p| (p.type_oid(), p.to_sql())).collect();
        let mut out = Vec::new();
        wire::extended_query(&mut out, sql, &values)?;
        self.send(&out).await?;
        let mut fields: Arc<Vec<Field>> = Arc::new(Vec::new());
        let mut rows = Vec::new();
        let mut count = 0;
        let mut failure = None;
        loop {
            match self.recv().await? {
                Backend::RowDescription(f) => fields = Arc::new(f),
                Backend::DataRow(values) => {
                    if values.len() != fields.len() {
                        self.broken = true;
                        return Err(DataError::Protocol("a row does not match its description".to_owned()));
                    }
                    rows.push(Row::new(Arc::clone(&fields), values));
                }
                Backend::CommandComplete(tag) => count = affected(&tag),
                Backend::Error(e) => failure = Some(DataError::Database(Box::new(e))),
                Backend::ReadyForQuery(_) => break,
                Backend::Ack | Backend::EmptyQuery | Backend::Notice(_) | Backend::ParameterStatus(..) | Backend::Notification => {}
                other => {
                    self.broken = true;
                    return Err(DataError::Protocol(format!("unexpected message during a statement: {other:?}")));
                }
            }
        }
        match failure {
            Some(e) => Err(e),
            None => Ok((rows, count)),
        }
    }

    async fn simple(&mut self, sql: &str) -> Result<(), DataError> {
        let mut out = Vec::new();
        wire::simple_query(&mut out, sql)?;
        self.send(&out).await?;
        let mut failure = None;
        loop {
            match self.recv().await? {
                Backend::Error(e) => failure = Some(DataError::Database(Box::new(e))),
                Backend::ReadyForQuery(_) => break,
                Backend::RowDescription(_)
                | Backend::DataRow(_)
                | Backend::CommandComplete(_)
                | Backend::EmptyQuery
                | Backend::Notice(_)
                | Backend::ParameterStatus(..)
                | Backend::Notification => {}
                other => {
                    self.broken = true;
                    return Err(DataError::Protocol(format!("unexpected message during a batch: {other:?}")));
                }
            }
        }
        failure.map_or(Ok(()), Err)
    }
}

/// The rows a command changed, from its tag (`INSERT 0 3`, `UPDATE 2`, `DELETE 1`, `SELECT 5`).
fn affected(tag: &str) -> u64 {
    tag.rsplit(' ').next().and_then(|n| n.parse().ok()).unwrap_or(0)
}

/// An open transaction: rolled back when dropped without [`Transaction::commit`] (the rollback runs before the next use of the
/// connection).
pub struct Transaction<'a> {
    connection: &'a mut Connection,
    finished: bool,
}

impl std::fmt::Debug for Transaction<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Transaction").field("finished", &self.finished).finish_non_exhaustive()
    }
}

impl Transaction<'_> {
    /// Makes the changes permanent.
    ///
    /// # Errors
    /// The server's refusal (a deferred constraint, a serialization failure), or a broken connection.
    pub async fn commit(mut self) -> Result<(), DataError> {
        self.finished = true;
        self.connection.simple("COMMIT").await
    }

    /// Discards the changes.
    ///
    /// # Errors
    /// A broken connection.
    pub async fn rollback(mut self) -> Result<(), DataError> {
        self.finished = true;
        self.connection.simple("ROLLBACK").await
    }
}

impl std::ops::Deref for Transaction<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.connection
    }
}

impl std::ops::DerefMut for Transaction<'_> {
    fn deref_mut(&mut self) -> &mut Connection {
        self.connection
    }
}

impl Drop for Transaction<'_> {
    fn drop(&mut self) {
        if !self.finished {
            self.connection.needs_rollback = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::affected;

    #[test]
    fn reads_command_tags() {
        assert_eq!(affected("INSERT 0 3"), 3);
        assert_eq!(affected("UPDATE 2"), 2);
        assert_eq!(affected("CREATE TABLE"), 0);
    }
}
