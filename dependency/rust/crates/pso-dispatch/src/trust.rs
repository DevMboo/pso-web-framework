//! Publisher authentication, identical in every runtime.
//!
//! `x-pso-signature: v1=<base64url(HMAC-SHA256(key, channel + "\n" + exact envelope bytes))>` without padding. A consumer looks the
//! key up by the source the envelope CLAIMS, so a service that only holds its own key cannot sign for another one. A signature does
//! not prevent the replay of a captured message (the idempotency store covers its retention window); broker ACLs remain the first
//! line of defence.

use std::collections::BTreeMap;

use pso_core::base64;
use ring::hmac;

use crate::envelope::is_service_name;
use crate::events::EventDecl;

/// The transport header that carries the signature.
pub const SIGNATURE_HEADER: &str = "x-pso-signature";
/// The shortest key accepted, in characters.
pub const MIN_KEY_LENGTH: usize = 32;

/// How a consumer treats messages that are not signed by a known publisher.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TrustMode {
    /// Signatures are neither checked nor required.
    #[default]
    Off,
    /// An invalid signature is refused; an unsigned message, or one from an unknown source, is accepted (while migrating).
    Permissive,
    /// Only messages with a valid signature of the source they name are accepted.
    Required,
}

impl TrustMode {
    /// `off`, `permissive` or `required`.
    pub fn parse(text: &str) -> Option<TrustMode> {
        match text {
            "off" => Some(TrustMode::Off),
            "permissive" => Some(TrustMode::Permissive),
            "required" => Some(TrustMode::Required),
            _ => None,
        }
    }
}

/// The outcome of checking a message's signature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// Signed with a key of the source the envelope names.
    Verified,
    /// No signature.
    Unsigned,
    /// No key is known for the source the envelope names.
    UnknownSource,
    /// A signature that does not verify.
    Invalid,
}

impl Verdict {
    /// The name every runtime logs (`verified`, `unsigned`, `unknown-source`, `invalid`).
    pub fn as_str(self) -> &'static str {
        match self {
            Verdict::Verified => "verified",
            Verdict::Unsigned => "unsigned",
            Verdict::UnknownSource => "unknown-source",
            Verdict::Invalid => "invalid",
        }
    }
}

/// The trust configuration of one service.
#[derive(Clone, Default)]
pub struct DispatchTrust {
    /// What is accepted.
    pub mode: TrustMode,
    /// This service's own signing key.
    signing_key: Option<String>,
    /// The verification keys by service (several while a key is rotated).
    keys: BTreeMap<String, Vec<String>>,
}

impl std::fmt::Debug for DispatchTrust {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DispatchTrust")
            .field("mode", &self.mode)
            .field("signs", &self.signing_key.is_some())
            .field("sources", &self.keys.keys().collect::<Vec<_>>())
            .finish()
    }
}

impl DispatchTrust {
    /// A configuration from explicit values (tests); a key shorter than [`MIN_KEY_LENGTH`] is ignored.
    pub fn new(mode: TrustMode, signing_key: Option<&str>, keys: &[(&str, &str)]) -> DispatchTrust {
        let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (source, key) in keys.iter().filter(|(_, k)| k.chars().count() >= MIN_KEY_LENGTH) {
            map.entry((*source).to_owned()).or_default().push((*key).to_owned());
        }
        DispatchTrust { mode, signing_key: signing_key.filter(|k| k.chars().count() >= MIN_KEY_LENGTH).map(str::to_owned), keys: map }
    }

