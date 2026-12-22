//! One request and its answer over a connection, every read bounded in time.

use std::time::Duration;

use pso_http::tls::ClientStream;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::wire::{Head, ResponseParser, WireError};

/// A complete answer.
#[derive(Debug)]
pub(crate) struct Answered {
    pub head: Head,
    pub body: Vec<u8>,
    /// Whether the connection may carry another request.
    pub reusable: bool,
}

/// Why no complete answer was read. `answered`: the response head had arrived.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ExchangeFailure {
    /// The request could not be written.
    Write,
    /// A read did not complete in time.
    Timeout { answered: bool },
    /// The connection ended or broke; `silent`: not one byte of an answer had arrived.
    Broken { answered: bool, silent: bool },
    /// The answer does not follow HTTP/1.1.
    Malformed { answered: bool },
    /// The answer's body is larger than the limit; the status, when the head had arrived.
    TooLarge { status: Option<u16> },
}

impl ExchangeFailure {
    /// Whether the server had answered when the exchange failed.
    pub(crate) fn answered(self) -> bool {
        match self {
            ExchangeFailure::Write => false,
            ExchangeFailure::Timeout { answered } | ExchangeFailure::Broken { answered, .. } | ExchangeFailure::Malformed { answered } => {
                answered
            }
            ExchangeFailure::TooLarge { status } => status.is_some(),
        }
    }
}

/// Writes `request` and reads the answer (`head_request`: a `HEAD` request), the body within `max_body`, each read within `read_timeout`.
pub(crate) async fn exchange(
    stream: &mut ClientStream,
    request: &[u8],
    head_request: bool,
    max_body: usize,
    read_timeout: Duration,
) -> Result<Answered, ExchangeFailure> {
    let written = async {
        stream.write_all(request).await?;
        stream.flush().await
    };
    match tokio::time::timeout(read_timeout, written).await {
        Ok(Ok(())) => {}
        Ok(Err(_)) => return Err(ExchangeFailure::Write),
        Err(_) => return Err(ExchangeFailure::Timeout { answered: false }),
    }
    let mut parser = ResponseParser::new(head_request, max_body);
    let mut chunk = vec![0u8; 16 * 1024];
    let mut received = false;
    let wire = |e: WireError, parser: &ResponseParser| match e {
        WireError::TooLarge => ExchangeFailure::TooLarge { status: parser.head().map(|h| h.status) },
        WireError::Malformed(_) => ExchangeFailure::Malformed { answered: parser.head().is_some() },
    };
    while !parser.is_done() {
        let answered = parser.head().is_some();
        let n = match tokio::time::timeout(read_timeout, stream.read(&mut chunk)).await {
            Err(_) => return Err(ExchangeFailure::Timeout { answered }),
            Ok(Err(_)) => return Err(ExchangeFailure::Broken { answered, silent: !received }),
            Ok(Ok(n)) => n,
        };
        if n == 0 {
            if parser.finish().is_err() {
                return Err(ExchangeFailure::Broken { answered, silent: !received });
            }
            break;
        }
        received = true;
        if let Err(e) = parser.feed(&chunk[..n]) {
            return Err(wire(e, &parser));
        }
    }
    let reusable = parser.reusable();
    let (head, body) = parser.into_parts().ok_or(ExchangeFailure::Malformed { answered: true })?;
    Ok(Answered { head, body, reusable })
}
