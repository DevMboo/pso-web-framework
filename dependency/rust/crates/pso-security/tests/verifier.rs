//! The token rules one by one, with tokens signed at run time (ES256 through ring) and a fixed clock.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;

use pso_core::base64::url::encode;
use pso_core::config::JwtSettings;
use pso_core::url::Url;
use pso_http::Headers;
use pso_http::access::{AuthFailure, Authenticator, BoxFuture};
use pso_json::Value;
use pso_security::jwks::{JwksCache, JwksSource};
use pso_security::{JwtAuthenticator, JwtVerifier, KeySource};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};

const NOW: f64 = 1_800_000_000.0;

struct Offline;

impl JwksSource for Offline {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err("offline".to_owned()) })
    }
}

struct Signer {
    key: EcdsaKeyPair,
}

impl Signer {
    fn new() -> Signer {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        Signer { key: EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng).unwrap() }
    }

    fn jwk(&self, kid: &str) -> Value {
        let point = self.key.public_key().as_ref();
        pso_json::object! { "kty" => "EC", "crv" => "P-256", "kid" => kid, "x" => encode(&point[1..33]), "y" => encode(&point[33..65]) }
    }

    fn sign(&self, header: &Value, claims: &Value) -> String {
        let input = format!("{}.{}", encode(header.to_json_string().as_bytes()), encode(claims.to_json_string().as_bytes()));
        let signature = self.key.sign(&SystemRandom::new(), input.as_bytes()).unwrap();
        format!("{input}.{}", encode(signature.as_ref()))
    }
}

fn claims() -> pso_json::Map {
    let mut m = pso_json::Map::new();
    m.insert("iss", Value::from("https://idp.test"));
    m.insert("aud", Value::from("pso-api"));
    m.insert("sub", Value::from("user-1"));
    m.insert("exp", Value::from(1_800_000_600_i64));
    m
}

fn with(changes: &[(&str, Option<Value>)]) -> Value {
    let mut m = claims();
    for (k, v) in changes {
        match v {
            Some(v) => {
                m.insert(*k, v.clone());
            }
            None => {
                m.remove(k);
            }
        }
    }
    Value::Object(m)
}

fn es256(kid: &str) -> Value {
    pso_json::object! { "alg" => "ES256", "kid" => kid }
}

fn setup(roles_claim: &str) -> (Signer, JwtVerifier) {
    let signer = Signer::new();
    let settings = JwtSettings {
        issuer: "https://idp.test".to_owned(),
        audience: "pso-api".to_owned(),
        jwks_uri: Url::parse("https://idp.test/jwks").unwrap(),
        algorithms: vec!["ES256".to_owned(), "RS256".to_owned()],
        ca_file: None,
        private_hosts: Vec::new(),
        roles_claim: roles_claim.to_owned(),
        clock_skew_seconds: 30,
        revocation: None,
        introspection: None,
    };
    let cache = JwksCache::new(Arc::new(Offline), None);
    cache.load(&pso_json::object! { "keys" => vec![signer.jwk("k1")] });
    let keys: Arc<dyn KeySource> = Arc::new(cache);
    (signer, JwtVerifier::with_clock(settings, keys, Box::new(|| NOW)))
}

async fn verdict(verifier: &JwtVerifier, token: &str) -> Result<(), AuthFailure> {
    verifier.verify(token).await.map(|_| ())
}

#[tokio::test]
async fn expiry_and_not_before_respect_the_clock_skew() {
    let (signer, v) = setup("roles");
    let exp = |t: f64| with(&[("exp", Some(pso_json::ToJson::to_json(&t)))]);
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &exp(NOW - 29.0))).await, Ok(()), "within the skew");
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &exp(NOW - 30.0))).await, Err(AuthFailure::Expired));
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &exp(NOW + 0.5))).await, Ok(()), "a fractional date is a number");
    let nbf = |t: i64| with(&[("nbf", Some(Value::from(t)))]);
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &nbf(1_800_000_030))).await, Ok(()));
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &nbf(1_800_000_031))).await, Err(AuthFailure::Invalid));
    let text_date = with(&[("exp", Some(Value::from("1800000600")))]);
    assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &text_date)).await, Err(AuthFailure::Invalid), "a date must be a number");
}

#[tokio::test]
async fn the_claims_follow_the_shared_rules() {
    let (signer, v) = setup("roles");
    let refused: [(&str, Value); 6] = [
        ("an audience list with a non-string", with(&[("aud", Some(Value::Array(vec![Value::from("pso-api"), Value::from(1_i64)])))])),
        ("an empty audience list", with(&[("aud", Some(Value::Array(Vec::new())))])),
        ("a blank subject", with(&[("sub", Some(Value::from("  ")))])),
        ("a subject that is not text", with(&[("sub", Some(Value::from(7_i64)))])),
        ("an issuer with another case", with(&[("iss", Some(Value::from("https://IDP.test")))])),
        ("no expiry", with(&[("exp", None)])),
    ];
    for (name, claims) in refused {
        assert_eq!(verdict(&v, &signer.sign(&es256("k1"), &claims)).await, Err(AuthFailure::Invalid), "{name}");
    }
}

