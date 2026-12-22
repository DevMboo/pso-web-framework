//! PSO bearer token validation for the Rust runtime.
//!
//! | Module | Content |
//! |---|---|
//! | [`jwt`] | the token rules: algorithms, signature, issuer, audience, expiry, subject, scopes and roles |
//! | [`jwk`] | the keys and the signature check of each algorithm (through ring) |
//! | [`jwks`] | the key cache and its refresh rules |
//! | [`fetch`], [`address`] | the JWKS endpoint client and the address policy against SSRF |
//!
//! No cryptographic primitive is written here: signatures are ring's, TLS is rustls'.

pub use pso_core::address;
pub mod fetch;
pub mod jwk;
pub mod jwks;
pub mod jwt;

use std::sync::Arc;

use pso_core::Settings;
use pso_core::log::Logger;
use pso_http::Headers;
use pso_http::access::{AuthFailure, Authenticator, BoxFuture, Principal, RejectAll};

pub use jwt::{JwtVerifier, KeySource};

/// The [`Authenticator`] of bearer tokens.
#[derive(Debug)]
pub struct JwtAuthenticator {
    verifier: JwtVerifier,
}

impl JwtAuthenticator {
    /// The authenticator of a verifier.
    pub fn new(verifier: JwtVerifier) -> JwtAuthenticator {
        JwtAuthenticator { verifier }
    }
}

impl Authenticator for JwtAuthenticator {
    fn authenticate<'a>(&'a self, headers: &'a Headers) -> BoxFuture<'a, Result<Principal, AuthFailure>> {
        Box::pin(self.verifier.verify_header(headers.get("authorization")))
    }
}

/// The authenticator of the configuration: JWT validation with the JWKS endpoint when `PSO_JWT_*` is set, otherwise one that refuses
/// every token (fail closed).
///
/// # Errors
/// A message when the trusted authorities of the JWKS endpoint cannot be read.
pub fn authenticator(settings: &Settings, logger: Option<Arc<Logger>>) -> Result<Arc<dyn Authenticator>, String> {
    let Some(jwt) = &settings.jwt else {
        return Ok(Arc::new(RejectAll));
    };
    let source = Arc::new(fetch::HttpsJwks::new(jwt)?);
    let keys = Arc::new(jwks::JwksCache::new(source, logger));
    Ok(Arc::new(JwtAuthenticator::new(JwtVerifier::new(jwt.clone(), keys))))
}
