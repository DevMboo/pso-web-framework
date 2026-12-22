//! PSO Dispatch in a service built by `pso::Service`: the events of `dispatch/`, the handle in the context, the readiness check and the
//! `/metrics` series.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::sync::{Arc, Mutex};

use pso::http::{Access, Request, Response, Router};
use pso::json::Value;
use pso::{Dispatch, DispatchSettings, PublishOptions, Service};
use pso_testing::{TestClient, TestIssuer, settings};

const EVENTS: &str = r#"{"events": [{"name": "orders.placed", "version": 1, "channel": "orders", "key": "orderId",
  "schema": {"type": "object", "required": ["orderId"], "properties": {"orderId": {"type": "string"}}}}]}"#;

fn service_settings() -> pso::Settings {
    settings(
        "orders",
        &[
            ("PSO_JWT_ISSUER", "https://idp.test"),
            ("PSO_JWT_AUDIENCE", "pso-api"),
            ("PSO_JWT_JWKS_URI", "https://idp.test/jwks"),
            ("PSO_JWT_ALGORITHMS", "ES256"),
            ("PSO_LOG_LEVEL", "error"),
        ],
    )
    .unwrap()
}

fn events_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pso-dispatch-facade-{label}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("orders.events.json"), EVENTS).unwrap();
    dir
}

#[tokio::test]
async fn an_enabled_dispatch_is_in_the_context_the_readiness_and_the_metrics() {
    let s = service_settings();
    let issuer = Arc::new(TestIssuer::new("https://idp.test", "pso-api").unwrap());
    let authenticator = issuer.authenticator(&s).unwrap();
    let handed: Arc<Mutex<Option<Dispatch>>> = Arc::new(Mutex::new(None));
    let sink = Arc::clone(&handed);
    let app = Service::new("orders")
        .settings(s)
        .authenticator(authenticator)
        .events(events_dir("ready"))
        .dispatch_settings(DispatchSettings { enabled: true, ..DispatchSettings::default() })
        .build(move |context| {
            let dispatch = context.dispatch.clone().unwrap();
            *sink.lock().unwrap() = Some(dispatch.clone());
            let routes = Router::new().post("/orders", Access::public(), |d: Arc<Dispatch>, _: Request| async move {
                let r = d.publish("orders.placed", pso::json::object! { "orderId" => "o-1" }, PublishOptions::default()).await;
                Ok(Response::ok(&pso::json::object! { "published" => r.is_ok() }))
            });
            (dispatch, routes)
        })
        .await
        .unwrap();
    let client = TestClient::new(app);
    let r = client.post("/orders", &[], &Value::Null).await.unwrap();
    assert_eq!(r.json().get("published").and_then(Value::as_bool), Some(true), "{}", r.text());

    let ready = client.get("/health/ready", &[]).await.unwrap().json();
    let check = ready.get("checks").and_then(|c| c.get("dispatch")).unwrap();
    assert_eq!(check.get("status").and_then(Value::as_str), Some("UP"));

    let metrics = client.get("/metrics", &[]).await.unwrap().text();
    assert!(metrics.contains("pso_dispatch_published_total{service=\"orders\"} 1"), "{metrics}");
    assert!(metrics.contains("pso_http_requests_total"), "the service's own series stay");
    assert!(handed.lock().unwrap().is_some());
}

#[tokio::test]
async fn a_disabled_dispatch_is_absent() {
    let s = service_settings();
    let issuer = Arc::new(TestIssuer::new("https://idp.test", "pso-api").unwrap());
    let authenticator = issuer.authenticator(&s).unwrap();
    let app = Service::new("orders")
        .settings(s)
        .authenticator(authenticator)
        .dispatch_settings(DispatchSettings::default())
        .build(|context| {
            assert!(context.dispatch.is_none());
            ((), Router::new())
        })
        .await
        .unwrap();
    let client = TestClient::new(app);
    let ready = client.get("/health/ready", &[]).await.unwrap().json();
    assert!(ready.get("checks").and_then(|c| c.get("dispatch")).is_none());
    assert!(!client.get("/metrics", &[]).await.unwrap().text().contains("pso_dispatch_"));
}

#[tokio::test]
async fn invalid_dispatch_settings_stop_the_start_with_every_problem() {
    let s = service_settings();
    let issuer = Arc::new(TestIssuer::new("https://idp.test", "pso-api").unwrap());
    let authenticator = issuer.authenticator(&s).unwrap();
    let mut env = std::collections::BTreeMap::new();
    env.insert("PSO_DISPATCH_ENABLED".to_owned(), "true".to_owned());
    env.insert("PSO_DISPATCH_PROVIDER".to_owned(), "kafka".to_owned());
    let problems = DispatchSettings::from_env(&env, "orders", false).unwrap_err();
    assert!(problems.iter().any(|p| p.starts_with("PSO_DISPATCH_KAFKA_BROKERS")), "{problems:?}");
    // through the service, an event folder with a broken declaration stops the start
    let dir = events_dir("broken");
    std::fs::write(dir.join("orders.events.json"), r#"{"events": [{"name": "Not A Name"}]}"#).unwrap();
    let e = Service::new("orders")
        .settings(s)
        .authenticator(authenticator)
        .events(dir)
        .dispatch_settings(DispatchSettings { enabled: true, ..DispatchSettings::default() })
        .build(|_| ((), Router::new()))
        .await
        .err()
        .unwrap();
    assert!(e.0.contains("orders.events.json"), "{e}");
}

fn register_placed(dispatch: &Dispatch, _: &pso::Context) -> Result<(), pso::DispatchError> {
    dispatch.handle("orders.placed", pso::HandlerOptions::default(), |_: Value, _: pso::ConsumeContext| async { Ok(()) })
}

fn register_unknown(dispatch: &Dispatch, _: &pso::Context) -> Result<(), pso::DispatchError> {
    dispatch.handle("orders.unknown", pso::HandlerOptions::default(), |_: Value, _: pso::ConsumeContext| async { Ok(()) })
}

#[tokio::test]
async fn the_service_registers_its_consumers_and_an_undeclared_one_stops_the_start() {
    let enabled = || DispatchSettings { enabled: true, ..DispatchSettings::default() };
    let s = service_settings();
    let issuer = Arc::new(TestIssuer::new("https://idp.test", "pso-api").unwrap());
    let handed: Arc<Mutex<Option<Dispatch>>> = Arc::new(Mutex::new(None));
    let sink = Arc::clone(&handed);
    Service::new("orders")
        .authenticator(issuer.authenticator(&s).unwrap())
        .settings(s)
        .events(events_dir("consumers"))
        .dispatch_settings(enabled())
        .consumers(register_placed)
        .build(move |context| {
            *sink.lock().unwrap() = context.dispatch.clone();
            ((), Router::new())
        })
        .await
        .unwrap();
    let dispatch = handed.lock().unwrap().clone().unwrap();
    assert_eq!(dispatch.consumers().len(), 1, "{:?}", dispatch.consumers());

    let s = service_settings();
    let e = Service::new("orders")
        .authenticator(issuer.authenticator(&s).unwrap())
        .settings(s)
        .events(events_dir("unknown"))
        .dispatch_settings(enabled())
        .consumers(register_unknown)
        .build(|_| ((), Router::new()))
        .await
        .err()
        .unwrap();
    assert!(e.0.contains("orders.unknown"), "{e}");
}
