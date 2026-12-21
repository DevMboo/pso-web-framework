//! Token validation: the `Authorization` header, the token's three segments, its header and claims, and the keys of a JWKS document.

use std::future::Future;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::task::{Context, Poll, Waker};

use pso_core::base64::url as base64url;
use pso_core::config::Settings;
use pso_http::access::{BoxFuture, Principal};
use pso_json::{Map, Value};
use pso_security::jwk::Jwk;
use pso_security::jwks::{JwksCache, JwksSource};
use pso_security::{JwtVerifier, KeySource};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};

const ISSUER: &str = "https://idp.fuzz.test/realms/pso";
const AUDIENCE: &str = "pso-fuzz";
const KEY_ID: &str = "fuzz";
/// The verifier's clock: a fixed instant, so an expiry means the same in every run.
const NOW: f64 = 1_900_000_000.0;
const SKEW: f64 = 30.0;

struct Fixture {
    verifier: JwtVerifier,
    key: EcdsaKeyPair,
    random: SystemRandom,
}

struct Keys(Arc<Jwk>);

impl KeySource for Keys {
    fn key<'a>(&'a self, kid: &'a str) -> BoxFuture<'a, Option<Arc<Jwk>>> {
        Box::pin(async move { (kid == KEY_ID).then(|| Arc::clone(&self.0)) })
    }
}

/// The verifier is the service's own (`Settings::load` with `PSO_JWT_*`), trusting a throwaway ES256 key made once per process.
fn fixture() -> Option<&'static Fixture> {
    static FIXTURE: OnceLock<Option<Fixture>> = OnceLock::new();
    FIXTURE
        .get_or_init(|| {
            let random = SystemRandom::new();
            let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).ok()?;
            let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &random).ok()?;
            let point = key.public_key().as_ref();
            let mut jwk = Map::new();
            jwk.insert("kty", Value::from("EC"));
            jwk.insert("crv", Value::from("P-256"));
            jwk.insert("kid", Value::from(KEY_ID));
            jwk.insert("x", Value::from(base64url::encode(point.get(1..33)?)));
            jwk.insert("y", Value::from(base64url::encode(point.get(33..65)?)));
            let jwk = Jwk::parse(&Value::Object(jwk)).ok()?;
            let env = [("PSO_JWT_ISSUER", ISSUER), ("PSO_JWT_AUDIENCE", AUDIENCE), ("PSO_JWT_JWKS_URI", "https://idp.fuzz.test/jwks")]
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect();
            let settings = Settings::load(&env, Path::new("pso-fuzz-no-secrets"), Some("pso-fuzz")).ok()?;
            let keys: Arc<dyn KeySource> = Arc::new(Keys(Arc::new(jwk)));
            let verifier = JwtVerifier::with_clock(settings.jwt?, keys, Box::new(|| NOW));
            Some(Fixture { verifier, key, random })
        })
        .as_ref()
}

