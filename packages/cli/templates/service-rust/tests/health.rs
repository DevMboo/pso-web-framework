//! The service starts and answers its liveness endpoint through the real pipeline. No database is needed: the routes are built without
//! the migrations, and liveness does not ask the database (readiness does).
#![allow(clippy::unwrap_used, clippy::panic, reason = "a test fails by panicking")]

use pso_testing::{TestClient, settings};

#[tokio::test]
async fn the_service_is_alive() {
    let settings = settings("{{name}}", &[("PSO_SERVICE_PREFIX", "{{prefix}}"), ("PSO_LOG_LEVEL", "error")]).unwrap();
    let app = pso::Service::new("{{name}}").settings(settings).build(app::routes).await.unwrap();
    let r = TestClient::new(app).get("/health/live", &[]).await.unwrap();
    assert_eq!(r.status, 200, "{}", r.text());
    assert_eq!(r.header("content-type"), Some("application/json"));
}
