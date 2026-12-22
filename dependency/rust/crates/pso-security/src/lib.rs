//! PSO bearer token validation for the Rust runtime.
//!
//! | Module | Content |
//! |---|---|
//! | [`jwt`] | the token rules: algorithms, signature, issuer, audience, expiry, subject, scopes and roles |
//! | [`checks`] | the opt-in checks after local validation: the revocation list and RFC 7662 introspection |
//! | [`jwk`] | the keys and the signature check of each algorithm (through ring) |
//! | [`jwks`] | the key cache and its refresh rules |
//! | [`fetch`], [`address`] | the JWKS endpoint client and the address policy against SSRF |
//!
//! No cryptographic primitive is written here: signatures are ring's, TLS is rustls'.

pub use pso_core::address;
pub mod checks;
pub mod fetch;
pub mod jwk;
pub mod jwks;
pub mod jwt;

use std::sync::Arc;

use pso_core::Settings;
use pso_core::log::Logger;
use pso_http::Headers;
use pso_http::access::{AuthFailure, Authenticator, BoxFuture, Principal, RejectAll};

pub use checks::TokenChecks;
pub use jwt::{JwtVerifier, KeySource, bearer_token};

/// The [`Authenticator`] of bearer tokens: local validation, then the configured [`TokenChecks`]. A token they refuse gets the same
/// invalid-token `401` as a bad signature.
#[derive(Debug)]
pub struct JwtAuthenticator {
    verifier: JwtVerifier,
    checks: TokenChecks,
}

impl JwtAuthenticator {
    /// The authenticator of a verifier, without further checks.
    pub fn new(verifier: JwtVerifier) -> JwtAuthenticator {
        JwtAuthenticator { verifier, checks: TokenChecks::default() }
    }

    /// The authenticator of a verifier and the checks that follow it.
    pub fn with_checks(verifier: JwtVerifier, checks: TokenChecks) -> JwtAuthenticator {
        JwtAuthenticator { verifier, checks }
    }

    async fn principal(&self, authorization: Option<&str>) -> Result<Principal, AuthFailure> {
        let token = bearer_token(authorization)?;
        let principal = self.verifier.verify(token).await?;
        self.checks.check(token, &principal.claims).await.map_err(|_| AuthFailure::Invalid)?;
        Ok(principal)
    }
}

impl Authenticator for JwtAuthenticator {
    fn authenticate<'a>(&'a self, headers: &'a Headers) -> BoxFuture<'a, Result<Principal, AuthFailure>> {
        Box::pin(self.principal(headers.get("authorization")))
    }
}

/// The authenticator of the configuration: JWT validation with the JWKS endpoint when `PSO_JWT_*` is set, otherwise one that refuses
/// every token (fail closed). The revocation list and introspection follow when configured.
///
/// # Errors
/// A message when the trusted authorities of the JWKS or introspection endpoint, or the revocation file, cannot be read.
pub fn authenticator(settings: &Settings, logger: Option<Arc<Logger>>) -> Result<Arc<dyn Authenticator>, String> {
    let Some(jwt) = &settings.jwt else {
        return Ok(Arc::new(RejectAll));
    };
    let source = Arc::new(fetch::HttpsJwks::new(jwt)?);
    let checks = TokenChecks::from_settings(jwt, logger.clone())?;
    let keys = Arc::new(jwks::JwksCache::new(source, logger));
    Ok(Arc::new(JwtAuthenticator::with_checks(JwtVerifier::new(jwt.clone(), keys), checks)))
}
