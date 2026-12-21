//! The PostgreSQL frontend/backend protocol, version 3.0, without I/O: messages are written to and read from byte buffers, so every
//! rule here is tested without a server.
//!
//! Only what a PSO service uses is spoken: startup, TLS negotiation, SCRAM authentication, the extended query protocol (one unnamed
//! statement and portal per query, text format) and the simple query protocol (migrations). `COPY` and replication are refused.

use std::fmt;

/// The protocol version 3.0.
const PROTOCOL: i32 = 196_608;
/// The code of the TLS request.
const SSL_REQUEST: i32 = 80_877_103;
/// The largest backend message read (a row of a PSO service is far smaller).
pub const MAX_MESSAGE: usize = 64 * 1024 * 1024;

/// A PostgreSQL type id.
pub type Oid = u32;

/// Why bytes are not a valid message, or a value cannot be sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProtocolError(pub String);

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ProtocolError {}

fn violation(what: &str) -> ProtocolError {
    ProtocolError(format!("protocol violation: {what}"))
}

// ---------------------------------------------------------------- frontend

fn cstr(out: &mut Vec<u8>, text: &str) -> Result<(), ProtocolError> {
    if text.as_bytes().contains(&0) {
        return Err(ProtocolError("a text sent to PostgreSQL cannot contain a NUL character".to_owned()));
    }
    out.extend_from_slice(text.as_bytes());
    out.push(0);
    Ok(())
}

fn len_i32(n: usize) -> Result<i32, ProtocolError> {
    i32::try_from(n).map_err(|_| ProtocolError("a message is too large for PostgreSQL".to_owned()))
}

fn len_i16(n: usize) -> Result<i16, ProtocolError> {
    i16::try_from(n).map_err(|_| ProtocolError("too many parameters for one statement".to_owned()))
}

/// Writes a tagged message: the tag, the length (itself included), then the body.
fn tagged(out: &mut Vec<u8>, tag: u8, body: impl FnOnce(&mut Vec<u8>) -> Result<(), ProtocolError>) -> Result<(), ProtocolError> {
    out.push(tag);
    let at = out.len();
    out.extend_from_slice(&[0; 4]);
    body(out)?;
    let len = len_i32(out.len() - at)?;
    out[at..at + 4].copy_from_slice(&len.to_be_bytes());
    Ok(())
}

/// The startup message with the session parameters.
///
/// # Errors
/// A parameter that contains NUL.
pub fn startup(out: &mut Vec<u8>, params: &[(&str, &str)]) -> Result<(), ProtocolError> {
    let at = out.len();
    out.extend_from_slice(&[0; 4]);
    out.extend_from_slice(&PROTOCOL.to_be_bytes());
    for (name, value) in params {
        cstr(out, name)?;
        cstr(out, value)?;
    }
    out.push(0);
    let len = len_i32(out.len() - at)?;
    out[at..at + 4].copy_from_slice(&len.to_be_bytes());
    Ok(())
}

/// The TLS request sent before the startup message.
pub fn ssl_request() -> [u8; 8] {
    let mut out = [0u8; 8];
    out[..4].copy_from_slice(&8i32.to_be_bytes());
    out[4..].copy_from_slice(&SSL_REQUEST.to_be_bytes());
    out
}

/// The first SASL message: the chosen mechanism and its first data.
///
/// # Errors
/// A mechanism name that contains NUL.
pub fn sasl_initial(out: &mut Vec<u8>, mechanism: &str, data: &[u8]) -> Result<(), ProtocolError> {
    tagged(out, b'p', |b| {
        cstr(b, mechanism)?;
        b.extend_from_slice(&len_i32(data.len())?.to_be_bytes());
        b.extend_from_slice(data);
        Ok(())
    })
}

/// A following SASL message.
///
/// # Errors
/// Data too large for a message.
pub fn sasl_response(out: &mut Vec<u8>, data: &[u8]) -> Result<(), ProtocolError> {
    tagged(out, b'p', |b| {
        b.extend_from_slice(data);
        Ok(())
    })
}

