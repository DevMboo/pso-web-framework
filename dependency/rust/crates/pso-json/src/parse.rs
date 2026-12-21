//! A strict RFC 8259 parser. It accepts exactly the JSON grammar and refuses what other parsers tolerate and attackers use to make two
//! components read one document differently: duplicate keys, lone surrogates, raw control characters, a byte-order mark, comments,
//! trailing commas, leading zeros and anything after the value. Nesting is limited so a document cannot exhaust the stack.

use std::collections::HashSet;
use std::fmt;

use crate::value::{Map, Number, Value};

/// Limits applied while parsing.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// The deepest nesting of arrays and objects accepted.
    pub max_depth: usize,
    /// The longest number literal accepted, in bytes.
    pub max_number_length: usize,
}

impl Default for Limits {
    fn default() -> Limits {
        Limits { max_depth: 64, max_number_length: 128 }
    }
}

/// Why a document is not accepted, and the byte offset where that was found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    kind: ParseErrorKind,
    offset: usize,
}

/// The reason a document is refused.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub enum ParseErrorKind {
    /// The document ends before the value is complete.
    UnexpectedEnd,
    /// A character that the grammar does not allow at this place.
    UnexpectedCharacter,
    /// A number that does not follow the JSON grammar (leading zero, missing digits, ...).
    InvalidNumber,
    /// A number too long, or too large for a finite float.
    NumberOutOfRange,
    /// An escape sequence that JSON does not define.
    InvalidEscape,
    /// A `\u` escape that is a lone surrogate.
    LoneSurrogate,
    /// A raw control character (below U+0020) inside a string.
    ControlCharacter,
    /// An object with the same key twice.
    DuplicateKey,
    /// Arrays and objects nested deeper than the limit.
    TooDeep,
    /// Something after the value.
    TrailingCharacters,
    /// The bytes are not UTF-8.
    InvalidUtf8,
}

impl ParseError {
    /// The reason.
    pub fn kind(&self) -> &ParseErrorKind {
        &self.kind
    }

    /// The byte offset where the problem was found.
    pub fn offset(&self) -> usize {
        self.offset
    }
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let what = match self.kind {
            ParseErrorKind::UnexpectedEnd => "the document ends before the value is complete",
            ParseErrorKind::UnexpectedCharacter => "unexpected character",
            ParseErrorKind::InvalidNumber => "invalid number",
            ParseErrorKind::NumberOutOfRange => "number out of range",
            ParseErrorKind::InvalidEscape => "invalid escape sequence",
            ParseErrorKind::LoneSurrogate => "lone UTF-16 surrogate in a \\u escape",
            ParseErrorKind::ControlCharacter => "control character in a string (escape it)",
            ParseErrorKind::DuplicateKey => "duplicate object key",
            ParseErrorKind::TooDeep => "nested too deeply",
            ParseErrorKind::TrailingCharacters => "unexpected data after the value",
            ParseErrorKind::InvalidUtf8 => "not UTF-8",
        };
        write!(f, "invalid JSON at byte {}: {what}", self.offset)
    }
}

impl std::error::Error for ParseError {}

/// Parses a document with the default limits.
///
/// # Errors
/// A [`ParseError`] when the text is not exactly one JSON value within the limits.
pub fn parse(text: &str) -> Result<Value, ParseError> {
    parse_with(text, Limits::default())
}

/// Parses UTF-8 bytes (a request body) with the given limits.
///
/// # Errors
/// A [`ParseError`] when the bytes are not UTF-8 or not exactly one JSON value within the limits.
pub fn parse_bytes(bytes: &[u8], limits: Limits) -> Result<Value, ParseError> {
    let text = std::str::from_utf8(bytes).map_err(|e| ParseError { kind: ParseErrorKind::InvalidUtf8, offset: e.valid_up_to() })?;
    parse_with(text, limits)
}

/// Parses a document with the given limits.
///
/// # Errors
/// A [`ParseError`] when the text is not exactly one JSON value within the limits.
pub fn parse_with(text: &str, limits: Limits) -> Result<Value, ParseError> {
    let mut parser = Parser { text, bytes: text.as_bytes(), pos: 0, depth: 0, limits };
    parser.skip_whitespace();
    let value = parser.value()?;
    parser.skip_whitespace();
    if parser.pos == parser.bytes.len() { Ok(value) } else { Err(parser.error(ParseErrorKind::TrailingCharacters)) }
}

/// Objects with more members than this check duplicates through a hash set instead of a scan, so a large object stays linear.
const SCAN_LIMIT: usize = 16;

