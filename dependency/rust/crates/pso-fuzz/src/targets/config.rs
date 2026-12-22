//! The configuration loader: every `PSO_*` variable a service reads at start.

use std::collections::BTreeMap;
use std::path::Path;

use pso_core::config::{Settings, normalize_prefix};

/// The variables the loader reads. A line of input that is not `NAME=value` sets the variable its first byte picks.
const VARIABLES: &[&str] = &[
    "HOST",
    "PORT",
    "PSO_ENV",
    "PSO_SERVICE_NAME",
    "PSO_SERVICE_PREFIX",
    "PSO_DB_HOST",
    "PSO_DB_PORT",
    "PSO_DB_NAME",
    "PSO_DB_USER",
    "PSO_DB_PASSWORD",
    "DB_PASSWORD",
    "PSO_DB_SSLMODE",
    "PSO_DB_POOL_SIZE",
    "PSO_JWT_ISSUER",
    "PSO_JWT_AUDIENCE",
    "PSO_JWT_JWKS_URI",
    "PSO_JWT_ALGORITHMS",
    "PSO_JWT_ROLES_CLAIM",
    "PSO_JWT_CLOCK_SKEW_SECONDS",
    "PSO_JWT_JWKS_CA_FILE",
    "PSO_JWT_JWKS_PRIVATE_HOSTS",
    "PSO_TLS_CERT_FILE",
    "PSO_TLS_KEY_FILE",
    "PSO_TLS_CLIENT_CA_FILE",
    "PSO_TLS_CLIENT_AUTH",
    "PSO_CORS_ALLOWED_ORIGINS",
    "PSO_HTTP_MAX_BODY_BYTES",
    "PSO_RATE_LIMIT_ENABLED",
    "PSO_RATE_LIMIT_LIMIT",
    "PSO_RATE_LIMIT_WINDOW_SECONDS",
    "PSO_RATE_LIMIT_BURST",
    "PSO_RATE_LIMIT_TRUSTED_PROXIES",
    "PSO_CORRELATION_HEADER",
    "PSO_LOG_LEVEL",
    "PSO_LOG_FORMAT",
    "PSO_SECRET_FILES",
    "PSO_DISPATCH_ENABLED",
    "PSO_UPSTREAM_BILLING",
    "PSO_JWT_REVOCATION_FILE",
    "PSO_JWT_INTROSPECTION_URI",
    "PSO_OAUTH_TOKEN_URI",
    "PSO_JWT_REVOCATION_RELOAD_SECONDS",
    "PSO_JWT_INTROSPECTION_CLIENT_ID",
    "PSO_JWT_INTROSPECTION_CLIENT_SECRET",
    "PSO_JWT_INTROSPECTION_ON_FAILURE",
    "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS",
];

/// The variables whose values are secrets.
const SECRETS: &[&str] = &["PSO_DB_PASSWORD", "DB_PASSWORD", "PSO_JWT_INTROSPECTION_CLIENT_SECRET"];

/// The loader on an environment built from the input (one variable per line). Properties:
///
/// - `secret`: a refusal never shows the value of a secret: the problems name variables, never values (checked by loading again
///   without the secret, so a word the messages use anyway is not mistaken for a leak);
/// - `prefix`: an accepted prefix is canonical (normalizing it again changes nothing);
/// - `production`: a production configuration always has the JWT settings.
///
/// # Errors
/// The property that was broken.
pub fn config(data: &[u8]) -> Result<String, String> {
    let env = environment(data);
    // a directory that does not exist: PSO_SECRET_FILES then names files that cannot be read, a refusal like any other
    let secrets_dir = Path::new("pso-fuzz-no-secrets");
    match Settings::load(&env, secrets_dir, Some("pso-fuzz")) {
        Ok(settings) => {
            if normalize_prefix(&settings.prefix).as_deref() != Ok(settings.prefix.as_str()) {
                return Err(format!("prefix: the accepted prefix {:?} is not canonical", settings.prefix));
            }
            if settings.production() && settings.jwt.is_none() {
                return Err("production: a production configuration without the JWT settings".to_owned());
            }
            Ok(format!("loaded production {} tls {}", settings.production(), settings.tls.cert_file.is_some()))
        }
        Err(error) => {
            let text = error.to_string();
            for &name in SECRETS {
                let Some(value) = env.get(name).filter(|v| v.trim().len() >= 6) else { continue };
                if text.contains(value.as_str()) {
                    let mut without = env.clone();
                    without.remove(name);
                    let other = Settings::load(&without, secrets_dir, Some("pso-fuzz")).err().map_or_else(String::new, |e| e.to_string());
                    if !other.contains(value.as_str()) {
                        return Err(format!("secret: a refusal shows the value of {name}"));
                    }
                }
            }
            // the label is the variable of the first problem: "PSO_DB_PORT: ..." -> "PSO_DB_PORT"
            let first = error.problems.first().map_or("", |p| p.split([':', ' ']).next().unwrap_or(""));
            Ok(format!("refused {} {first}", error.problems.len().min(3)))
        }
    }
}

