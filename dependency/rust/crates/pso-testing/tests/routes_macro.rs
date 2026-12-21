//! A `pso::routes!` table through the real pipeline: each route is served at its path under the prefix, with its own access rule.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;

use pso::http::app::App;
use pso::json::{Map, Value};
use pso::{HandlerResult, Request, Response, Router};
use pso_testing::{TestClient, TestIssuer, settings};

const ISSUER: &str = "https://idp.test";
const AUDIENCE: &str = "pso-api";

/// Answers with the route that ran and its `{id}`, so a test sees which row matched.
fn named(name: &str, request: &Request) -> Response {
    let mut body = Map::new();
    body.insert("route", Value::from(name));
    body.insert("id", Value::from(request.param("id").unwrap_or_default()));
    Response::ok(&Value::Object(body))
}

async fn list(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("list", &request))
}
async fn create(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("create", &request))
}
async fn find(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("find", &request))
}
async fn latest(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("latest", &request))
}
async fn remove(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("remove", &request))
}
async fn me(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("me", &request))
}
async fn status(_: Arc<()>, request: Request) -> HandlerResult {
    Ok(named("status", &request))
}

fn routes() -> Router<()> {
    pso::routes! {
        scopes = ["orders:read", "orders:write"];

        GET    "/orders"        scopes("orders:read")                 => list,
        POST   "/orders"        scopes("orders:write")                => create,
        GET    "/orders/{id}"   scopes("orders:read")                 => find,
        GET    "/orders/latest" scopes("orders:read")                 => latest,
        DELETE "/orders/{id}"   scopes("orders:write") roles("admin") => remove,
        GET    "/me"            authenticated                         => me,
        GET    "/status"        public                                => status,
    }
}

fn client(issuer: &Arc<TestIssuer>) -> TestClient<()> {
    let settings = settings(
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
    .unwrap();
    let authenticator = issuer.authenticator(&settings).unwrap();
    TestClient::new(App::builder(Arc::new(()), Arc::new(settings)).routes(routes()).authenticator(authenticator).build().unwrap())
}

fn bearer(issuer: &TestIssuer, scopes: &[&str], roles: &[&str]) -> String {
    let mut claims = Map::new();
    claims.insert("scope", Value::from(scopes.join(" ")));
    claims.insert("roles", Value::Array(roles.iter().map(|r| Value::from(*r)).collect()));
    format!("Bearer {}", issuer.token_with("ana", claims).unwrap())
}

fn route(r: &pso_testing::TestResponse) -> (u16, String, String) {
    let body = r.json();
    let text = |m: &str| body.get(m).and_then(Value::as_str).unwrap_or_default().to_owned();
    (r.status, text("route"), text("id"))
}

/// The `Authorization` header of a token.
fn with(token: &str) -> [(&'static str, &str); 1] {
    [("authorization", token)]
}

#[tokio::test]
async fn each_row_is_served_under_the_prefix_with_its_access_rule() {
    let issuer = Arc::new(TestIssuer::new(ISSUER, AUDIENCE).unwrap());
    let c = client(&issuer);
    let (read, write, admin) =
        (bearer(&issuer, &["orders:read"], &[]), bearer(&issuer, &["orders:write"], &[]), bearer(&issuer, &["orders:write"], &["admin"]));

    assert_eq!(route(&c.get("/api/orders", &with(&read)).await.unwrap()), (200, "list".to_owned(), String::new()));
    assert_eq!(route(&c.get("/api/orders/42", &with(&read)).await.unwrap()), (200, "find".to_owned(), "42".to_owned()));
    assert_eq!(route(&c.get("/api/orders/latest", &with(&read)).await.unwrap()).1, "latest", "a literal row beats a parameter row");
    assert_eq!(c.get("/api/orders", &with(&write)).await.unwrap().status, 403, "scopes(\"orders:read\") is required");

    assert_eq!(route(&c.post("/api/orders", &with(&write), &Value::Object(Map::new())).await.unwrap()).1, "create");
    assert_eq!(c.delete("/api/orders/7", &with(&write)).await.unwrap().status, 403, "the scope without the role is not enough");
    assert_eq!(route(&c.delete("/api/orders/7", &with(&admin)).await.unwrap()), (200, "remove".to_owned(), "7".to_owned()));

    assert_eq!(route(&c.get("/api/me", &with(&bearer(&issuer, &[], &[]))).await.unwrap()).1, "me", "authenticated: any valid token");
    assert_eq!(c.get("/api/me", &[]).await.unwrap().status, 401);
    assert_eq!(route(&c.get("/api/status", &[]).await.unwrap()).1, "status", "public: no token");
    assert_eq!(c.get("/api/orders", &[]).await.unwrap().status, 401);
}