struct Parser<'a> {
    text: &'a str,
    bytes: &'a [u8],
    pos: usize,
    depth: usize,
    limits: Limits,
}

impl Parser<'_> {
    fn error(&self, kind: ParseErrorKind) -> ParseError {
        ParseError { kind, offset: self.pos }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_whitespace(&mut self) {
        while let Some(b' ' | b'\t' | b'\n' | b'\r') = self.peek() {
            self.pos += 1;
        }
    }

    fn expect(&mut self, byte: u8) -> Result<(), ParseError> {
        match self.peek() {
            Some(b) if b == byte => {
                self.pos += 1;
                Ok(())
            }
            Some(_) => Err(self.error(ParseErrorKind::UnexpectedCharacter)),
            None => Err(self.error(ParseErrorKind::UnexpectedEnd)),
        }
    }

    fn value(&mut self) -> Result<Value, ParseError> {
        match self.peek() {
            None => Err(self.error(ParseErrorKind::UnexpectedEnd)),
            Some(b'{') => self.object(),
            Some(b'[') => self.array(),
            Some(b'"') => self.string().map(Value::String),
            Some(b't') => self.literal("true", Value::Bool(true)),
            Some(b'f') => self.literal("false", Value::Bool(false)),
            Some(b'n') => self.literal("null", Value::Null),
            Some(b'-' | b'0'..=b'9') => self.number().map(Value::Number),
            Some(_) => Err(self.error(ParseErrorKind::UnexpectedCharacter)),
        }
    }

    fn literal(&mut self, word: &str, value: Value) -> Result<Value, ParseError> {
        let end = self.pos + word.len();
        match self.bytes.get(self.pos..end) {
            Some(found) if found == word.as_bytes() => {
                self.pos = end;
                Ok(value)
            }
            Some(_) => Err(self.error(ParseErrorKind::UnexpectedCharacter)),
            None => Err(ParseError { kind: ParseErrorKind::UnexpectedEnd, offset: self.bytes.len() }),
        }
    }

    fn enter(&mut self) -> Result<(), ParseError> {
        if self.depth >= self.limits.max_depth {
            return Err(self.error(ParseErrorKind::TooDeep));
        }
        self.depth += 1;
        self.pos += 1;
        Ok(())
    }

    fn array(&mut self) -> Result<Value, ParseError> {
        self.enter()?;
        let mut items = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(Value::Array(items));
        }
        loop {
            self.skip_whitespace();
            items.push(self.value()?);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b']') => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Ok(Value::Array(items));
                }
                Some(_) => return Err(self.error(ParseErrorKind::UnexpectedCharacter)),
                None => return Err(self.error(ParseErrorKind::UnexpectedEnd)),
            }
        }
    }

    fn object(&mut self) -> Result<Value, ParseError> {
        self.enter()?;
        let mut map = Map::new();
        let mut seen: Option<HashSet<String>> = None;
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            self.depth -= 1;
            return Ok(Value::Object(map));
        }
        loop {
            self.skip_whitespace();
            let key_at = self.pos;
            if self.peek() != Some(b'"') {
                return Err(self.error(if self.peek().is_none() {
                    ParseErrorKind::UnexpectedEnd
                } else {
                    ParseErrorKind::UnexpectedCharacter
                }));
            }
            let key = self.string()?;
            let duplicate = match &mut seen {
                Some(set) => !set.insert(key.clone()),
                None if map.len() < SCAN_LIMIT => map.contains_key(&key),
                None => {
                    let mut set: HashSet<String> = map.keys().map(str::to_owned).collect();
                    let duplicate = !set.insert(key.clone());
                    seen = Some(set);
                    duplicate
                }
            };
            if duplicate {
                return Err(ParseError { kind: ParseErrorKind::DuplicateKey, offset: key_at });
            }
            self.skip_whitespace();
            self.expect(b':')?;
            self.skip_whitespace();
            let value = self.value()?;
            map.push_unchecked(key, value);
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => self.pos += 1,
                Some(b'}') => {
                    self.pos += 1;
                    self.depth -= 1;
                    return Ok(Value::Object(map));
                }
                Some(_) => return Err(self.error(ParseErrorKind::UnexpectedCharacter)),
                None => return Err(self.error(ParseErrorKind::UnexpectedEnd)),
            }
        }
    }

    fn digits(&mut self) -> usize {
        let start = self.pos;
        while let Some(b'0'..=b'9') = self.peek() {
            self.pos += 1;
        }
        self.pos - start
    }

    fn number(&mut self) -> Result<Number, ParseError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.pos += 1;
                if let Some(b'0'..=b'9') = self.peek() {
                    return Err(self.error(ParseErrorKind::InvalidNumber));
                }
            }
            Some(b'1'..=b'9') => {
                self.digits();
            }
            _ => return Err(self.error(ParseErrorKind::InvalidNumber)),
        }
        let mut integer = true;
        if self.peek() == Some(b'.') {
            integer = false;
            self.pos += 1;
            if self.digits() == 0 {
                return Err(self.error(ParseErrorKind::InvalidNumber));
            }
        }
        if let Some(b'e' | b'E') = self.peek() {
            integer = false;
            self.pos += 1;
            if let Some(b'+' | b'-') = self.peek() {
                self.pos += 1;
            }
            if self.digits() == 0 {
                return Err(self.error(ParseErrorKind::InvalidNumber));
            }
        }
        let literal = &self.text[start..self.pos];
        let out_of_range = ParseError { kind: ParseErrorKind::NumberOutOfRange, offset: start };
        if literal.len() > self.limits.max_number_length {
            return Err(out_of_range);
        }
        if integer {
            if let Ok(i) = literal.parse::<i64>() {
                return Ok(Number::from(i));
            }
            if let Ok(u) = literal.parse::<u64>() {
                return Ok(Number::from(u));
            }
        }
        literal.parse::<f64>().ok().and_then(Number::from_f64).ok_or(out_of_range)
    }

    fn string(&mut self) -> Result<String, ParseError> {
        self.pos += 1; // the opening quote
        let mut out = String::new();
        let mut run = self.pos;
        loop {
            match self.peek() {
                None => return Err(self.error(ParseErrorKind::UnexpectedEnd)),
                Some(b'"') => {
                    out.push_str(&self.text[run..self.pos]);
                    self.pos += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    out.push_str(&self.text[run..self.pos]);
                    self.pos += 1;
                    self.escape(&mut out)?;
                    run = self.pos;
                }
                Some(0x00..=0x1f) => return Err(self.error(ParseErrorKind::ControlCharacter)),
                // other bytes, including the continuation bytes of multi-byte characters, are copied as they are: the input is &str
                Some(_) => self.pos += 1,
            }
        }
    }

    fn escape(&mut self, out: &mut String) -> Result<(), ParseError> {
        let Some(byte) = self.peek() else { return Err(self.error(ParseErrorKind::UnexpectedEnd)) };
        let simple = match byte {
            b'"' => Some('"'),
            b'\\' => Some('\\'),
            b'/' => Some('/'),
            b'b' => Some('\u{8}'),
            b'f' => Some('\u{c}'),
            b'n' => Some('\n'),
            b'r' => Some('\r'),
            b't' => Some('\t'),
            _ => None,
        };
        if let Some(c) = simple {
            self.pos += 1;
            out.push(c);
            return Ok(());
        }
        if byte != b'u' {
            return Err(self.error(ParseErrorKind::InvalidEscape));
        }
        let escape_at = self.pos - 1;
        self.pos += 1;
        let first = self.hex4()?;
        let code = match first {
            0xD800..=0xDBFF => {
                // a high surrogate must be followed by \u and a low surrogate
                if self.bytes.get(self.pos..self.pos + 2) != Some(b"\\u") {
                    return Err(ParseError { kind: ParseErrorKind::LoneSurrogate, offset: escape_at });
                }
                self.pos += 2;
                let second = self.hex4()?;
                if !(0xDC00..=0xDFFF).contains(&second) {
                    return Err(ParseError { kind: ParseErrorKind::LoneSurrogate, offset: escape_at });
                }
                0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)
            }
            0xDC00..=0xDFFF => return Err(ParseError { kind: ParseErrorKind::LoneSurrogate, offset: escape_at }),
            other => other,
        };
        let c = char::from_u32(code).ok_or(ParseError { kind: ParseErrorKind::LoneSurrogate, offset: escape_at })?;
        out.push(c);
        Ok(())
    }

    fn hex4(&mut self) -> Result<u32, ParseError> {
        let mut code = 0u32;
        for _ in 0..4 {
            let digit = match self.peek() {
                None => return Err(self.error(ParseErrorKind::UnexpectedEnd)),
                Some(b) => char::from(b).to_digit(16).ok_or_else(|| self.error(ParseErrorKind::InvalidEscape))?,
            };
            code = code * 16 + digit;
            self.pos += 1;
        }
        Ok(code)
    }
}
