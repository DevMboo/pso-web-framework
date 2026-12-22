//! RESP2: commands are arrays of bulk strings; replies are simple strings, errors, integers, bulk strings and arrays.

use crate::RedisError;

/// What a reply may hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// The largest bulk string, in bytes.
    pub max_bulk: usize,
    /// The most elements of one array.
    pub max_elements: usize,
    /// The deepest nesting of arrays.
    pub max_depth: usize,
    /// The longest status, error or length line, in bytes.
    pub max_line: usize,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { max_bulk: 16 * 1024 * 1024, max_elements: 1_000_000, max_depth: 16, max_line: 64 * 1024 }
    }
}

/// One reply.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Reply {
    /// `+OK`.
    Status(String),
    /// `-ERR ...` (a command error, kept as a value inside arrays such as a transaction's result).
    Error(String),
    /// `:42`.
    Integer(i64),
    /// `$5 hello`.
    Bulk(Vec<u8>),
    /// `$-1` or `*-1`: no value.
    Nil,
    /// `*2 ...`.
    Array(Vec<Reply>),
}

impl Reply {
    /// The text of a status or of a UTF-8 bulk string.
    pub fn as_text(&self) -> Option<&str> {
        match self {
            Reply::Status(s) => Some(s),
            Reply::Bulk(b) => std::str::from_utf8(b).ok(),
            _ => None,
        }
    }

    /// The bytes of a bulk string.
    pub fn as_bytes(&self) -> Option<&[u8]> {
        match self {
            Reply::Bulk(b) => Some(b),
            _ => None,
        }
    }

    /// An integer, or a bulk string holding one.
    pub fn as_i64(&self) -> Option<i64> {
        match self {
            Reply::Integer(i) => Some(*i),
            Reply::Bulk(_) | Reply::Status(_) => self.as_text()?.parse().ok(),
            _ => None,
        }
    }

    /// The elements of an array (`None` for `Nil` or another kind).
    pub fn as_array(&self) -> Option<&[Reply]> {
        match self {
            Reply::Array(items) => Some(items),
            _ => None,
        }
    }

    /// Whether this is no value.
    pub fn is_nil(&self) -> bool {
        matches!(self, Reply::Nil)
    }
}

/// The bytes of a command.
pub fn encode_command(args: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(16 + args.iter().map(|a| a.len() + 16).sum::<usize>());
    out.push(b'*');
    out.extend_from_slice(args.len().to_string().as_bytes());
    out.extend_from_slice(b"\r\n");
    for arg in args {
        out.push(b'$');
        out.extend_from_slice(arg.len().to_string().as_bytes());
        out.extend_from_slice(b"\r\n");
        out.extend_from_slice(arg);
        out.extend_from_slice(b"\r\n");
    }
    out
}

/// Reads one reply from the start of `buf`: `Ok(None)` while it is incomplete, else the reply and the bytes it used.
///
/// # Errors
/// [`RedisError::Protocol`] for bytes that are not RESP2 or that break `limits`.
pub fn decode(buf: &[u8], limits: &Limits) -> Result<Option<(Reply, usize)>, RedisError> {
    Decoder { buf, limits }.reply(0, 0)
}

struct Decoder<'a> {
    buf: &'a [u8],
    limits: &'a Limits,
}

fn protocol(message: &str) -> RedisError {
    RedisError::Protocol(message.to_owned())
}

