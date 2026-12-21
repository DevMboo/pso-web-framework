//! PSO Testing for Rust services.
//!
//! - [`TestIssuer`]: a test identity provider. It signs tokens with a throwaway ES256 key, and the service's REAL verifier trusts that
//!   key: issuer, audience, algorithms, expiry and scopes are still checked as in production.
//! - [`TestClient`]: sends requests through the real pipeline in the same process (parser, security, validation, problems), without a
//!   socket.
//! - [`TestDatabase`]: a PostgreSQL database created for one test run and dropped after it.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;

use pso::core::base64::url as base64url;
use pso::core::config::{DatabaseSettings, JwtSettings, SECRETS_DIR};
use pso::core::ids::random_hex;
use pso::http::Authenticator;
use pso::http::access::BoxFuture;
use pso::http::app::App;
use pso::http::head::{HeadLimits, parse_head};
use pso::json::{Map, Value};
use pso::security::jwk::Jwk;
use pso::security::{JwtAuthenticator, JwtVerifier, KeySource};
use pso::{Settings, Timestamp};
use ring::rand::SystemRandom;
use ring::signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair};

/// The service's settings for a test: the process environment, with `overrides` on top (the environment of a running test process
/// cannot be changed safely).
///
/// # Errors
/// The configuration problems, one per line.
pub fn settings(default_service: &str, overrides: &[(&str, &str)]) -> Result<Settings, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    for (name, value) in overrides {
        env.insert((*name).to_owned(), (*value).to_owned());
    }
    Settings::load(&env, Path::new(SECRETS_DIR), Some(default_service)).map_err(|e| e.to_string())
}

/// A test identity provider with a throwaway ES256 key.
pub struct TestIssuer {
    issuer: String,
    audience: String,
    key: EcdsaKeyPair,
    jwk: Arc<Jwk>,
    random: SystemRandom,
}

impl std::fmt::Debug for TestIssuer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TestIssuer").field("issuer", &self.issuer).field("audience", &self.audience).finish_non_exhaustive()
    }
}

/// The key id of the tokens a [`TestIssuer`] signs.
pub const KEY_ID: &str = "pso-test";

impl TestIssuer {
    /// An issuer whose tokens carry `iss = issuer` and `aud = audience`.
    ///
    /// # Errors
    /// When the operating system offers no random numbers for the key.
    pub fn new(issuer: &str, audience: &str) -> Result<TestIssuer, String> {
        let random = SystemRandom::new();
        let pkcs8 =
            EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).map_err(|_| "no random numbers for the test key")?;
        let key = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &random)
            .map_err(|_| "the test key cannot be read back")?;
        // the public key is the uncompressed point: 0x04, then x and y (32 bytes each)
        let point = key.public_key().as_ref();
        let mut jwk = Map::new();
        jwk.insert("kty", Value::from("EC"));
        jwk.insert("crv", Value::from("P-256"));
        jwk.insert("kid", Value::from(KEY_ID));
        jwk.insert("alg", Value::from("ES256"));
        jwk.insert("x", Value::from(base64url::encode(&point[1..33])));
        jwk.insert("y", Value::from(base64url::encode(&point[33..65])));
        let jwk = Jwk::parse(&Value::Object(jwk)).map_err(|e| format!("the test key is not usable: {}", e.0))?;
        Ok(TestIssuer { issuer: issuer.to_owned(), audience: audience.to_owned(), key, jwk: Arc::new(jwk), random })
    }

    /// A token for `subject` with `scopes`, valid for five minutes.
    ///
    /// # Errors
    /// When the signature cannot be made.
    pub fn token(&self, subject: &str, scopes: &[&str]) -> Result<String, String> {
        let mut claims = Map::new();
        if !scopes.is_empty() {
            claims.insert("scope", Value::from(scopes.join(" ")));
        }
        self.token_with(subject, claims)
    }

    /// A token for `subject` with extra claims (roles, a custom expiry...); `iss`, `aud`, `sub`, `iat` and `exp` are set unless given.
    ///
    /// # Errors
    /// When the signature cannot be made.
    pub fn token_with(&self, subject: &str, extra: Map) -> Result<String, String> {
        let now = Timestamp::now().unix_seconds();
        let mut claims = Map::new();
        claims.insert("iss", Value::from(self.issuer.as_str()));
        claims.insert("aud", Value::from(self.audience.as_str()));
        claims.insert("sub", Value::from(subject));
        claims.insert("iat", Value::from(now));
        claims.insert("exp", Value::from(now + 300));
        for (name, value) in extra {
            claims.insert(name, value);
        }
        let mut header = Map::new();
        header.insert("alg", Value::from("ES256"));
        header.insert("typ", Value::from("JWT"));
        header.insert("kid", Value::from(KEY_ID));
        let mut signed = base64url::encode(Value::Object(header).to_string().as_bytes());
        signed.push('.');
        signed.push_str(&base64url::encode(Value::Object(claims).to_string().as_bytes()));
        let signature = self.key.sign(&self.random, signed.as_bytes()).map_err(|_| "the test token cannot be signed")?;
        signed.push('.');
        signed.push_str(&base64url::encode(signature.as_ref()));
        Ok(signed)
    }

    /// The service's real token validation, trusting this issuer's key instead of fetching the configured JWKS endpoint.
    ///
    /// # Errors
    /// When the settings have no `PSO_JWT_*` configuration.
    pub fn authenticator(self: &Arc<Self>, settings: &Settings) -> Result<Arc<dyn Authenticator>, String> {
        let jwt: JwtSettings = settings.jwt.clone().ok_or("the settings have no PSO_JWT_* configuration to trust the test issuer with")?;
        let keys: Arc<dyn KeySource> = Arc::clone(self) as Arc<dyn KeySource>;
        Ok(Arc::new(JwtAuthenticator::new(JwtVerifier::new(jwt, keys))))
    }
}