    /// `PSO_DISPATCH_SIGNING_KEY` (the own key, 32 characters or more, also a verification key of `own_source`) and
    /// `PSO_DISPATCH_TRUST_KEY_<SERVICE>` (comma separated while rotating). Problems are added to `problems`.
    pub fn from_env(env: &BTreeMap<String, String>, own_source: &str, mode: TrustMode, problems: &mut Vec<String>) -> DispatchTrust {
        let mut keys: BTreeMap<String, Vec<String>> = BTreeMap::new();
        let mut add = |source: String, values: Vec<String>, variable: &str, problems: &mut Vec<String>| {
            if values.iter().any(|k| k.chars().count() < MIN_KEY_LENGTH) {
                problems.push(format!(
                    "{variable} must be at least {MIN_KEY_LENGTH} characters (use a random value, for example 32 bytes in base64)"
                ));
                return;
            }
            keys.entry(source).or_default().extend(values);
        };
        let signing = env.get("PSO_DISPATCH_SIGNING_KEY").map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        if let Some(key) = &signing {
            add(own_source.to_owned(), vec![key.clone()], "PSO_DISPATCH_SIGNING_KEY", problems);
        }
        for (name, value) in env {
            let Some(service) = name.strip_prefix("PSO_DISPATCH_TRUST_KEY_") else { continue };
            if value.is_empty() {
                continue;
            }
            let source = service.to_ascii_lowercase().replace('_', "-");
            if !is_service_name(&source) {
                problems.push(format!("{name} does not name a service (PSO_DISPATCH_TRUST_KEY_<SERVICE>)"));
                continue;
            }
            let values = value.split(',').map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned).collect();
            add(source, values, name, problems);
        }
        DispatchTrust { mode, signing_key: signing.filter(|k| k.chars().count() >= MIN_KEY_LENGTH), keys }
    }

    /// Whether this service signs what it publishes.
    pub fn signs(&self) -> bool {
        self.signing_key.is_some()
    }

    /// Whether any verification key is configured.
    pub fn has_keys(&self) -> bool {
        !self.keys.is_empty()
    }

    /// The signature header of a message this service publishes, when it has a signing key.
    pub fn sign(&self, channel: &str, body: &[u8]) -> Option<String> {
        self.signing_key.as_deref().map(|key| sign_message(key, channel, body))
    }

    /// Checks the signature `header` of `body` on `channel` against the keys of `claimed_source`.
    pub fn verify(&self, channel: &str, body: &[u8], header: Option<&str>, claimed_source: &str) -> Verdict {
        let Some(header) = header.filter(|h| !h.is_empty()) else {
            return Verdict::Unsigned;
        };
        let Some(keys) = self.keys.get(claimed_source).filter(|k| !k.is_empty()) else {
            return Verdict::UnknownSource;
        };
        let Some(raw) = header.strip_prefix("v1=").filter(|_| header.len() <= 200) else {
            return Verdict::Invalid;
        };
        let Ok(tag) = base64::url::decode(raw) else {
            return Verdict::Invalid;
        };
        if tag.len() != 32 {
            return Verdict::Invalid;
        }
        let message = signed_bytes(channel, body);
        if keys.iter().any(|k| hmac::verify(&hmac::Key::new(hmac::HMAC_SHA256, k.as_bytes()), &message, &tag).is_ok()) {
            Verdict::Verified
        } else {
            Verdict::Invalid
        }
    }
}

fn signed_bytes(channel: &str, body: &[u8]) -> Vec<u8> {
    let mut message = Vec::with_capacity(channel.len() + 1 + body.len());
    message.extend_from_slice(channel.as_bytes());
    message.push(b'\n');
    message.extend_from_slice(body);
    message
}

/// `v1=<base64url(HMAC-SHA256(key, channel + "\n" + body))>`.
pub fn sign_message(key: &str, channel: &str, body: &[u8]) -> String {
    let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()), &signed_bytes(channel, body));
    format!("v1={}", base64::url::encode(tag.as_ref()))
}

/// May the service an envelope names publish this event type? A signature proves WHO sent a message, not that the sender owns the
/// event. When the declaration names its publisher (`from`), only that service; when the envelope names this service itself, only an
/// event it publishes; otherwise any service whose signature verifies.
pub fn producer_allowed(self_source: &str, decl: &EventDecl, claimed_source: &str) -> bool {
    match &decl.from {
        Some(from) => claimed_source == from,
        None => claimed_source != self_source || decl.publish,
    }
}