impl Decoder<'_> {
    /// The line starting at `at` (without CRLF) and the position after it.
    fn line(&self, at: usize) -> Result<Option<(&[u8], usize)>, RedisError> {
        let window = &self.buf[at.min(self.buf.len())..];
        let searched = &window[..window.len().min(self.limits.max_line + 2)];
        match searched.windows(2).position(|w| w == b"\r\n") {
            Some(end) => Ok(Some((&window[..end], at + end + 2))),
            None if searched.len() >= self.limits.max_line + 2 => Err(protocol("a line is too long")),
            None => Ok(None),
        }
    }

    fn integer(line: &[u8]) -> Result<i64, RedisError> {
        std::str::from_utf8(line).ok().and_then(|s| s.parse().ok()).ok_or_else(|| protocol("an integer is not valid"))
    }

    fn reply(&self, at: usize, depth: usize) -> Result<Option<(Reply, usize)>, RedisError> {
        let Some(&kind) = self.buf.get(at) else {
            return Ok(None);
        };
        let Some((line, next)) = self.line(at + 1)? else {
            return Ok(None);
        };
        match kind {
            b'+' => Ok(Some((Reply::Status(String::from_utf8_lossy(line).into_owned()), next))),
            b'-' => Ok(Some((Reply::Error(String::from_utf8_lossy(line).into_owned()), next))),
            b':' => Ok(Some((Reply::Integer(Self::integer(line)?), next))),
            b'$' => {
                let length = Self::integer(line)?;
                if length == -1 {
                    return Ok(Some((Reply::Nil, next)));
                }
                let length = usize::try_from(length).map_err(|_| protocol("a negative length"))?;
                if length > self.limits.max_bulk {
                    return Err(protocol("a bulk string is larger than allowed"));
                }
                let end = next + length;
                if self.buf.len() < end + 2 {
                    return Ok(None);
                }
                if &self.buf[end..end + 2] != b"\r\n" {
                    return Err(protocol("a bulk string is not terminated"));
                }
                Ok(Some((Reply::Bulk(self.buf[next..end].to_vec()), end + 2)))
            }
            b'*' => {
                let count = Self::integer(line)?;
                if count == -1 {
                    return Ok(Some((Reply::Nil, next)));
                }
                let count = usize::try_from(count).map_err(|_| protocol("a negative length"))?;
                if count > self.limits.max_elements {
                    return Err(protocol("an array has more elements than allowed"));
                }
                if depth >= self.limits.max_depth {
                    return Err(protocol("arrays are nested too deeply"));
                }
                // never trust the announced count for the allocation: an element takes at least three bytes
                let mut items = Vec::with_capacity(count.min((self.buf.len() - next) / 3 + 1));
                let mut position = next;
                for _ in 0..count {
                    let Some((item, after)) = self.reply(position, depth + 1)? else {
                        return Ok(None);
                    };
                    items.push(item);
                    position = after;
                }
                Ok(Some((Reply::Array(items), position)))
            }
            _ => Err(protocol("an unknown reply type")),
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::{Limits, Reply, decode, encode_command};

    fn one(bytes: &[u8]) -> Reply {
        let (reply, used) = decode(bytes, &Limits::default()).unwrap().unwrap();
        assert_eq!(used, bytes.len());
        reply
    }

    #[test]
    fn commands_are_arrays_of_bulk_strings() {
        assert_eq!(encode_command(&[b"SET", b"k", b"v\r\n"]), b"*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$3\r\nv\r\n\r\n");
    }

    #[test]
    fn every_reply_kind_is_read() {
        assert_eq!(one(b"+OK\r\n"), Reply::Status("OK".to_owned()));
        assert_eq!(one(b"-BUSYGROUP exists\r\n"), Reply::Error("BUSYGROUP exists".to_owned()));
        assert_eq!(one(b":-7\r\n"), Reply::Integer(-7));
        assert_eq!(one(b"$5\r\na\r\nbc\r\n"), Reply::Bulk(b"a\r\nbc".to_vec()));
        assert_eq!(one(b"$0\r\n\r\n"), Reply::Bulk(Vec::new()));
        assert_eq!(one(b"$-1\r\n"), Reply::Nil);
        assert_eq!(one(b"*-1\r\n"), Reply::Nil);
        assert_eq!(
            one(b"*2\r\n$1\r\na\r\n*1\r\n:1\r\n"),
            Reply::Array(vec![Reply::Bulk(b"a".to_vec()), Reply::Array(vec![Reply::Integer(1)])])
        );
    }

    #[test]
    fn an_incomplete_reply_waits_for_more_bytes() {
        let full = b"*2\r\n$3\r\nabc\r\n:12\r\n";
        for cut in 0..full.len() {
            assert_eq!(decode(&full[..cut], &Limits::default()).unwrap(), None, "cut at {cut}");
        }
        assert!(decode(full, &Limits::default()).unwrap().is_some());
    }

    #[test]
    fn limits_and_garbage_are_refused() {
        let small = Limits { max_bulk: 4, max_elements: 2, max_depth: 2, max_line: 8 };
        assert!(decode(b"$5\r\nhello\r\n", &small).is_err());
        assert!(decode(b"*3\r\n", &small).is_err());
        assert!(decode(b"*1\r\n*1\r\n*1\r\n:1\r\n", &small).is_err());
        assert!(decode(b"+0123456789\r\n", &small).is_err());
        assert!(decode(b"+0123456789", &small).is_err(), "a line without its end is refused once it is too long");
        assert!(decode(b"?\r\n", &small).is_err());
        assert!(decode(b"$2\r\nabXY", &small).is_err());
        assert!(decode(b":x\r\n", &small).is_err());
        assert!(decode(b"$-2\r\n", &small).is_err());
    }
}