impl KeySource for TestIssuer {
    fn key<'a>(&'a self, kid: &'a str) -> BoxFuture<'a, Option<Arc<Jwk>>> {
        Box::pin(async move { (kid == KEY_ID).then(|| Arc::clone(&self.jwk)) })
    }
}

/// Sends requests to an [`App`] through the real pipeline, in the same process.
pub struct TestClient<S> {
    app: App<S>,
    remote: SocketAddr,
}

impl<S> std::fmt::Debug for TestClient<S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TestClient").field("remote", &self.remote).finish_non_exhaustive()
    }
}

impl<S: Send + Sync + 'static> TestClient<S> {
    /// A client of `app`; requests come from 192.0.2.10 (a documentation address).
    pub fn new(app: App<S>) -> TestClient<S> {
        TestClient { app, remote: SocketAddr::from(([192, 0, 2, 10], 50_000)) }
    }

    /// The application.
    pub fn app(&self) -> &App<S> {
        &self.app
    }

    /// A request: `GET`, `POST`... to `target` (path and query) with `headers` and a JSON `body` (`None`: no body).
    ///
    /// # Errors
    /// When the request itself is not valid HTTP (a header with a line break...).
    pub async fn send(&self, method: &str, target: &str, headers: &[(&str, &str)], body: Option<&Value>) -> Result<TestResponse, String> {
        let body = body.map_or_else(String::new, Value::to_string);
        let mut text = format!("{method} {target} HTTP/1.1\r\nHost: test\r\n");
        for (name, value) in headers {
            let _ = write!(text, "{name}: {value}\r\n");
        }
        if !body.is_empty() {
            let _ = write!(text, "Content-Type: application/json\r\nContent-Length: {}\r\n", body.len());
        }
        text.push_str("\r\n");
        let (head, _) = parse_head(text.as_bytes(), &HeadLimits::default())
            .map_err(|e| format!("the test request is not valid HTTP: {e:?}"))?
            .ok_or("the test request is not complete")?;
        let response = self.app.respond(&head, self.remote, &mut body.into_bytes()).await;
        let headers = response.headers().iter().map(|(n, v)| (n.to_ascii_lowercase(), v.to_owned())).collect();
        Ok(TestResponse { status: response.status(), headers, body: response.body().to_vec() })
    }

    /// `GET target`.
    ///
    /// # Errors
    /// See [`TestClient::send`].
    pub async fn get(&self, target: &str, headers: &[(&str, &str)]) -> Result<TestResponse, String> {
        self.send("GET", target, headers, None).await
    }

    /// `POST target` with a JSON body.
    ///
    /// # Errors
    /// See [`TestClient::send`].
    pub async fn post(&self, target: &str, headers: &[(&str, &str)], body: &Value) -> Result<TestResponse, String> {
        self.send("POST", target, headers, Some(body)).await
    }

    /// `PUT target` with a JSON body.
    ///
    /// # Errors
    /// See [`TestClient::send`].
    pub async fn put(&self, target: &str, headers: &[(&str, &str)], body: &Value) -> Result<TestResponse, String> {
        self.send("PUT", target, headers, Some(body)).await
    }

    /// `DELETE target`.
    ///
    /// # Errors
    /// See [`TestClient::send`].
    pub async fn delete(&self, target: &str, headers: &[(&str, &str)]) -> Result<TestResponse, String> {
        self.send("DELETE", target, headers, None).await
    }
}

