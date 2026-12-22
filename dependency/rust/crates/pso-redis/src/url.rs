//! `redis://[user:password@]host[:port][/db]` and `rediss://...` (TLS).

use std::fmt;

/// Where and how to reach a Redis server. The password never appears in `Debug` or `Display`.
#[derive(Clone, PartialEq, Eq)]
pub struct RedisUrl {
    /// `rediss://`: the connection uses TLS.
    pub tls: bool,
    /// The host (an IPv6 address without its brackets).
    pub host: String,
    /// The port (6379 when the URL has none).
    pub port: u16,
    /// The ACL user (Redis 6), when given.
    pub username: Option<String>,
    password: Option<String>,
    /// The database number (`SELECT`).
    pub db: u32,
}

impl fmt::Debug for RedisUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self}")
    }
}

impl fmt::Display for RedisUrl {
    /// The URL without its credentials (what logs and messages show).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scheme = if self.tls { "rediss" } else { "redis" };
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        write!(f, "{scheme}://{host}:{}/{}", self.port, self.db)
    }
}

fn percent_decode(text: &str) -> Result<String, String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex =
                text.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or("an invalid % escape in the credentials")?;
            out.push(hex);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "the credentials are not UTF-8".to_owned())
}

impl RedisUrl {
    /// Reads a URL.
    ///
    /// # Errors
    /// A message saying what is wrong (it never repeats the credentials).
    pub fn parse(text: &str) -> Result<RedisUrl, String> {
        if text.bytes().any(|b| b <= b' ' || b == 0x7f) {
            return Err("the URL contains spaces or control characters".to_owned());
        }
        let (scheme, rest) = text.split_once("://").ok_or("the URL must start with redis:// or rediss://")?;
        let tls = match scheme.to_ascii_lowercase().as_str() {
            "redis" => false,
            "rediss" => true,
            _ => return Err("the URL must start with redis:// or rediss://".to_owned()),
        };
        if rest.contains(['?', '#']) {
            return Err("the URL takes no query or fragment".to_owned());
        }
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let (userinfo, hostport) = match authority.rsplit_once('@') {
            Some((u, h)) => (Some(u), h),
            None => (None, authority),
        };
        let (username, password) = match userinfo {
            None => (None, None),
            Some(info) => {
                let (user, password) = match info.split_once(':') {
                    Some((u, p)) => (u, Some(p)),
                    None => (info, None),
                };
                let user = percent_decode(user)?;
                let password = password.map(percent_decode).transpose()?;
                // redis://:password@host is the classic form: no user, the default one
                (Some(user).filter(|u| !u.is_empty()), password)
            }
        };
        let (host, port) = if let Some(bracketed) = hostport.strip_prefix('[') {
            let (host, after) = bracketed.split_once(']').ok_or("an IPv6 host is missing its ]")?;
            (host.to_owned(), after.strip_prefix(':'))
        } else {
            match hostport.rsplit_once(':') {
                Some((h, p)) => (h.to_owned(), Some(p)),
                None => (hostport.to_owned(), None),
            }
        };
        if host.is_empty() {
            return Err("the URL has no host".to_owned());
        }
        let port = match port {
            None => 6379,
            Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("the port is not valid")?,
        };
        let db = if path.is_empty() { 0 } else { path.parse::<u32>().map_err(|_| "the database must be a number (/0)".to_owned())? };
        Ok(RedisUrl { tls, host: host.to_ascii_lowercase(), port, username, password, db })
    }

    /// The password, for `AUTH`.
    pub(crate) fn password(&self) -> Option<&str> {
        self.password.as_deref()
    }

    /// Whether the URL carries a password.
    pub fn has_password(&self) -> bool {
        self.password.is_some()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::RedisUrl;

    #[test]
    fn urls_are_read() {
        let u = RedisUrl::parse("redis://localhost").unwrap();
        assert_eq!(
            (u.tls, u.host.as_str(), u.port, u.db, u.username.clone(), u.has_password()),
            (false, "localhost", 6379, 0, None, false)
        );
        let u = RedisUrl::parse("rediss://app:p%40ss:word@cache.internal:6380/2").unwrap();
        assert_eq!(
            (u.tls, u.host.as_str(), u.port, u.db, u.username.as_deref(), u.password()),
            (true, "cache.internal", 6380, 2, Some("app"), Some("p@ss:word"))
        );
        let u = RedisUrl::parse("redis://:secret@[::1]:7000").unwrap();
        assert_eq!((u.host.as_str(), u.port, u.username.clone(), u.password()), ("::1", 7000, None, Some("secret")));
        assert_eq!(u.to_string(), "redis://[::1]:7000/0", "no credentials in the text");
        assert!(!format!("{u:?}").contains("secret"));
    }

    #[test]
    fn bad_urls_are_refused() {
        for bad in [
            "http://x",
            "redis://",
            "redis://h:0",
            "redis://h:99999",
            "redis://h/x",
            "redis://h?db=1",
            "redis://u:%zz@h",
            "redis://h /0",
            "redis://[::1",
        ] {
            assert!(RedisUrl::parse(bad).is_err(), "{bad}");
        }
    }
}