/// Token validation. The first byte chooses how the rest is used:
///
/// - `0`: the rest is an `Authorization` header value, as a client sends it;
/// - `1`: the rest is a header and claims (split at the first line end), each base64url-encoded and signed with the trusted key, so
///   the input reaches the claim checks behind the signature;
/// - otherwise: the rest is the claims of a token with a valid header, signed with the trusted key.
///
/// Property `accepted`: an accepted token has this issuer, this audience, a non-empty subject that is the principal's, and an expiry
/// after the clock (minus the allowed skew), checked here independently of the verifier.
///
/// # Errors
/// The property that was broken.
pub fn jwt(data: &[u8]) -> Result<String, String> {
    let fixture = fixture().ok_or("fixture: the test key or the settings cannot be made")?;
    let (mode, rest) = data.split_first().map_or((0, data), |(&m, rest)| (m % 3, rest));
    let result = match mode {
        0 => {
            let header = String::from_utf8_lossy(rest);
            block_on(fixture.verifier.verify_header(Some(&header)))
        }
        1 => {
            let (header, claims) = rest.iter().position(|&b| b == b'\n').map_or((rest, &[][..]), |at| (&rest[..at], &rest[at + 1..]));
            let Some(token) = sign(fixture, header, claims) else { return Ok("unsigned".to_owned()) };
            block_on(fixture.verifier.verify(&token))
        }
        _ => {
            let Some(token) = sign(fixture, br#"{"alg":"ES256","typ":"JWT","kid":"fuzz"}"#, rest) else { return Ok("unsigned".to_owned()) };
            block_on(fixture.verifier.verify(&token))
        }
    }
    .ok_or("pending: the verification did not complete although nothing it waits for is pending")?;
    match result {
        Ok(principal) => {
            accepted(&principal)?;
            Ok(format!("mode {mode} accepted"))
        }
        Err(failure) => Ok(format!("mode {mode} refused {failure:?}")),
    }
}

fn sign(fixture: &Fixture, header: &[u8], claims: &[u8]) -> Option<String> {
    let mut token = base64url::encode(header);
    token.push('.');
    token.push_str(&base64url::encode(claims));
    let signature = fixture.key.sign(&fixture.random, token.as_bytes()).ok()?;
    token.push('.');
    token.push_str(&base64url::encode(signature.as_ref()));
    Some(token)
}

fn accepted(principal: &Principal) -> Result<(), String> {
    let claims = &principal.claims;
    if claims.get("iss").and_then(Value::as_str) != Some(ISSUER) || principal.issuer != ISSUER {
        return Err("accepted: a token of another issuer".to_owned());
    }
    let audience_ok = match claims.get("aud") {
        Some(Value::String(a)) => a == AUDIENCE,
        Some(Value::Array(list)) => list.iter().any(|a| a.as_str() == Some(AUDIENCE)),
        _ => false,
    };
    if !audience_ok {
        return Err("accepted: a token for another audience".to_owned());
    }
    match claims.get("sub").and_then(Value::as_str) {
        Some(sub) if !sub.trim().is_empty() && sub == principal.subject => {}
        _ => return Err("accepted: a token without a subject, or a principal with another one".to_owned()),
    }
    match claims.get("exp").and_then(Value::as_number).map(pso_json::Number::as_f64) {
        Some(exp) if exp > NOW - SKEW => Ok(()),
        _ => Err("accepted: an expired token, or one without a numeric expiry".to_owned()),
    }
}

/// Polls a future that never waits on anything external (the key source here answers at once).
fn block_on<F: Future>(future: F) -> Option<F::Output> {
    let mut future = std::pin::pin!(future);
    let mut context = Context::from_waker(Waker::noop());
    for _ in 0..1_000 {
        if let Poll::Ready(value) = future.as_mut().poll(&mut context) {
            return Some(value);
        }
    }
    None
}

struct NoFetch;

impl JwksSource for NoFetch {
    fn fetch(&self) -> BoxFuture<'_, Result<Value, String>> {
        Box::pin(async { Err("pso-fuzz never fetches".to_owned()) })
    }
}

/// A JWKS document as an identity provider publishes it, and each key in it. Property `kid`: every key the cache keeps can be found
/// by its id. Keys are also used to verify a signature, which must answer `false` without failing.
///
/// # Errors
/// The property that was broken.
pub fn jwks(data: &[u8]) -> Result<String, String> {
    let Ok(document) = pso_json::parse_bytes(data, pso_json::Limits::default()) else { return Ok("not json".to_owned()) };
    let cache = JwksCache::new(Arc::new(NoFetch), None);
    let kept = cache.load(&document);
    let mut usable = 0;
    for key in document.get("keys").and_then(Value::as_array).unwrap_or_default() {
        if let Ok(jwk) = Jwk::parse(key) {
            usable += 1;
            for alg in ["ES256", "ES384", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "HS256", "none"] {
                if jwk.verify(alg, b"header.claims", b"not a signature") {
                    return Err(format!("verify: a random signature verified with {alg}"));
                }
            }
        }
    }
    if kept > usable {
        return Err(format!("kid: the cache kept {kept} keys of {usable} usable ones"));
    }
    Ok(format!("kept {}", kept.min(3)))
}

