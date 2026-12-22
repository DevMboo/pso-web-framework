//! [`Sender`]: one-way `POST`s to one fixed URL, for PSO's own exporters (the OTLP collector): the connection, TLS and HTTP/1.1 code
//! of the service client, without its upstream declarations, retries or circuit breaker (an exporter drops a batch it could not send).
//!
//! The collector's URL comes from the configuration (never from a request), so no address policy applies; credentials go in headers,
//! never in the URL. Answers are read within 64 KiB and only their status is used.

use std::path::Path;
use std::time::Duration;

use pso_core::url::Url;

use crate::connect::{ConnectFailure, Destination, Endpoint, IDLE_LIMIT};
use crate::transport::{ExchangeFailure, exchange};
use crate::wire::encode_request;

const MAX_ANSWER_BYTES: usize = 64 * 1024;

/// Why a `POST` did not get a `2xx` answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendFailure {
    /// No connection or no answer within the time limit.
    Timeout,
    /// The host could not be resolved or reached, or the connection broke.
    Unavailable,
    /// The TLS handshake failed (the collector's certificate was not trusted).
    Tls,
    /// The answer does not follow HTTP/1.1, or is larger than 64 KiB.
    Malformed,
    /// The answer's status, not `2xx`.
    Status(u16),
}

impl SendFailure {
    /// A short name for a log line (`timeout`, `status_503`).
    pub fn code(self) -> String {
        match self {
            SendFailure::Timeout => "timeout".to_owned(),
            SendFailure::Unavailable => "unavailable".to_owned(),
            SendFailure::Tls => "tls".to_owned(),
            SendFailure::Malformed => "malformed".to_owned(),
            SendFailure::Status(status) => format!("status_{status}"),
        }
    }
}

/// Sends `POST`s to the paths under one base URL, keeping its connections for the next ones.
#[derive(Debug)]
pub struct Sender {
    endpoint: Endpoint,
    base_path: String,
    headers: Vec<(String, String)>,
}

impl Sender {
    /// A sender to `url` (`http(s)://host[:port][/base]`); `ca_file` is the authority of an `https` URL (default: the system's).
    /// `setting` and `ca_setting` name the variables of the URL and of the authority in messages; `headers` go with every request.
    ///
    /// # Errors
    /// A message when the URL or the authority file cannot be used.
    pub fn new(
        url: &str,
        ca_file: Option<&Path>,
        setting: &str,
        ca_setting: &str,
        headers: Vec<(String, String)>,
    ) -> Result<Sender, String> {
        let parsed = Url::parse(url).map_err(|e| format!("{setting} {e}"))?;
        if parsed.has_credentials || parsed.path_and_query.contains('?') {
            return Err(format!("{setting} must not hold credentials or a query"));
        }
        let endpoint = Endpoint::new(Destination {
            host: &parsed.host,
            port: parsed.effective_port(),
            tls: parsed.scheme == "https",
            ca_file,
            client_identity: None,
            setting,
            address_policy: None,
        })
        .map_err(|e| e.replace(&format!("{setting}_TLS_CA_FILE"), ca_setting))?;
        Ok(Sender { endpoint, base_path: parsed.path_and_query.trim_end_matches('/').to_owned(), headers })
    }

    /// `POST`s `body` to `path` under the base URL within `limit` (connecting included); returns the `2xx` status.
    ///
    /// # Errors
    /// A [`SendFailure`].
    pub async fn post(&self, path: &str, content_type: &str, body: &[u8], limit: Duration) -> Result<u16, SendFailure> {
        tokio::time::timeout(limit, self.send(path, content_type, body, limit)).await.unwrap_or(Err(SendFailure::Timeout))
    }

    async fn send(&self, path: &str, content_type: &str, body: &[u8], limit: Duration) -> Result<u16, SendFailure> {
        let mut headers = self.headers.clone();
        headers.push(("Content-Type".to_owned(), content_type.to_owned()));
        let request = encode_request("POST", &format!("{}{path}", self.base_path), &self.endpoint.authority(), &headers, Some(body));
        if let Some(mut stream) = self.endpoint.take_live(IDLE_LIMIT).await {
            match exchange(&mut stream, &request, false, MAX_ANSWER_BYTES, limit).await {
                // the collector closed the kept connection before reading the request: sent again on a new one
                Err(ExchangeFailure::Write | ExchangeFailure::Broken { silent: true, .. }) => self.endpoint.clear(),
                result => return self.answer(stream, result),
            }
        }
        let mut stream = self.endpoint.connect(limit).await.map_err(|f| match f {
            ConnectFailure::Timeout => SendFailure::Timeout,
            ConnectFailure::Tls => SendFailure::Tls,
            ConnectFailure::Dns | ConnectFailure::Unavailable | ConnectFailure::Blocked => SendFailure::Unavailable,
        })?;
        let result = exchange(&mut stream, &request, false, MAX_ANSWER_BYTES, limit).await;
        self.answer(stream, result)
    }

    fn answer(
        &self,
        stream: pso_http::tls::ClientStream,
        result: Result<crate::transport::Answered, ExchangeFailure>,
    ) -> Result<u16, SendFailure> {
        let answer = result.map_err(|f| match f {
            ExchangeFailure::Timeout { .. } => SendFailure::Timeout,
            ExchangeFailure::Write | ExchangeFailure::Broken { .. } => SendFailure::Unavailable,
            ExchangeFailure::Malformed { .. } | ExchangeFailure::TooLarge { .. } => SendFailure::Malformed,
        })?;
        if answer.reusable {
            self.endpoint.put_idle(stream);
        }
        let status = answer.head.status;
        if (200..300).contains(&status) { Ok(status) } else { Err(SendFailure::Status(status)) }
    }
}