/// A statement with text parameters, run through the extended protocol: `Parse`, `Bind`, `Describe`, `Execute`, `Sync`.
///
/// `params` are the parameter types and their text values (`None` is SQL `NULL`); results come back in text format.
///
/// # Errors
/// SQL or a value with NUL, or more than 32767 parameters.
pub fn extended_query(out: &mut Vec<u8>, sql: &str, params: &[(Oid, Option<String>)]) -> Result<(), ProtocolError> {
    tagged(out, b'P', |b| {
        cstr(b, "")?;
        cstr(b, sql)?;
        b.extend_from_slice(&len_i16(params.len())?.to_be_bytes());
        for (oid, _) in params {
            b.extend_from_slice(&oid.to_be_bytes());
        }
        Ok(())
    })?;
    tagged(out, b'B', |b| {
        cstr(b, "")?;
        cstr(b, "")?;
        b.extend_from_slice(&0i16.to_be_bytes()); // every parameter in text format
        b.extend_from_slice(&len_i16(params.len())?.to_be_bytes());
        for (_, value) in params {
            match value {
                None => b.extend_from_slice(&(-1i32).to_be_bytes()),
                Some(text) => {
                    if text.as_bytes().contains(&0) {
                        return Err(ProtocolError("a value sent to PostgreSQL cannot contain a NUL character".to_owned()));
                    }
                    b.extend_from_slice(&len_i32(text.len())?.to_be_bytes());
                    b.extend_from_slice(text.as_bytes());
                }
            }
        }
        b.extend_from_slice(&0i16.to_be_bytes()); // every result in text format
        Ok(())
    })?;
    tagged(out, b'D', |b| {
        b.push(b'P');
        cstr(b, "")
    })?;
    tagged(out, b'E', |b| {
        cstr(b, "")?;
        b.extend_from_slice(&0i32.to_be_bytes());
        Ok(())
    })?;
    sync(out)
}

/// `Sync`: ends an extended-protocol exchange.
///
/// # Errors
/// Never in practice.
pub fn sync(out: &mut Vec<u8>) -> Result<(), ProtocolError> {
    tagged(out, b'S', |_| Ok(()))
}

/// A simple query (one or more statements, no parameters).
///
/// # Errors
/// SQL with NUL.
pub fn simple_query(out: &mut Vec<u8>, sql: &str) -> Result<(), ProtocolError> {
    tagged(out, b'Q', |b| cstr(b, sql))
}

/// `Terminate`: the polite end of a session.
pub fn terminate() -> [u8; 5] {
    [b'X', 0, 0, 0, 4]
}

// ---------------------------------------------------------------- backend

/// An authentication request of the server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Auth {
    /// Authenticated.
    Ok,
    /// A clear-text password (refused by PSO).
    Cleartext,
    /// An MD5 password (refused by PSO).
    Md5,
    /// SASL, with the mechanisms the server offers.
    Sasl(Vec<String>),
    /// The next SASL challenge.
    SaslContinue(Vec<u8>),
    /// The last SASL message (the server's proof).
    SaslFinal(Vec<u8>),
    /// Kerberos, GSSAPI, SSPI or another method (refused).
    Other(i32),
}

/// A column of a result.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Field {
    /// The column name.
    pub name: String,
    /// The column type.
    pub type_oid: Oid,
}

/// The fields of an error or notice.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ErrorFields {
    /// `ERROR`, `FATAL`, `PANIC` (not localized).
    pub severity: String,
    /// The SQLSTATE code (`23505`).
    pub code: String,
    /// The primary message.
    pub message: String,
    /// The detail (may contain data values: logged, never sent to a client).
    pub detail: Option<String>,
    /// The constraint name.
    pub constraint: Option<String>,
    /// The table name.
    pub table: Option<String>,
    /// The column name.
    pub column: Option<String>,
}

/// A backend message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Backend {
    /// `R`
    Authentication(Auth),
    /// `S`: a run-time parameter.
    ParameterStatus(String, String),
    /// `K`: the key to cancel queries (unused).
    BackendKeyData,
    /// `Z`: ready, with the transaction status (`I` idle, `T` in a transaction, `E` in a failed transaction).
    ReadyForQuery(u8),
    /// `T`
    RowDescription(Vec<Field>),
    /// `D`: the values of a row in text format (`None` is `NULL`).
    DataRow(Vec<Option<String>>),
    /// `C`: the command tag (`INSERT 0 1`).
    CommandComplete(String),
    /// `I`
    EmptyQuery,
    /// `E`
    Error(ErrorFields),
    /// `N`
    Notice(ErrorFields),
    /// `1`, `2`, `3`, `n`, `t`, `s`: acknowledgements of the extended protocol.
    Ack,
    /// `A`: an asynchronous notification (unused).
    Notification,
}

