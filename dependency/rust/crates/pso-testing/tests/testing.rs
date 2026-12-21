//! PSO Testing: the test issuer against the real verifier, and the in-process client through the real pipeline.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;

use pso::http::app::App;
use pso::http::{Access, Request, Response, Router};
use pso::json::{Map, Value};
use pso_testing::{TestClient, TestIssuer, settings};

const ISSUER: &str = "https://idp.test";
const AUDIENCE: &str = "pso-api";

fn jwt_settings() -> pso::Settings {
    settings(
        "orders",
        &[
            ("PSO_SERVICE_PREFIX", "/api"),
            ("PSO_JWT_ISSUER", ISSUER),
            ("PSO_JWT_AUDIENCE", AUDIENCE),
            ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
            ("PSO_JWT_ALGORITHMS", "ES256"),
            ("PSO_LOG_LEVEL", "error"),
        ],
    )
    .unwrap()
}

fn client(issuer: &Arc<TestIssuer>) -> TestClient<()> {
    let settings = jwt_settings();
    let authenticator = issuer.authenticator(&settings).unwrap();
    let routes = Router::new()
        .get("/whoami", Access::scopes(&["orders:read"]), |_: Arc<()>, request: Request| async move {
            let mut body = Map::new();
            body.insert("subject", Value::from(request.principal().map_or_else(String::new, |p| p.subject.clone())));
            Ok(Response::ok(&Value::Object(body)))
        })
        .post("/echo", Access::public(), |_: Arc<()>, request: Request| async move { Ok(Response::ok(&request.json::<Value>()?)) });
    let app = App::builder(Arc::new(()), Arc::new(settings)).routes(routes).authenticator(authenticator).build().unwrap();
    TestClient::new(app)
}

#[tokio::test]
async fn a_test_token_passes_the_real_verifier_with_its_scopes() {
    let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
    let client = client(&issuer);
    let token = format!("Bearer {}", issuer.token("ana", &["orders:read"]).unwrap());
    let r = client.get("/api/whoami", &[("authorization", &token)]).await.unwrap();
    assert_eq!(r.status, 200, "{}", r.text());
    assert_eq!(r.json().get("subject").and_then(Value::as_str), Some("ana"));

    let without_scope = format!("Bearer {}", issuer.token("ana", &["orders:write"]).unwrap());
    assert_eq!(client.get("/api/whoami", &[("authorization", &without_scope)]).await.unwrap().status, 403);
    let r = client.get("/api/whoami", &[]).await.unwrap();
    assert_eq!(r.status, 401);
    assert_eq!(r.header("content-type"), Some("application/problem+json"));
}

#[tokio::test]
async fn the_verifier_still_checks_audience_expiry_and_the_key() {
    let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
    let client = client(&issuer);
    let other_audience = TestIssuer::new(ISSUER, "someone-else").unwrap();
    let token = format!("Bearer {}", other_audience.token("ana", &["orders:read"]).unwrap());
    // signed with another key (same key id): the signature does not verify
    assert_eq!(client.get("/api/whoami", &[("authorization", &token)]).await.unwrap().status, 401);

    let mut expired = Map::new();
    expired.insert("scope", Value::from("orders:read"));
    expired.insert("exp", Value::from(pso::Timestamp::now().unix_seconds() - 3600));
    let token = format!("Bearer {}", issuer.token_with("ana", expired).unwrap());
    assert_eq!(client.get("/api/whoami", &[("authorization", &token)]).await.unwrap().status, 401);

    let mut wrong_audience = Map::new();
    wrong_audience.insert("scope", Value::from("orders:read"));
    wrong_audience.insert("aud", Value::from("someone-else"));
    let token = format!("Bearer {}", issuer.token_with("ana", wrong_audience).unwrap());
    assert_eq!(client.get("/api/whoami", &[("authorization", &token)]).await.unwrap().status, 401);
}

#[tokio::test]
async fn bodies_go_through_the_real_parser() {
    let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
    let client = client(&issuer);
    let mut body = Map::new();
    body.insert("a", Value::from(1));
    let r = client.post("/api/echo", &[], &Value::Object(body)).await.unwrap();
    assert_eq!(r.status, 200);
    assert_eq!(r.json().get("a").and_then(Value::as_i64), Some(1));
    // an unknown path is not revealed to an anonymous client
    assert_eq!(client.send("GET", "/api/missing", &[], None).await.unwrap().status, 401);
}

#[test]
fn settings_refuse_a_bad_configuration_with_its_message() {
    let error = settings("orders", &[("PSO_ENV", "staging")]).unwrap_err();
    assert!(error.contains("PSO_ENV"), "{error}");
}
