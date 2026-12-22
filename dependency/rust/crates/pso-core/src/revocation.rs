//! The token revocation list (`PSO_JWT_REVOCATION_FILE`), with the shared contract of every PSO runtime
//! (`support/fixtures/contracts/revocation/cases.json`):
//!
//! ```json
//! {"jti": ["id", "..."], "subjects": [{"sub": "user-1", "issuedBefore": 1766188800}, {"sub": "user-2", "issuedBefore": "2025-12-20T00:00:00Z"}]}
//! ```
//!
//! A token is revoked when its `jti` is listed (exact comparison), or when its `sub` is listed and it has no numeric `iat` or was issued
//! strictly before `issuedBefore` (integer epoch seconds, or an RFC 3339 date-time with a zone). Both keys are optional; any other key,
//! an empty identifier, or one over 512 characters makes the document invalid. A problem describes the structure, never the content.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io::Read;
use std::path::Path;

use pso_json::{Limits, Value};

use crate::time::Timestamp;

/// The largest revocation file read.
pub const MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// The most `jti` entries.
pub const MAX_JTI: usize = 100_000;
/// The most subject entries.
pub const MAX_SUBJECTS: usize = 10_000;
/// The longest identifier, in characters.
pub const MAX_ID_CHARS: usize = 512;

/// Why a revocation document is not valid. The message describes the structure only.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RevocationError(String);

impl fmt::Display for RevocationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for RevocationError {}

fn invalid(message: impl Into<String>) -> RevocationError {
    RevocationError(message.into())
}

/// A validated revocation list.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RevocationList {
    jti: BTreeSet<String>,
    /// sub -> issuedBefore, in epoch seconds
    subjects: BTreeMap<String, i64>,
}

impl RevocationList {
    /// Whether the token of these claims (already accepted by the local validation) is revoked.
    pub fn revoked(&self, claims: &Value) -> bool {
        if claims.get("jti").and_then(Value::as_str).is_some_and(|jti| self.jti.contains(jti)) {
            return true;
        }
        let Some(cut) = claims.get("sub").and_then(Value::as_str).and_then(|sub| self.subjects.get(sub)) else {
            return false;
        };
        #[allow(clippy::cast_precision_loss)] // epoch seconds are far below 2^53
        claims.get("iat").and_then(Value::as_number).is_none_or(|iat| iat.as_f64() < *cut as f64)
    }

    /// The number of listed token ids.
    pub fn jti_count(&self) -> usize {
        self.jti.len()
    }

    /// The number of listed subjects.
    pub fn subject_count(&self) -> usize {
        self.subjects.len()
    }

    /// Validates a revocation document.
    ///
    /// # Errors
    /// A [`RevocationError`] describing the first structural problem.
    pub fn parse(data: &[u8]) -> Result<RevocationList, RevocationError> {
        if data.len() > MAX_FILE_BYTES {
            return Err(invalid("the file is larger than 4 MiB"));
        }
        let doc = pso_json::parse_bytes(data, Limits::default()).map_err(|_| invalid("not a JSON document"))?;
        let object = doc.as_object().ok_or_else(|| invalid("must be a JSON object"))?;
        if object.keys().any(|k| k != "jti" && k != "subjects") {
            return Err(invalid("only the keys \"jti\" and \"subjects\" are allowed"));
        }
        let mut list = RevocationList::default();
        if let Some(raw) = object.get("jti") {
            let items = raw.as_array().ok_or_else(|| invalid("\"jti\" must be a list of strings"))?;
            if items.len() > MAX_JTI {
                return Err(invalid(format!("\"jti\" has more than {MAX_JTI} entries")));
            }
            for (i, item) in items.iter().enumerate() {
                list.jti.insert(identifier(item, &format!("\"jti\"[{i}]"))?);
            }
        }
        if let Some(raw) = object.get("subjects") {
            let items = raw.as_array().ok_or_else(|| invalid("\"subjects\" must be a list of objects"))?;
            if items.len() > MAX_SUBJECTS {
                return Err(invalid(format!("\"subjects\" has more than {MAX_SUBJECTS} entries")));
            }
            for (i, item) in items.iter().enumerate() {
                let at = format!("\"subjects\"[{i}]");
                let entry = item
                    .as_object()
                    .filter(|o| o.len() == 2 && o.contains_key("sub") && o.contains_key("issuedBefore"))
                    .ok_or_else(|| invalid(format!("{at} must be an object with exactly the keys \"sub\" and \"issuedBefore\"")))?;
                let sub = identifier(entry.get("sub").unwrap_or(&Value::Null), &format!("{at}.sub"))?;
                let cut = epoch(entry.get("issuedBefore").unwrap_or(&Value::Null), &at)?;
                // the same subject twice: the later cut-off revokes more
                let kept = list.subjects.entry(sub).or_insert(cut);
                *kept = (*kept).max(cut);
            }
        }
        Ok(list)
    }