/// Reads one backend message from the start of `buf`: `Ok(None)` when more bytes are needed; otherwise the message and the bytes used.
///
/// # Errors
/// A [`ProtocolError`] for a message that breaks the protocol (the connection must be closed).
pub fn read_message(buf: &[u8]) -> Result<Option<(Backend, usize)>, ProtocolError> {
    if buf.len() < 5 {
        return Ok(None);
    }
    let tag = buf[0];
    let len = i32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]);
    let len = usize::try_from(len).map_err(|_| violation("negative message length"))?;
    if len < 4 {
        return Err(violation("message length below 4"));
    }
    if len > MAX_MESSAGE {
        return Err(ProtocolError(format!("a PostgreSQL message is larger than {} MiB", MAX_MESSAGE / 1024 / 1024)));
    }
    if buf.len() < 1 + len {
        return Ok(None);
    }
    let mut r = Reader { b: &buf[5..=len], at: 0 };
    let message = match tag {
        b'R' => Backend::Authentication(auth(&mut r)?),
        b'S' => Backend::ParameterStatus(r.cstr()?, r.cstr()?),
        b'K' => {
            r.take(8)?;
            Backend::BackendKeyData
        }
        b'Z' => Backend::ReadyForQuery(r.take(1)?[0]),
        b'T' => {
            let count = r.u16()?;
            let mut fields = Vec::with_capacity(usize::from(count));
            for _ in 0..count {
                let name = r.cstr()?;
                r.take(6)?; // table oid, column number
                let type_oid = r.u32()?;
                r.take(8)?; // type size, modifier, format
                fields.push(Field { name, type_oid });
            }
            Backend::RowDescription(fields)
        }
        b'D' => {
            let count = r.u16()?;
            let mut values = Vec::with_capacity(usize::from(count));
            for _ in 0..count {
                let n = r.i32()?;
                if n == -1 {
                    values.push(None);
                } else {
                    let n = usize::try_from(n).map_err(|_| violation("negative value length"))?;
                    let bytes = r.take(n)?;
                    values.push(Some(String::from_utf8(bytes.to_vec()).map_err(|_| violation("a value is not UTF-8"))?));
                }
            }
            Backend::DataRow(values)
        }
        b'C' => Backend::CommandComplete(r.cstr()?),
        b'I' => Backend::EmptyQuery,
        b'E' => Backend::Error(error_fields(&mut r)?),
        b'N' => Backend::Notice(error_fields(&mut r)?),
        b'1' | b'2' | b'3' | b'n' | b's' | b't' => Backend::Ack,
        b'A' => Backend::Notification,
        b'G' | b'H' | b'W' => return Err(ProtocolError("COPY is not supported by the PSO PostgreSQL client".to_owned())),
        other => return Err(violation(&format!("unexpected message type {:?}", char::from(other)))),
    };
    if r.at != r.b.len() {
        return Err(violation("bytes left at the end of a message"));
    }
    Ok(Some((message, 1 + len)))
}

fn auth(r: &mut Reader<'_>) -> Result<Auth, ProtocolError> {
    Ok(match r.i32()? {
        0 => Auth::Ok,
        3 => Auth::Cleartext,
        5 => {
            r.take(4)?;
            Auth::Md5
        }
        10 => {
            let mut mechanisms = Vec::new();
            loop {
                let m = r.cstr()?;
                if m.is_empty() {
                    break;
                }
                mechanisms.push(m);
            }
            Auth::Sasl(mechanisms)
        }
        11 => Auth::SaslContinue(r.rest().to_vec()),
        12 => Auth::SaslFinal(r.rest().to_vec()),
        other => {
            r.rest();
            Auth::Other(other)
        }
    })
}

fn error_fields(r: &mut Reader<'_>) -> Result<ErrorFields, ProtocolError> {
    let mut e = ErrorFields::default();
    loop {
        let kind = r.take(1)?[0];
        if kind == 0 {
            return Ok(e);
        }
        let value = r.cstr()?;
        match kind {
            b'V' => e.severity = value,
            b'S' if e.severity.is_empty() => e.severity = value,
            b'C' => e.code = value,
            b'M' => e.message = value,
            b'D' => e.detail = Some(value),
            b'n' => e.constraint = Some(value),
            b't' => e.table = Some(value),
            b'c' => e.column = Some(value),
            _ => {}
        }
    }
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], ProtocolError> {
        let end =
            self.at.checked_add(n).filter(|e| *e <= self.b.len()).ok_or_else(|| violation("a message is shorter than its content"))?;
        let bytes = &self.b[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    fn rest(&mut self) -> &'a [u8] {
        let bytes = &self.b[self.at..];
        self.at = self.b.len();
        bytes
    }

    fn u16(&mut self) -> Result<u16, ProtocolError> {
        let b = self.take(2)?;
        Ok(u16::from_be_bytes([b[0], b[1]]))
    }

    fn i32(&mut self) -> Result<i32, ProtocolError> {
        let b = self.take(4)?;
        Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn u32(&mut self) -> Result<u32, ProtocolError> {
        let b = self.take(4)?;
        Ok(u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn cstr(&mut self) -> Result<String, ProtocolError> {
        let rest = &self.b[self.at..];
        let end = rest.iter().position(|b| *b == 0).ok_or_else(|| violation("a string without its NUL end"))?;
        let text = std::str::from_utf8(&rest[..end]).map_err(|_| violation("a string is not UTF-8"))?.to_owned();
        self.at += end + 1;
        Ok(text)
    }
}
