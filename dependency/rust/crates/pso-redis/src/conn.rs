//! One connection: TCP or TLS, `AUTH` and `SELECT` at start, then one command at a time, each with a deadline.

use std::path::PathBuf;
use std::time::Duration;

use pso_http::tls::{ClientStream, ConnectError};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::reply::{Limits, Reply, decode, encode_command};
use crate::{RedisError, RedisUrl};

/// How connections are made and how long a command may take.
#[derive(Clone, Debug)]
pub struct Options {
    /// The deadline of the TCP connection, TLS handshake and authentication together.
    pub connect_timeout: Duration,
    /// The deadline of an ordinary command.
    pub command_timeout: Duration,
    /// A private certificate authority for `rediss://` (otherwise `SSL_CERT_FILE` or the system bundle).
    pub ca_file: Option<PathBuf>,
    /// The setting that names `ca_file`, for messages (`PSO_DISPATCH_REDIS_CA_FILE`).
    pub ca_setting: &'static str,
    /// What a reply may hold.
    pub limits: Limits,
    /// `CLIENT SETNAME`, so `CLIENT LIST` shows which service a connection belongs to.
    pub client_name: Option<String>,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            connect_timeout: Duration::from_secs(5),
            command_timeout: Duration::from_secs(5),
            ca_file: None,
            ca_setting: "the Redis CA file",
            limits: Limits::default(),
            client_name: None,
        }
    }
}

/// One connection to Redis.
pub struct Connection {
    stream: ClientStream,
    buf: Vec<u8>,
    broken: bool,
    limits: Limits,
    command_timeout: Duration,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection").field("tls", &self.stream.is_tls()).field("broken", &self.broken).finish_non_exhaustive()
    }
}

fn unavailable(e: &std::io::Error) -> RedisError {
    RedisError::Unavailable(e.kind().to_string())
}

impl Connection {
    /// Connects, authenticates and selects the database, within `options.connect_timeout`.
    ///
    /// # Errors
    /// [`RedisError::Unavailable`], [`RedisError::Tls`], [`RedisError::Auth`] or [`RedisError::Timeout`].
    pub async fn connect(url: &RedisUrl, options: &Options) -> Result<Connection, RedisError> {
        tokio::time::timeout(options.connect_timeout, Connection::open(url, options)).await.map_err(|_| RedisError::Timeout)?
    }

    async fn open(url: &RedisUrl, options: &Options) -> Result<Connection, RedisError> {
        let stream = ClientStream::connect(&url.host, url.port, url.tls, options.ca_file.as_deref(), options.ca_setting).await.map_err(
            |e| match e {
                ConnectError::Unavailable(m) => RedisError::Unavailable(m),
                ConnectError::Tls(m) => RedisError::Tls(m),
            },
        )?;
        let mut connection = Connection {
            stream,
            buf: Vec::with_capacity(16 * 1024),
            broken: false,
            limits: options.limits,
            command_timeout: options.command_timeout,
        };
        if let Some(password) = url.password() {
            let auth = match &url.username {
                Some(user) => connection.roundtrip(&[b"AUTH", user.as_bytes(), password.as_bytes()]).await,
                None => connection.roundtrip(&[b"AUTH", password.as_bytes()]).await,
            };
            match auth {
                Ok(_) => {}
                Err(RedisError::Server(m)) => return Err(RedisError::Auth(m.split_whitespace().next().unwrap_or("ERR").to_owned())),
                Err(e) => return Err(e),
            }
        }
        if url.db != 0 {
            connection.roundtrip(&[b"SELECT", url.db.to_string().as_bytes()]).await?;
        }
        if let Some(name) = &options.client_name {
            // a name is a convenience: an old server or a restricted user may refuse it
            let _ = connection.roundtrip(&[b"CLIENT", b"SETNAME", name.as_bytes()]).await;
        }
        Ok(connection)
    }

    /// Sends a command and reads its reply within the command deadline.
    ///
    /// # Errors
    /// [`RedisError::Server`] when Redis answers with an error (the connection stays usable); anything else leaves the connection
    /// broken.
    pub async fn command(&mut self, args: &[&[u8]]) -> Result<Reply, RedisError> {
        let deadline = self.command_timeout;
        self.command_within(args, deadline).await
    }

    /// [`Connection::command`] with its own deadline (a blocking read waits longer than an ordinary command).
    ///
    /// # Errors
    /// As [`Connection::command`].
    pub async fn command_within(&mut self, args: &[&[u8]], deadline: Duration) -> Result<Reply, RedisError> {
        if self.broken {
            return Err(RedisError::Unavailable("the connection is closed".to_owned()));
        }
        match tokio::time::timeout(deadline, self.roundtrip(args)).await {
            Err(_) => {
                self.broken = true;
                Err(RedisError::Timeout)
            }
            Ok(Err(e)) => {
                if !matches!(e, RedisError::Server(_)) {
                    self.broken = true;
                }
                Err(e)
            }
            Ok(Ok(reply)) => Ok(reply),
        }
    }

    /// Whether the connection can no longer be used (a timeout, a broken stream or a reply that could not be read).
    pub fn is_broken(&self) -> bool {
        self.broken
    }

    async fn roundtrip(&mut self, args: &[&[u8]]) -> Result<Reply, RedisError> {
        let request = encode_command(args);
        self.stream.write_all(&request).await.map_err(|e| unavailable(&e))?;
        self.stream.flush().await.map_err(|e| unavailable(&e))?;
        loop {
            if let Some((reply, used)) = decode(&self.buf, &self.limits)? {
                self.buf.drain(..used);
                return match reply {
                    Reply::Error(message) => Err(RedisError::Server(message)),
                    other => Ok(other),
                };
            }
            self.buf.reserve(16 * 1024);
            let n = self.stream.read_buf(&mut self.buf).await.map_err(|e| unavailable(&e))?;
            if n == 0 {
                return Err(RedisError::Unavailable("the server closed the connection".to_owned()));
            }
        }
    }
}