#[tokio::test]
async fn the_header_is_checked_before_the_key_is_looked_up() {
    let (signer, v) = setup("roles");
    let body = with(&[]);
    let header_cases: [(&str, Value); 4] = [
        ("no key id", pso_json::object! { "alg" => "ES256" }),
        ("a numeric key id", pso_json::object! { "alg" => "ES256", "kid" => 1_i64 }),
        ("a critical extension", pso_json::object! { "alg" => "ES256", "kid" => "k1", "crit" => vec!["exp"] }),
        ("an algorithm that is not configured", pso_json::object! { "alg" => "ES384", "kid" => "k1" }),
    ];
    for (name, header) in header_cases {
        assert_eq!(verdict(&v, &signer.sign(&header, &body)).await, Err(AuthFailure::Invalid), "{name}");
    }
    let token = signer.sign(&es256("k1"), &body);
    let (input, signature) = token.rsplit_once('.').unwrap();
    assert_eq!(verdict(&v, &format!("{input}.{signature}=")).await, Err(AuthFailure::Invalid), "a padded signature");
    assert_eq!(verdict(&v, &format!("{input}.{}", &signature[..signature.len() - 4])).await, Err(AuthFailure::Invalid));
    assert_eq!(verdict(&v, &format!("{input}.{signature}.x")).await, Err(AuthFailure::Malformed), "four segments");
    assert_eq!(verdict(&v, "e30.e30.").await, Err(AuthFailure::Invalid), "an empty header has no algorithm");
    assert_eq!(verdict(&v, "W10.e30.x").await, Err(AuthFailure::Malformed), "a header that is not an object");
}

#[tokio::test]
async fn the_authorization_header_is_read_strictly() {
    let (signer, v) = setup("roles");
    let token = signer.sign(&es256("k1"), &with(&[]));
    let auth = JwtAuthenticator::new(v);
    let check = |value: Option<String>| {
        let mut headers = Headers::default();
        if let Some(value) = value {
            headers.append("authorization", &value);
        }
        let auth = &auth;
        async move { auth.authenticate(&headers).await.map(|p| p.subject) }
    };
    assert_eq!(check(Some(format!("Bearer {token}"))).await, Ok("user-1".to_owned()));
    assert_eq!(check(Some(format!("bearer {token}"))).await, Ok("user-1".to_owned()), "the scheme is case-insensitive");
    assert_eq!(check(None).await, Err(AuthFailure::Missing));
    assert_eq!(check(Some(format!("Basic {token}"))).await, Err(AuthFailure::Malformed));
    assert_eq!(check(Some("Bearer".to_owned())).await, Err(AuthFailure::Malformed));
    assert_eq!(check(Some(format!("Bearer {token} extra"))).await, Err(AuthFailure::Malformed));
    assert_eq!(check(Some(format!("Bearer {}", "a".repeat(9000)))).await, Err(AuthFailure::TooLarge));
}

#[tokio::test]
async fn scopes_and_roles_are_collected_like_the_other_runtimes() {
    let (signer, v) = setup("realm_access.roles");
    let claims = with(&[
        ("scope", Some(Value::from("items:read, items:write  orders:read"))),
        ("scp", Some(Value::Array(vec![Value::from("items:read"), Value::from("admin:all"), Value::from(3_i64)]))),
        ("realm_access", Some(pso_json::object! { "roles" => vec!["admin", "has space", "", "ok_role/1"] })),
        ("roles", Some(Value::Array(vec![Value::from("ignored")]))),
    ]);
    let principal = v.verify(&signer.sign(&es256("k1"), &claims)).await.unwrap();
    assert_eq!(principal.scopes, ["admin:all", "items:read", "items:write", "orders:read"]);
    assert_eq!(principal.roles, ["admin", "ok_role/1"], "the configured path only, well-formed names only");
    assert_eq!(principal.claims.get("sub").and_then(Value::as_str), Some("user-1"));
}

#[tokio::test]
async fn an_unknown_key_id_is_invalid() {
    let (signer, v) = setup("roles");
    assert_eq!(verdict(&v, &signer.sign(&es256("other"), &with(&[]))).await, Err(AuthFailure::Invalid));
    let stranger = Signer::new();
    assert_eq!(verdict(&v, &stranger.sign(&es256("k1"), &with(&[]))).await, Err(AuthFailure::Invalid), "signed by another key");
}