/// The tokens tokens and JWKS documents give a meaning to.
pub const DICTIONARY: &[&[u8]] = &[
    b"Bearer ",
    b"bearer ",
    b".",
    b"\"alg\":",
    b"\"ES256\"",
    b"\"RS256\"",
    b"\"none\"",
    b"\"HS256\"",
    b"\"kid\":\"fuzz\"",
    b"\"crit\":[\"exp\"]",
    b"\"iss\":\"https://idp.fuzz.test/realms/pso\"",
    b"\"iss\":\"https://idp.fuzz.test/realms/pso/\"",
    b"\"aud\":\"pso-fuzz\"",
    b"\"aud\":[\"other\",\"pso-fuzz\"]",
    b"\"sub\":\"alice\"",
    b"\"sub\":\" \"",
    b"\"exp\":1900000300",
    b"\"exp\":1899999969",
    b"\"exp\":\"1900000300\"",
    b"\"nbf\":1900000100",
    b"\"scope\":\"a b\"",
    b"\"roles\":[\"admin\"]",
    b"\"keys\":[",
    b"\"kty\":\"EC\"",
    b"\"kty\":\"RSA\"",
    b"\"crv\":\"P-256\"",
    b"\"use\":\"enc\"",
    b"\"n\":\"AQAB\"",
    b"\"e\":\"AQAB\"",
];

/// Tokens in each mode, and JWKS documents.
pub fn jwt_seeds() -> Vec<Vec<u8>> {
    let claims = r#"{"iss":"https://idp.fuzz.test/realms/pso","aud":"pso-fuzz","sub":"alice","exp":1900000300,"scope":"products:read"}"#;
    let mut seeds: Vec<Vec<u8>> = vec![
        [&[2][..], claims.as_bytes()].concat(),
        [&[2][..], br#"{"iss":"https://idp.fuzz.test/realms/pso","aud":["x","pso-fuzz"],"sub":"bob","exp":1900000300,"nbf":1899999000,"roles":["admin"]}"#].concat(),
        [&[1][..], br#"{"alg":"ES256","kid":"fuzz"}"#, b"\n", claims.as_bytes()].concat(),
        [&[1][..], br#"{"alg":"none","kid":"fuzz"}"#, b"\n", claims.as_bytes()].concat(),
        [&[1][..], br#"{"alg":"ES256","kid":"fuzz","crit":["exp"]}"#, b"\n", claims.as_bytes()].concat(),
        b"\x00Bearer eyJhbGciOiJFUzI1NiIsImtpZCI6ImZ1enoifQ.eyJzdWIiOiJhIn0.c2ln".to_vec(),
        b"\x00Basic YTpi".to_vec(),
        b"\x00Bearer a.b.c.d".to_vec(),
    ];
    // the pre-signed tokens of the shared JWT contract, as Authorization headers
    let cases = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../support/fixtures/contracts/jwt/cases.json");
    if let Ok(text) = std::fs::read_to_string(cases) {
        for token in text.split('"').filter(|s| s.starts_with("eyJ") && s.matches('.').count() == 2) {
            seeds.push([&[0][..], b"Bearer ", token.as_bytes()].concat());
        }
    }
    seeds
}

/// JWKS documents with usable and unusable keys.
pub fn jwks_seeds() -> Vec<Vec<u8>> {
    [
        r#"{"keys":[{"kty":"EC","crv":"P-256","kid":"a","x":"MKBCTNIcKUSDii11ySs3526iDZ8AiTo7Tu6KPAqv7D4","y":"4Etl6SRW2YiLUrN5vfvVHuhp7x8PxltmWWlbbM4IFyM"}]}"#,
        r#"{"keys":[{"kty":"RSA","kid":"r","n":"sXchDaQebHnPiGvyDOAT4saGEUetSyo9MKLOoWFsueri23bOdgWp4Dy1WlUzewbgBHod5pcM9H95GQRV3JDXboIRROSBigeC5yjU1hGzHHyXss8UDprecbAYxknTcQkhslANGRUZmdTOQ5qTRsLAt6BTYuyvVRdhS8exSZEy_c4gs_7svlJJQ4H9_NxsiIoLwAEk7-Q3UXERGYw_75IDrGA84-lA_-Ct4eTlXHBIY2EaV7t7LjJaynVJCpkv4LKjTTAumiGUIuQhrNhZLuF_RJLqHpM2kgWFLU7-VTdL1VbC2tejvcI2BlMkEpk1BzBZI0KQB0GaDWFLN-aEAw3vRw","e":"AQAB","use":"sig"}]}"#,
        r#"{"keys":[{"kty":"oct","kid":"s","k":"c2VjcmV0"},{"kty":"EC","crv":"P-521","kid":"b","x":"AA","y":"AA"},{"kty":"EC","kid":"c","use":"enc"}]}"#,
        r#"{"keys":[]}"#,
        r#"{"keys":{}}"#,
        "[]",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}
