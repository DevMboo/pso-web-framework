//! Bearer token validation, with the rules of the other runtimes:
//!
//! * asymmetric algorithms only, from the configured allow-list (`none` and HMAC tokens never pass); the header must name a key id, and
//!   a `crit` header is refused (no extension is understood);
//! * the signature is checked before any claim is trusted;
//! * then, in this order: `exp`, `iss`, `aud` and `sub` are required; `nbf` (when present) and `exp` with the configured clock skew;
//!   the exact issuer (a trailing slash is a different issuer); the audience, a string or a list that contains ours; a non-empty
//!   subject;
//! * scopes are the union of `scope` and `scp` (space or comma separated, or lists); roles come from the dotted claim path configured
//!   (`realm_access.roles`), keeping only names of `[A-Za-z0-9:._/-]{1,100}`;
//! * a token over 8 KiB is refused before it is read. The caller learns only the challenge; the reason is for the log.

use std::collections::BTreeSet;
use std::sync::Arc;

use pso_core::config::JwtSettings;
use pso_core::time::Timestamp;
use pso_http::access::{AuthFailure, BoxFuture, Principal};
use pso_json::{Limits, Value};

use crate::jwk::Jwk;
use pso_core::base64::url as base64url;

/// The largest token read.
pub const MAX_TOKEN_BYTES: usize = 8192;

/// Where the verifier finds the key of a key id (the JWKS cache, or fixed keys in tests).
pub trait KeySource: Send + Sync {
    /// The key with this id, if the identity provider publishes one.
    fn key<'a>(&'a self, kid: &'a str) -> BoxFuture<'a, Option<Arc<Jwk>>>;
}

/// Validates bearer tokens against the configured issuer, audience and keys.
pub struct JwtVerifier {
    settings: JwtSettings,
    keys: Arc<dyn KeySource>,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
}

impl std::fmt::Debug for JwtVerifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JwtVerifier")
            .field("issuer", &self.settings.issuer)
            .field("audience", &self.settings.audience)
            .finish_non_exhaustive()
    }
}

impl JwtVerifier {
    /// A verifier on the system clock.
    pub fn new(settings: JwtSettings, keys: Arc<dyn KeySource>) -> JwtVerifier {
        #[allow(clippy::cast_precision_loss)]
        let clock = || Timestamp::now().unix_millis() as f64 / 1000.0;
        JwtVerifier::with_clock(settings, keys, Box::new(clock))
    }

