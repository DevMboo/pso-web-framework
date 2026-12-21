//! Who may call a route. Security is deny-by-default: every route declares its [`Access`], there is no route without one, and the decision
//! is taken before the request body is read.

use std::future::Future;
use std::pin::Pin;

use pso_json::Value;

use crate::headers::Headers;

/// A future that can move between threads.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// The authenticated caller.
#[derive(Clone, Debug, PartialEq)]
pub struct Principal {
    /// The `sub` claim.
    pub subject: String,
    /// The `iss` claim.
    pub issuer: String,
    /// The union of the `scope` and `scp` claims.
    pub scopes: Vec<String>,
    /// The roles, from the configured roles claim.
    pub roles: Vec<String>,
    /// Every claim of the token.
    pub claims: Value,
}

impl Principal {
    /// Whether the caller has `scope`.
    pub fn has_scope(&self, scope: &str) -> bool {
        self.scopes.iter().any(|s| s == scope)
    }

    /// Whether the caller has `role`.
    pub fn has_role(&self, role: &str) -> bool {
        self.roles.iter().any(|r| r == role)
    }
}

/// What an authenticated caller must have: every scope AND, when roles are listed, at least one of them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Requirement {
    /// Scopes, all required.
    pub scopes: Vec<String>,
    /// Roles, one of them required (none listed: no role required).
    pub roles: Vec<String>,
}

impl Requirement {
    /// Whether `principal` meets the requirement (the shared rule of `support/fixtures/contracts/conformance/http.json`).
    pub fn allows(&self, principal: &Principal) -> bool {
        self.scopes.iter().all(|s| principal.has_scope(s)) && (self.roles.is_empty() || self.roles.iter().any(|r| principal.has_role(r)))
    }
}

/// The access rule of a route.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Access {
    /// Reachable without a token.
    Public,
    /// A valid token meeting the requirement.
    Authenticated(Requirement),
}

impl Access {
    /// Reachable without a token.
    pub fn public() -> Access {
        Access::Public
    }

    /// Any authenticated caller.
    pub fn authenticated() -> Access {
        Access::Authenticated(Requirement::default())
    }

    /// Every one of these scopes.
    pub fn scopes(scopes: &[&str]) -> Access {
        Access::Authenticated(Requirement { scopes: scopes.iter().map(|s| (*s).to_owned()).collect(), roles: Vec::new() })
    }

    /// One of these roles.
    pub fn roles(roles: &[&str]) -> Access {
        Access::Authenticated(Requirement { scopes: Vec::new(), roles: roles.iter().map(|s| (*s).to_owned()).collect() })
    }

    /// Adds roles (one of them required) to an authenticated rule.
    #[must_use]
    pub fn and_roles(self, roles: &[&str]) -> Access {
        match self {
            Access::Authenticated(mut r) => {
                r.roles.extend(roles.iter().map(|s| (*s).to_owned()));
                Access::Authenticated(r)
            }
            Access::Public => Access::Public,
        }
    }
}

/// Why a request is not authenticated. The caller learns only the challenge; the reason is for the log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthFailure {
    /// No `Authorization` header.
    Missing,
    /// Not `Bearer <token>`, or the token cannot be read.
    Malformed,
    /// The token is longer than the limit.
    TooLarge,
    /// The token has expired.
    Expired,
    /// Any other reason: signature, issuer, audience, key, algorithm.
    Invalid,
}

impl AuthFailure {
    /// The `WWW-Authenticate` challenge: `Bearer` when no token was sent, otherwise `Bearer error="invalid_token"`.
    pub fn challenge(self) -> &'static str {
        if self == AuthFailure::Missing { "Bearer" } else { "Bearer error=\"invalid_token\"" }
    }

    /// The reason, for logs.
    pub fn reason(self) -> &'static str {
        match self {
            AuthFailure::Missing => "missing",
            AuthFailure::Malformed => "malformed",
            AuthFailure::TooLarge => "token_too_large",
            AuthFailure::Expired => "expired",
            AuthFailure::Invalid => "invalid",
        }
    }
}

/// Validates the credentials of a request (`pso-security` provides the JWT implementation).
pub trait Authenticator: Send + Sync {
    /// The principal of the request headers.
    fn authenticate<'a>(&'a self, headers: &'a Headers) -> BoxFuture<'a, Result<Principal, AuthFailure>>;
}

/// The authenticator of a service with no token validation configured: every request is refused (fail closed).
#[derive(Clone, Copy, Debug, Default)]
pub struct RejectAll;

impl Authenticator for RejectAll {
    fn authenticate<'a>(&'a self, headers: &'a Headers) -> BoxFuture<'a, Result<Principal, AuthFailure>> {
        let failure = if headers.get("authorization").is_some() { AuthFailure::Invalid } else { AuthFailure::Missing };
        Box::pin(async move { Err(failure) })
    }
}
