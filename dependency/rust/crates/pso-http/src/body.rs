//! The chunked transfer coding, decoded from bytes without I/O, with a limit on the decoded size.
//!
//! The size line is `HEX[;extension]CRLF` with no white space; trailer fields are read and dropped. A bare LF, a size that is not
//! hexadecimal or overflows, or data longer than the limit ends the request.

/// Why a body is refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BodyError {
    /// 400: the coding is malformed.
    Malformed(&'static str),
    /// 413: the body is larger than the limit.
    TooLarge,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Size,
    Data(u64),
    DataEnd,
    Trailer,
    Done,
}

/// Decodes a chunked body as its bytes arrive.
#[derive(Debug)]
pub struct ChunkedDecoder {
    state: State,
    line: Vec<u8>,
    max_body: u64,
    received: u64,
    trailer_bytes: usize,
}

const MAX_SIZE_LINE: usize = 1024;
const MAX_TRAILER: usize = 8 * 1024;

impl ChunkedDecoder {
    /// A decoder that refuses more than `max_body` decoded bytes.
    pub fn new(max_body: u64) -> ChunkedDecoder {
        ChunkedDecoder { state: State::Size, line: Vec::new(), max_body, received: 0, trailer_bytes: 0 }
    }

    /// Whether the last chunk and the trailer have been read.
    pub fn is_done(&self) -> bool {
        self.state == State::Done
    }

    /// Decodes from `input`, appending the data to `out`. Returns how many bytes of `input` were used: when the body is complete, the
    /// rest belongs to the next request.
    ///
    /// # Errors
    /// A [`BodyError`] when the coding is malformed or the body is too large.
    pub fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<usize, BodyError> {
        let mut pos = 0;
        while pos < input.len() && self.state != State::Done {
            match self.state {
                State::Size => {
                    pos += self.read_line(&input[pos..], MAX_SIZE_LINE)?;
                    if let Some(line) = self.take_line() {
                        let size = chunk_size(&line)?;
                        if self.received.saturating_add(size) > self.max_body {
                            return Err(BodyError::TooLarge);
                        }
                        self.state = if size == 0 { State::Trailer } else { State::Data(size) };
                    }
                }
                State::Data(remaining) => {
                    let available = u64::try_from(input.len() - pos).unwrap_or(u64::MAX);
                    let take = remaining.min(available);
                    let take_usize = usize::try_from(take).unwrap_or(usize::MAX);
                    out.extend_from_slice(&input[pos..pos + take_usize]);
                    pos += take_usize;
                    self.received += take;
                    self.state = if take == remaining { State::DataEnd } else { State::Data(remaining - take) };
                }
                State::DataEnd => {
                    pos += self.read_line(&input[pos..], 2)?;
                    if let Some(line) = self.take_line() {
                        if !line.is_empty() {
                            return Err(BodyError::Malformed("chunk data is not followed by CRLF"));
                        }
                        self.state = State::Size;
                    }
                }
                State::Trailer => {
                    let used = self.read_line(&input[pos..], MAX_TRAILER)?;
                    self.trailer_bytes += used;
                    if self.trailer_bytes > MAX_TRAILER {
                        return Err(BodyError::Malformed("the trailer section is too large"));
                    }
                    pos += used;
                    if let Some(line) = self.take_line() {
                        if line.is_empty() {
                            self.state = State::Done;
                        } else if line.first().is_some_and(|&b| b == b' ' || b == b'\t') || !line.contains(&b':') {
                            return Err(BodyError::Malformed("a trailer line is not a header field"));
                        }
                    }
                }
                State::Done => {}
            }
        }
        Ok(pos)
    }

    /// Accumulates bytes of the current line; a complete line (ending in CRLF) is left in `self.line` with its CRLF.
    fn read_line(&mut self, input: &[u8], max: usize) -> Result<usize, BodyError> {
        for (i, &b) in input.iter().enumerate() {
            if b == b'\n' {
                if self.line.last() != Some(&b'\r') {
                    return Err(BodyError::Malformed("a line ends with a bare LF"));
                }
                self.line.push(b);
                return Ok(i + 1);
            }
            if self.line.last() == Some(&b'\r') {
                return Err(BodyError::Malformed("a bare CR"));
            }
            self.line.push(b);
            if self.line.len() > max + 2 {
                return Err(BodyError::Malformed("a chunk line is too long"));
            }
        }
        Ok(input.len())
    }

    /// The completed line without its CRLF, when one is complete.
    fn take_line(&mut self) -> Option<Vec<u8>> {
        if self.line.ends_with(b"\r\n") {
            let mut line = std::mem::take(&mut self.line);
            line.truncate(line.len() - 2);
            Some(line)
        } else {
            None
        }
    }
}

fn chunk_size(line: &[u8]) -> Result<u64, BodyError> {
    let (hex, extension) = match line.iter().position(|&b| b == b';') {
        Some(i) => (&line[..i], Some(&line[i + 1..])),
        None => (line, None),
    };
    if hex.is_empty() || hex.len() > 15 || !hex.iter().all(u8::is_ascii_hexdigit) {
        return Err(BodyError::Malformed("a chunk size is not hexadecimal"));
    }
    if let Some(ext) = extension
        && (ext.is_empty() || !ext.iter().all(|&b| b == b'\t' || (0x20..=0x7e).contains(&b)))
    {
        return Err(BodyError::Malformed("a chunk extension holds a control byte"));
    }
    let text = std::str::from_utf8(hex).map_err(|_| BodyError::Malformed("a chunk size is not hexadecimal"))?;
    u64::from_str_radix(text, 16).map_err(|_| BodyError::Malformed("a chunk size is not hexadecimal"))
}
