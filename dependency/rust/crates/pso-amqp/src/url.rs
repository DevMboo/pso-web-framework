//! `amqp://[user[:password]@]host[:port][/vhost][?heartbeat=<seconds>]` and `amqps://...` (TLS).

use std::fmt;

/// Where and how to reach a broker. The password never appears in `Debug` or `Display`.
#[derive(Clone, PartialEq, Eq)]
pub struct AmqpUrl {
    /// `amqps://`: the connection uses TLS.
    pub tls: bool,
    /// The host (an IPv6 address without its brackets).
    pub host: String,
    /// The port (5672, or 5671 with TLS, when the URL has none).
    pub port: u16,
    /// The user (`guest` when the URL has none, as every AMQP client does).
    pub username: String,
    password: String,
    /// The virtual host (`/` when the URL has none; `%2F` is `/`).
    pub vhost: String,
    /// `?heartbeat=<seconds>`: the interval asked for (the broker may lower it).
    pub heartbeat: Option<u16>,
}

impl fmt::Debug for AmqpUrl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self}")
    }
}

impl fmt::Display for AmqpUrl {
    /// The URL without its credentials (what logs and messages show).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let scheme = if self.tls { "amqps" } else { "amqp" };
        let host = if self.host.contains(':') { format!("[{}]", self.host) } else { self.host.clone() };
        let vhost = self.vhost.replace('%', "%25").replace('/', "%2F");
        write!(f, "{scheme}://{host}:{}/{vhost}", self.port)
    }
}

fn percent_decode(text: &str, what: &str) -> Result<String, String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex =
                text.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()).ok_or(format!("an invalid % escape in the {what}"))?;
            out.push(hex);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| format!("the {what} is not UTF-8"))
}

impl AmqpUrl {
    /// Reads a URL.
    ///
    /// # Errors
    /// A message saying what is wrong (it never repeats the credentials).
    pub fn parse(text: &str) -> Result<AmqpUrl, String> {
        if text.bytes().any(|b| b <= b' ' || b == 0x7f) {
            return Err("the URL contains spaces or control characters".to_owned());
        }
        let (scheme, rest) = text.split_once("://").ok_or("the URL must start with amqp:// or amqps://")?;
        let tls = match scheme.to_ascii_lowercase().as_str() {
            "amqp" => false,
            "amqps" => true,
            _ => return Err("the URL must start with amqp:// or amqps://".to_owned()),
        };
        if rest.contains('#') {
            return Err("the URL takes no fragment".to_owned());
        }
        let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
        let (authority, path) = match rest.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (rest, None),
        };
        let (userinfo, hostport) = match authority.rsplit_once('@') {
            Some((u, h)) => (Some(u), h),
            None => (None, authority),
        };
        let (username, password) = match userinfo {
            None => ("guest".to_owned(), "guest".to_owned()),
            Some(info) => {
                let (user, password) = info.split_once(':').unwrap_or((info, ""));
                (percent_decode(user, "credentials")?, percent_decode(password, "credentials")?)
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
            None => {
                if tls {
                    5671
                } else {
                    5672
                }
            }
            Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("the port is not valid")?,
        };
        let vhost = match path {
            None | Some("") => "/".to_owned(),
            Some(p) if p.contains('/') => return Err("the virtual host must be one path segment (write / as %2F)".to_owned()),
            Some(p) => percent_decode(p, "virtual host")?,
        };
        let mut heartbeat = None;
        for pair in query.split('&').filter(|p| !p.is_empty()) {
            let Some(("heartbeat", v)) = pair.split_once('=') else {
                let name = pair.split('=').next().unwrap_or_default();
                return Err(format!("the URL option \"{name}\" is not supported (only heartbeat)"));
            };
            heartbeat = Some(v.parse::<u16>().ok().filter(|s| *s <= 3600).ok_or("heartbeat must be 0 to 3600 seconds")?);
        }
        Ok(AmqpUrl { tls, host: host.to_ascii_lowercase(), port, username, password, vhost, heartbeat })
    }

    /// The password, for the `PLAIN` handshake.
    pub(crate) fn password(&self) -> &str {
        &self.password
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::AmqpUrl;

    #[test]
    fn urls_are_read() {
        let u = AmqpUrl::parse("amqp://localhost").unwrap();
        assert_eq!(
            (u.tls, u.host.as_str(), u.port, u.username.as_str(), u.password(), u.vhost.as_str()),
            (false, "localhost", 5672, "guest", "guest", "/")
        );
        let u = AmqpUrl::parse("amqps://app:p%40ss:word@mq.internal/orders?heartbeat=30").unwrap();
        assert_eq!(
            (u.tls, u.host.as_str(), u.port, u.username.as_str(), u.password(), u.vhost.as_str(), u.heartbeat),
            (true, "mq.internal", 5671, "app", "p@ss:word", "orders", Some(30))
        );
        let u = AmqpUrl::parse("amqp://u:secret@[::1]:5673/%2F").unwrap();
        assert_eq!((u.host.as_str(), u.port, u.vhost.as_str()), ("::1", 5673, "/"));
        assert_eq!(u.to_string(), "amqp://[::1]:5673/%2F", "no credentials in the text");
        assert!(!format!("{u:?}").contains("secret"));
        assert_eq!(AmqpUrl::parse("amqp://h/").unwrap().vhost, "/");
    }

    #[test]
    fn bad_urls_are_refused() {
        for bad in [
            "http://x",
            "amqp://",
            "amqp://h:0",
            "amqp://h:99999",
            "amqp://h/a/b",
            "amqp://h?frame_max=1",
            "amqp://h?heartbeat=99999",
            "amqp://h#x",
            "amqp://u:%zz@h",
            "amqp://h /",
        ] {
            assert!(AmqpUrl::parse(bad).is_err(), "{bad}");
        }
        let e = AmqpUrl::parse("amqp://u:p%zz@h").unwrap_err();
        assert!(!e.contains("p%zz"));
    }
}
