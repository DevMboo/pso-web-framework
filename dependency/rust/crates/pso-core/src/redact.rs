//! Redaction of credentials in log text: the rules of the Node logger, the Spring starter and the Python SDK, written as small scanners
//! instead of regular expressions. Each rule replaces the secret part with `[REDACTED]`:
//!
//! | Rule | Pattern (as the other runtimes write it) |
//! |---|---|
//! | JWT | `\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}` |
//! | Bearer / Basic | `\b(Bearer\|Basic)\s+[A-Za-z0-9._~+/=-]{8,}` (case-insensitive; the scheme word is kept) |
//! | URL credentials | `\b[a-z][a-z0-9+.-]*://user:password@` (the user and the password) |
//! | key=value | `\b(password\|passwd\|secret\|token\|api[-_]?key)=[^\s&;,]+` (case-insensitive; the key is kept) |

/// The replacement text.
pub const REDACTED: &str = "[REDACTED]";

/// `text` with every credential the rules recognise replaced.
pub fn redact(text: &str) -> String {
    let out = jwt(text);
    let out = auth_scheme(&out);
    let out = url_credentials(&out);
    pairs(&out)
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Whether a word starts at `i` (`\b` before a word character).
fn boundary_before(s: &[u8], i: usize) -> bool {
    i == 0 || !is_word(s[i - 1])
}

/// The end of the run of bytes satisfying `allowed` that starts at `i`.
fn run(s: &[u8], i: usize, allowed: impl Fn(u8) -> bool) -> usize {
    let mut end = i;
    while end < s.len() && allowed(s[end]) {
        end += 1;
    }
    end
}

/// Copies `text`, letting `matcher` replace a match that starts at a position: it returns the end of the match and the replacement.
/// Matches start and end at ASCII bytes, so slicing the text there keeps whole characters.
fn rewrite(text: &str, matcher: impl Fn(&[u8], usize) -> Option<(usize, String)>) -> String {
    let s = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut i = 0;
    while i < s.len() {
        if let Some((end, replacement)) = matcher(s, i) {
            out.push_str(&text[copied..i]);
            out.push_str(&replacement);
            copied = end;
            i = end;
        } else {
            i += 1;
        }
    }
    out.push_str(&text[copied..]);
    out
}

fn jwt(text: &str) -> String {
    let segment = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    rewrite(text, |s, i| {
        if !s[i..].starts_with(b"eyJ") || !boundary_before(s, i) {
            return None;
        }
        let first = run(s, i + 3, segment);
        if first - (i + 3) < 8 || s.get(first) != Some(&b'.') {
            return None;
        }
        let second = run(s, first + 1, segment);
        if second - (first + 1) < 8 || s.get(second) != Some(&b'.') {
            return None;
        }
        let third = run(s, second + 1, segment);
        (third - (second + 1) >= 8).then(|| (third, REDACTED.to_owned()))
    })
}

fn auth_scheme(text: &str) -> String {
    let token = |b: u8| b.is_ascii_alphanumeric() || b"._~+/=-".contains(&b);
    rewrite(text, |s, i| {
        if !boundary_before(s, i) {
            return None;
        }
        let word_len =
            ["bearer", "basic"].iter().find(|w| s[i..].len() >= w.len() && s[i..i + w.len()].eq_ignore_ascii_case(w.as_bytes()))?.len();
        let spaces_end = run(s, i + word_len, |b| b.is_ascii_whitespace());
        if spaces_end == i + word_len {
            return None;
        }
        let end = run(s, spaces_end, token);
        if end - spaces_end < 8 {
            return None;
        }
        let word = std::str::from_utf8(&s[i..i + word_len]).ok()?;
        Some((end, format!("{word} {REDACTED}")))
    })
}

fn url_credentials(text: &str) -> String {
    let scheme_char = |b: u8| b.is_ascii_alphanumeric() || b == b'+' || b == b'.' || b == b'-';
    rewrite(text, |s, i| {
        // a scheme starts here: a letter at a word start, scheme characters, then "://"
        if !s[i].is_ascii_alphabetic() || !boundary_before(s, i) {
            return None;
        }
        let scheme_end = run(s, i, scheme_char);
        if !s[scheme_end..].starts_with(b"://") {
            return None;
        }
        let user_start = scheme_end + 3;
        let user_end = run(s, user_start, |b| !b.is_ascii_whitespace() && !b"/:@".contains(&b));
        if user_end == user_start || s.get(user_end) != Some(&b':') {
            return None;
        }
        let password_end = run(s, user_end + 1, |b| !b.is_ascii_whitespace() && !b"/@".contains(&b));
        if password_end == user_end + 1 || s.get(password_end) != Some(&b'@') {
            return None;
        }
        let scheme = std::str::from_utf8(&s[i..user_start]).ok()?;
        Some((password_end + 1, format!("{scheme}{REDACTED}@")))
    })
}

fn pairs(text: &str) -> String {
    const KEYS: [&str; 7] = ["password", "passwd", "secret", "token", "apikey", "api-key", "api_key"];
    rewrite(text, |s, i| {
        if !boundary_before(s, i) {
            return None;
        }
        let key_len = KEYS.iter().find(|k| s[i..].len() > k.len() && s[i..i + k.len()].eq_ignore_ascii_case(k.as_bytes()))?.len();
        if s[i + key_len] != b'=' {
            return None;
        }
        let value_start = i + key_len + 1;
        let end = run(s, value_start, |b| !b.is_ascii_whitespace() && !b"&;,".contains(&b));
        if end == value_start {
            return None;
        }
        let key = std::str::from_utf8(&s[i..i + key_len]).ok()?;
        Some((end, format!("{key}={REDACTED}")))
    })
}