fn environment(data: &[u8]) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    for line in data.split(|&b| b == b'\n') {
        let text = String::from_utf8_lossy(line);
        if let Some((name, value)) = text.split_once('=') {
            env.insert(name.to_owned(), value.to_owned());
        } else if let Some((&pick, rest)) = line.split_first() {
            env.insert(VARIABLES[usize::from(pick) % VARIABLES.len()].to_owned(), String::from_utf8_lossy(rest).into_owned());
        }
    }
    env
}

/// The tokens the loader gives a meaning to.
pub const DICTIONARY: &[&[u8]] = &[
    b"PSO_ENV=production\n",
    b"PSO_SERVICE_PREFIX=",
    b"PSO_DB_PASSWORD=",
    b"PSO_SECRET_FILES=",
    b"PSO_JWT_JWKS_URI=",
    b"https://",
    b"http://",
    b"127.0.0.1",
    b"[::1]",
    b"169.254.169.254",
    b":443",
    b"/catalog",
    b"//",
    b"/../",
    b"%2e",
    b"*",
    b",",
    b"true",
    b"false",
    b"0",
    b"65536",
    b"4294967296",
    b"require",
    b"verify-full",
    b"ES256,RS256",
    b"HS256",
];

/// Valid configurations, and refused ones.
pub fn config_seeds() -> Vec<Vec<u8>> {
    [
        "PORT=8080\nHOST=127.0.0.1\nPSO_SERVICE_PREFIX=/catalog",
        "PSO_ENV=production\nPSO_JWT_ISSUER=https://idp.example.com/realms/main\nPSO_JWT_AUDIENCE=catalog\nPSO_JWT_JWKS_URI=https://idp.example.com/jwks",
        "PSO_DB_HOST=db\nPSO_DB_PORT=5432\nPSO_DB_USER=app\nPSO_DB_PASSWORD=s3cret-value-123\nPSO_DB_SSLMODE=verify-full\nPSO_DB_POOL_SIZE=0",
        "PSO_JWT_JWKS_URI=http://idp/jwks\nPSO_JWT_ALGORITHMS=HS256\nPSO_JWT_CLOCK_SKEW_SECONDS=999",
        "PSO_CORS_ALLOWED_ORIGINS=*\nPSO_RATE_LIMIT_LIMIT=0\nPSO_HTTP_MAX_BODY_BYTES=99999999999",
        "PSO_SERVICE_PREFIX=/Catalog/\nPSO_CORRELATION_HEADER=X Bad\nPSO_LOG_LEVEL=trace",
        "PSO_SECRET_FILES=PSO_DB_PASSWORD,../x\nPSO_TLS_CERT_FILE=/a.pem\nPSO_TLS_CLIENT_AUTH=require",
        "PSO_DISPATCH_ENABLED=true\nPSO_UPSTREAM_BILLING=billing:8443",
        "PORT=99999\nPSO_DB_PASSWORD=port-99999-secret",
    ]
    .iter()
    .map(|s| s.as_bytes().to_vec())
    .collect()
}
