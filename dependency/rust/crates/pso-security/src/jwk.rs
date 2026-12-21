//! Signing keys published as JSON Web Keys (RFC 7517) and the signature check of each JWS algorithm PSO accepts (RFC 7518).
//!
//! The cryptography is ring's: ECDSA P-256 and P-384 with the fixed `r || s` signature form JWS uses, RSA PKCS#1 v1.5 and RSA-PSS
//! with 2048 to 8192-bit moduli. A key is used only with the algorithm family of its type, and only with its own `alg` when it names one.

use pso_json::Value;
use ring::signature::{self, RsaPublicKeyComponents, UnparsedPublicKey, VerificationAlgorithm};

use pso_core::base64::url as base64url;

/// The algorithms this runtime verifies (`ES512` is refused by the configuration: ring has no P-521).
pub const SUPPORTED: [&str; 8] = ["ES256", "ES384", "PS256", "PS384", "PS512", "RS256", "RS384", "RS512"];

#[derive(Clone, Debug, PartialEq, Eq)]
enum Material {
    P256(Vec<u8>),
    P384(Vec<u8>),
    Rsa { n: Vec<u8>, e: Vec<u8> },
}

/// A public signing key from a JWKS document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Jwk {
    kid: String,
    alg: Option<String>,
    material: Material,
}

/// Why a JWK cannot be used (the key is skipped; the reason is for the log).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnusableKey(pub &'static str);

impl std::fmt::Display for UnusableKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for UnusableKey {}

fn member<'a>(key: &'a Value, name: &str) -> Option<&'a str> {
    key.get(name).and_then(Value::as_str)
}

fn bytes(key: &Value, name: &str, why: &'static str) -> Result<Vec<u8>, UnusableKey> {
    member(key, name).and_then(|v| base64url::decode(v).ok()).ok_or(UnusableKey(why))
}

impl Jwk {
    /// Reads a key: `kty` `EC` (`P-256`, `P-384`) or `RSA`, with a key id. A number as key id is read as its text, like the other
    /// runtimes do.
    ///
    /// # Errors
    /// [`UnusableKey`] for a key of another type or curve, or with missing or malformed members.
    pub fn parse(key: &Value) -> Result<Jwk, UnusableKey> {
        let kid = match key.get("kid") {
            Some(Value::String(s)) => s.clone(),
            Some(Value::Number(n)) => n.to_string(),
            _ => return Err(UnusableKey("no key id")),
        };
        let alg = match key.get("alg") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => return Err(UnusableKey("alg is not a string")),
        };
        let material = match member(key, "kty") {
            Some("EC") => {
                let x = bytes(key, "x", "EC key without a valid x")?;
                let y = bytes(key, "y", "EC key without a valid y")?;
                let size = match member(key, "crv") {
                    Some("P-256") => 32,
                    Some("P-384") => 48,
                    _ => return Err(UnusableKey("an EC curve this runtime does not verify")),
                };
                if x.len() != size || y.len() != size {
                    return Err(UnusableKey("EC coordinates of the wrong length"));
                }
                let point = [&[4u8][..], &x, &y].concat(); // uncompressed SEC1 point
                if size == 32 { Material::P256(point) } else { Material::P384(point) }
            }
            Some("RSA") => {
                let strip = |v: Vec<u8>| -> Vec<u8> { v.iter().position(|b| *b != 0).map_or_else(Vec::new, |i| v[i..].to_vec()) };
                let n = strip(bytes(key, "n", "RSA key without a valid modulus")?);
                let e = strip(bytes(key, "e", "RSA key without a valid exponent")?);
                if n.is_empty() || e.is_empty() {
                    return Err(UnusableKey("RSA key with an empty modulus or exponent"));
                }
                Material::Rsa { n, e }
            }
            _ => return Err(UnusableKey("a key type this runtime does not verify")),
        };
        if let Some(a) = &alg
            && !SUPPORTED.contains(&a.as_str())
        {
            return Err(UnusableKey("a key for an algorithm this runtime does not verify"));
        }
        Ok(Jwk { kid, alg, material })
    }

    /// The key id.
    pub fn kid(&self) -> &str {
        &self.kid
    }

    /// Whether `signature` signs `message` with this key under the JWS algorithm `alg`. Any mismatch of algorithm and key is `false`.
    pub fn verify(&self, alg: &str, message: &[u8], signature: &[u8]) -> bool {
        if self.alg.as_deref().is_some_and(|own| own != alg) {
            return false;
        }
        let ec = |algorithm: &'static dyn VerificationAlgorithm, point: &[u8]| {
            UnparsedPublicKey::new(algorithm, point).verify(message, signature).is_ok()
        };
        let rsa = |params: &'static signature::RsaParameters, n: &[u8], e: &[u8]| {
            RsaPublicKeyComponents { n, e }.verify(params, message, signature).is_ok()
        };
        match (&self.material, alg) {
            (Material::P256(point), "ES256") => ec(&signature::ECDSA_P256_SHA256_FIXED, point),
            (Material::P384(point), "ES384") => ec(&signature::ECDSA_P384_SHA384_FIXED, point),
            (Material::Rsa { n, e }, "RS256") => rsa(&signature::RSA_PKCS1_2048_8192_SHA256, n, e),
            (Material::Rsa { n, e }, "RS384") => rsa(&signature::RSA_PKCS1_2048_8192_SHA384, n, e),
            (Material::Rsa { n, e }, "RS512") => rsa(&signature::RSA_PKCS1_2048_8192_SHA512, n, e),
            (Material::Rsa { n, e }, "PS256") => rsa(&signature::RSA_PSS_2048_8192_SHA256, n, e),
            (Material::Rsa { n, e }, "PS384") => rsa(&signature::RSA_PSS_2048_8192_SHA384, n, e),
            (Material::Rsa { n, e }, "PS512") => rsa(&signature::RSA_PSS_2048_8192_SHA512, n, e),
            _ => false,
        }
    }
}
