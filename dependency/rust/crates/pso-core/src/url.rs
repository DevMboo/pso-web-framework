//! The absolute `http` / `https` URLs PSO configuration holds (JWKS endpoints, token endpoints): a strict reader that keeps what a policy
//! needs to judge them (scheme, credentials, host, port) and refuses anything ambiguous.

use std::fmt;
use std::net::IpAddr;

/// An absolute http or https URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Url {
    /// `http` or `https`, in lower case.
    pub scheme: String,
    /// Whether the URL carries `user[:password]@` (refused by every PSO policy, but reported as such rather than as a parse error).
    pub has_credentials: bool,
    /// The host in lower case; an IPv6 address without its brackets.
    pub host: String,
    /// The explicit port, if any.
    pub port: Option<u16>,
    /// The path and query, starting with `/` (`/` when the URL has none). The fragment is dropped.
    pub path_and_query: String,
}

/// Why a text is not an accepted URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UrlError {
    /// Not of the form `scheme://host...`.
    NotAbsolute,
    /// A scheme other than http and https.
    UnsupportedScheme,
    /// Spaces, control characters or other bytes a URL never holds.
    InvalidCharacter,
    /// An empty or malformed host.
    InvalidHost,
    /// A port that is not a number from 1 to 65535.
    InvalidPort,
}

impl fmt::Display for UrlError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            UrlError::NotAbsolute => "must be an absolute URL",
            UrlError::UnsupportedScheme => "must use http or https",
            UrlError::InvalidCharacter => "contains characters a URL cannot hold",
            UrlError::InvalidHost => "has no valid host",
            UrlError::InvalidPort => "has an invalid port",
        })
    }
}

impl std::error::Error for UrlError {}

impl Url {
    /// Reads an absolute http or https URL.
    ///
    /// # Errors
    /// A [`UrlError`] saying what is wrong.
    pub fn parse(text: &str) -> Result<Url, UrlError> {
        if text.bytes().any(|b| b <= b' ' || b == 0x7f || b == b'\\') {
            return Err(UrlError::InvalidCharacter);
        }
        let (scheme, rest) = text.split_once("://").ok_or(UrlError::NotAbsolute)?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            return Err(if scheme.is_empty() { UrlError::NotAbsolute } else { UrlError::UnsupportedScheme });
        }
        let rest = rest.split('#').next().unwrap_or_default();
        let authority_end = rest.find(['/', '?']).unwrap_or(rest.len());
        let (authority, tail) = rest.split_at(authority_end);
        let path_and_query = match tail.as_bytes().first() {
            None => "/".to_owned(),
            Some(b'?') => format!("/{tail}"),
            Some(_) => tail.to_owned(),
        };
        let (has_credentials, host_port) = match authority.rsplit_once('@') {
            Some((_, hp)) => (true, hp),
            None => (false, authority),
        };
        let (host, port) = split_host_port(host_port)?;
        Ok(Url { scheme, has_credentials, host, port, path_and_query })
    }

    /// The port, explicit or the scheme's default.
    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or(if self.scheme == "https" { 443 } else { 80 })
    }

    /// Whether the host is `localhost` or a loopback address.
    pub fn is_loopback(&self) -> bool {
        is_loopback_host(&self.host)
    }
}

/// Whether `host` is `localhost` or a loopback IP address.
pub fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Splits `host[:port]` (`[v6]:port` for IPv6) and checks both parts.
///
/// # Errors
/// [`UrlError::InvalidHost`] or [`UrlError::InvalidPort`].
pub fn split_host_port(text: &str) -> Result<(String, Option<u16>), UrlError> {
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let (v6, after) = rest.split_once(']').ok_or(UrlError::InvalidHost)?;
        if v6.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(UrlError::InvalidHost);
        }
        let port = match after {
            "" => None,
            p => Some(p.strip_prefix(':').ok_or(UrlError::InvalidPort)?),
        };
        (v6.to_ascii_lowercase(), port)
    } else {
        match text.split_once(':') {
            Some((h, p)) => (h.to_ascii_lowercase(), Some(p)),
            None => (text.to_ascii_lowercase(), None),
        }
    };
    let host_ok = host.contains(':') // an IPv6 address, checked above
        || (!host.is_empty()
            && host.len() <= 253
            && host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }));
    if !host_ok {
        return Err(UrlError::InvalidHost);
    }
    let port = match port {
        None => None,
        Some(p) => {
            let valid = !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit());
            let number = if valid { p.parse::<u16>().ok() } else { None };
            Some(number.filter(|n| *n > 0).ok_or(UrlError::InvalidPort)?)
        }
    };
    Ok((host, port))
}