/// A response seen by a [`TestClient`].
#[derive(Clone, Debug)]
pub struct TestResponse {
    /// The status code.
    pub status: u16,
    /// The header fields, names in lower case.
    pub headers: Vec<(String, String)>,
    /// The body.
    pub body: Vec<u8>,
}

impl TestResponse {
    /// The first value of a header field (any case).
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// The body as text.
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    /// The body as JSON (`Value::Null` when it is empty or not JSON).
    pub fn json(&self) -> Value {
        pso::json::parse_bytes(&self.body, pso::json::Limits::default()).unwrap_or(Value::Null)
    }
}

/// A PostgreSQL database created for one test run: `<PSO_DB_NAME>_test_<random>`, on the server of the given settings.
#[derive(Debug)]
pub struct TestDatabase {
    admin: DatabaseSettings,
    name: String,
}

impl TestDatabase {
    /// Creates the database when `PSO_DB_HOST` is set in the environment; `Ok(None)` when it is not, so a test that needs PostgreSQL
    /// can skip on a machine without one.
    ///
    /// # Errors
    /// When the server refuses the connection or the `CREATE DATABASE`.
    pub async fn create(settings: &Settings) -> Result<Option<TestDatabase>, String> {
        if std::env::var_os("PSO_DB_HOST").is_none() {
            return Ok(None);
        }
        let admin = settings.database.clone();
        if admin.name.is_empty() || !admin.name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Err(format!("PSO_DB_NAME '{}' must be letters, digits and _ to derive a test database from it", admin.name));
        }
        let suffix = random_hex(6).map_err(|e| e.to_string())?;
        let name = format!("{}_test_{suffix}", admin.name);
        let options = pso::data::ConnectOptions::new(&admin, "pso-testing").map_err(|e| e.to_string())?;
        let mut connection = pso::data::Connection::connect(&options).await.map_err(|e| e.to_string())?;
        // the name is letters, digits and _ (checked above) plus hex: safe to quote
        connection.batch(&format!("CREATE DATABASE \"{name}\"")).await.map_err(|e| e.to_string())?;
        connection.close().await;
        Ok(Some(TestDatabase { admin, name }))
    }

    /// The settings of the service, pointed at this database.
    pub fn settings(&self, settings: &Settings) -> Settings {
        let mut settings = settings.clone();
        settings.database.name.clone_from(&self.name);
        settings
    }

    /// The database's name.
    pub fn name(&self) -> &str {
        &self.name
    }

    /// Drops the database (the connections to it are ended first).
    ///
    /// # Errors
    /// When the server refuses.
    pub async fn drop_database(self) -> Result<(), String> {
        let options = pso::data::ConnectOptions::new(&self.admin, "pso-testing").map_err(|e| e.to_string())?;
        let mut connection = pso::data::Connection::connect(&options).await.map_err(|e| e.to_string())?;
        connection.batch(&format!("DROP DATABASE IF EXISTS \"{}\" WITH (FORCE)", self.name)).await.map_err(|e| e.to_string())?;
        connection.close().await;
        Ok(())
    }
}