    /// Reads and validates a revocation file.
    ///
    /// # Errors
    /// The [`std::io::ErrorKind`] name when the file cannot be read, or the [`RevocationError`].
    pub fn read_file(path: &Path) -> Result<RevocationList, FileProblem> {
        let file = std::fs::File::open(path).map_err(|e| FileProblem::Unreadable(format!("{:?}", e.kind())))?;
        let mut data = Vec::new();
        file.take(MAX_FILE_BYTES as u64 + 1).read_to_end(&mut data).map_err(|e| FileProblem::Unreadable(format!("{:?}", e.kind())))?;
        RevocationList::parse(&data).map_err(FileProblem::Invalid)
    }
}

/// Why a revocation file cannot be used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileProblem {
    /// It cannot be opened or read (the error kind).
    Unreadable(String),
    /// Its content is not a valid revocation list.
    Invalid(RevocationError),
}

impl fmt::Display for FileProblem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            FileProblem::Unreadable(kind) => write!(f, "cannot be read ({kind})"),
            FileProblem::Invalid(e) => write!(f, "is not a valid revocation list ({e})"),
        }
    }
}

fn identifier(value: &Value, at: &str) -> Result<String, RevocationError> {
    match value.as_str() {
        Some(s) if !s.is_empty() && s.chars().count() <= MAX_ID_CHARS => Ok(s.to_owned()),
        _ => Err(invalid(format!("{at} must be a non-empty string of at most {MAX_ID_CHARS} characters"))),
    }
}

fn epoch(value: &Value, at: &str) -> Result<i64, RevocationError> {
    let seconds = match value {
        Value::Number(n) if n.is_integer() => n.as_i64(),
        Value::String(s) => s.parse::<Timestamp>().ok().map(Timestamp::unix_seconds),
        _ => None,
    };
    seconds.ok_or_else(|| invalid(format!("{at}: issuedBefore must be integer epoch seconds or an RFC 3339 date-time with a zone")))
}

#[cfg(test)]
mod tests {
    use super::RevocationList;

    #[test]
    fn a_subject_listed_twice_keeps_the_later_cut_off() {
        let list =
            RevocationList::parse(br#"{"subjects":[{"sub":"u","issuedBefore":10},{"sub":"u","issuedBefore":20}]}"#).unwrap_or_default();
        let claims = pso_json::parse(r#"{"sub":"u","iat":15}"#).unwrap_or(pso_json::Value::Null);
        assert!(list.revoked(&claims));
        assert_eq!((list.jti_count(), list.subject_count()), (0, 1));
    }

    #[test]
    fn problems_never_quote_the_content() {
        let e = RevocationList::parse(br#"{"jti":["secret-id", 7]}"#).err().map_or_default(|e| e.to_string());
        assert_eq!(e, "\"jti\"[1] must be a non-empty string of at most 512 characters");
    }
}