    /// A verifier on a clock in seconds since the Unix epoch (tests).
    pub fn with_clock(settings: JwtSettings, keys: Arc<dyn KeySource>, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> JwtVerifier {
        JwtVerifier { settings, keys, clock }
    }

    /// Validates the `Authorization` header value: `Bearer <token>`.
    ///
    /// # Errors
    /// The [`AuthFailure`] that names why (for the log; the caller only gets the challenge).
    pub async fn verify_header(&self, authorization: Option<&str>) -> Result<Principal, AuthFailure> {
        self.verify(bearer_token(authorization)?).await
    }

    /// Validates a compact JWS token.
    ///
    /// # Errors
    /// The [`AuthFailure`] that names why.
    pub async fn verify(&self, token: &str) -> Result<Principal, AuthFailure> {
        if token.len() > MAX_TOKEN_BYTES {
            return Err(AuthFailure::TooLarge);
        }
        let mut parts = token.split('.');
        let (Some(head64), Some(body64), Some(sig64), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            return Err(AuthFailure::Malformed);
        };
        let header = json_object(head64).ok_or(AuthFailure::Malformed)?;
        let alg = header.get("alg").and_then(Value::as_str).ok_or(AuthFailure::Invalid)?;
        if !self.settings.algorithms.iter().any(|a| a == alg) || header.get("crit").is_some() {
            return Err(AuthFailure::Invalid);
        }
        let kid = header.get("kid").and_then(Value::as_str).ok_or(AuthFailure::Invalid)?;
        let key = self.keys.key(kid).await.ok_or(AuthFailure::Invalid)?;
        let signature = base64url::decode(sig64).map_err(|_| AuthFailure::Invalid)?;
        let signed = &token.as_bytes()[..head64.len() + 1 + body64.len()];
        if !key.verify(alg, signed, &signature) {
            return Err(AuthFailure::Invalid);
        }
        let claims = json_object(body64).ok_or(AuthFailure::Invalid)?;
        self.check_claims(&claims)?;
        Ok(principal(claims, &self.settings.roles_claim))
    }

    fn check_claims(&self, claims: &Value) -> Result<(), AuthFailure> {
        let s = &self.settings;
        if ["exp", "iss", "aud", "sub"].iter().any(|c| claims.get(c).is_none()) {
            return Err(AuthFailure::Invalid);
        }
        let now = (self.clock)();
        let leeway = f64::from(s.clock_skew_seconds);
        let date = |name: &str| claims.get(name).map(|v| v.as_number().map(pso_json::Number::as_f64).ok_or(AuthFailure::Invalid));
        if let Some(nbf) = date("nbf")
            && nbf? > now + leeway
        {
            return Err(AuthFailure::Invalid);
        }
        if let Some(exp) = date("exp")
            && exp? <= now - leeway
        {
            return Err(AuthFailure::Expired);
        }
        if claims.get("iss").and_then(Value::as_str) != Some(s.issuer.as_str()) {
            return Err(AuthFailure::Invalid);
        }
        let audience_ok = match claims.get("aud") {
            Some(Value::String(a)) => *a == s.audience,
            Some(Value::Array(list)) => {
                list.iter().all(|a| a.as_str().is_some()) && list.iter().any(|a| a.as_str() == Some(s.audience.as_str()))
            }
            _ => false,
        };
        if !audience_ok {
            return Err(AuthFailure::Invalid);
        }
        match claims.get("sub").and_then(Value::as_str) {
            Some(sub) if !sub.trim().is_empty() => Ok(()),
            _ => Err(AuthFailure::Invalid),
        }
    }
}

/// The token of an `Authorization` header value: `Bearer <token>`, the scheme without case.
///
/// # Errors
/// [`AuthFailure::Missing`], [`AuthFailure::TooLarge`] or [`AuthFailure::Malformed`].
pub fn bearer_token(authorization: Option<&str>) -> Result<&str, AuthFailure> {
    let authorization = authorization.filter(|a| !a.is_empty()).ok_or(AuthFailure::Missing)?;
    if authorization.len() > MAX_TOKEN_BYTES + "Bearer ".len() {
        return Err(AuthFailure::TooLarge);
    }
    let (scheme, token) = authorization.split_once(' ').unwrap_or((authorization, ""));
    let token = token.trim();
    if !scheme.eq_ignore_ascii_case("bearer") || token.is_empty() || token.contains(char::is_whitespace) {
        return Err(AuthFailure::Malformed);
    }
    Ok(token)
}

fn json_object(segment: &str) -> Option<Value> {
    let bytes = base64url::decode(segment).ok()?;
    let value = pso_json::parse_bytes(&bytes, Limits::default()).ok()?;
    value.as_object().is_some().then_some(value)
}

/// The words of a claim: a space or comma separated string, or the strings of a list.
pub fn words(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(s)) => s.split(|c: char| c == ',' || c.is_whitespace()).filter(|w| !w.is_empty()).map(str::to_owned).collect(),
        Some(Value::Array(list)) => list.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
        _ => Vec::new(),
    }
}

/// The roles at the dotted claim `path`, keeping only well-formed names.
pub fn roles_of(claims: &Value, path: &str) -> Vec<String> {
    let mut current = Some(claims);
    for part in path.split('.') {
        current = current.and_then(Value::as_object).and_then(|o| o.get(part));
    }
    let well_formed = |r: &String| {
        (1..=100).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'.' | b'_' | b'/' | b'-'))
    };
    words(current).into_iter().filter(well_formed).collect()
}

fn principal(claims: Value, roles_claim: &str) -> Principal {
    let text = |name: &str| claims.get(name).and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut scopes = BTreeSet::new();
    scopes.extend(words(claims.get("scope")));
    scopes.extend(words(claims.get("scp")));
    let mut roles: Vec<String> = roles_of(&claims, roles_claim);
    roles.sort();
    roles.dedup();
    Principal { subject: text("sub"), issuer: text("iss"), scopes: scopes.into_iter().collect(), roles, claims }
}
