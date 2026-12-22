//! PSO Dispatch interoperability agent (Rust, pso-dispatch): publishes or consumes the events of
//! support/scripts/interop/dispatch/interop.events.json.
//!
//! Line protocol shared by every agent: READY | RECEIVED <json> | PUBLISHED <provider> | ERROR <code> <message>.
//! Environment: CL_PROVIDER (redis | rabbitmq | kafka), CL_MODE (consume|publish), CL_SOURCE, CL_GROUP, CL_TYPE, CL_PAYLOAD, CL_ID, CL_CORRELATION,
//! CL_TRUST_MODE, CL_EVENTS_DIR, PSO_TEST_REDIS_URL, PSO_TEST_RABBITMQ_URL, PSO_TEST_KAFKA_BROKERS, PSO_DISPATCH_SIGNING_KEY, PSO_DISPATCH_TRUST_KEY_<SERVICE>.

use std::collections::BTreeMap;
use std::io::Read;
use std::process::ExitCode;
use std::sync::Arc;

use pso_core::config::{LogFormat, LogLevel};
use pso_core::log::Logger;
use pso_dispatch::events::EventRegistry;
use pso_dispatch::{ConsumeContext, Dispatch, DispatchSettings, HandlerOptions, PublishOptions};
use pso_json::Value;

fn var(name: &str) -> String {
    std::env::var(name).unwrap_or_default()
}

fn dispatch() -> Result<Dispatch, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    for (k, v) in [
        ("PSO_DISPATCH_ENABLED", "true".to_owned()),
        ("PSO_DISPATCH_PROVIDER", var("CL_PROVIDER")),
        ("PSO_DISPATCH_TRUST_MODE", std::env::var("CL_TRUST_MODE").unwrap_or_else(|_| "off".to_owned())),
        ("PSO_DISPATCH_REDIS_URL", var("PSO_TEST_REDIS_URL")),
        ("PSO_DISPATCH_RABBITMQ_URL", var("PSO_TEST_RABBITMQ_URL")),
        ("PSO_DISPATCH_KAFKA_BROKERS", var("PSO_TEST_KAFKA_BROKERS")),
        ("PSO_DISPATCH_IDEMPOTENCY_STORE", "memory".to_owned()),
        ("PSO_DISPATCH_RETRY_INITIAL_DELAY_MS", "20".to_owned()),
    ] {
        env.insert(k.to_owned(), v);
    }
    let source = var("CL_SOURCE");
    let settings = DispatchSettings::from_env(&env, &source, false).map_err(|p| p.join("; "))?;
    let dir = std::env::var("CL_EVENTS_DIR").unwrap_or_else(|_| "/repo/support/scripts/interop/dispatch".to_owned());
    let registry = EventRegistry::from_dir(std::path::Path::new(&dir)).map_err(|e| e.to_string())?;
    // the protocol owns standard output: the logs go to standard error
    let logger = Arc::new(Logger::with_sink(&source, LogLevel::Warn, LogFormat::Json, Box::new(std::io::stderr())));
    Dispatch::from_settings(&source, settings, registry, logger).map_err(|e| e.to_string())
}

fn received(payload: &Value, context: &ConsumeContext) -> String {
    let e = &context.envelope;
    let out = pso_json::object! {
        "type" => e.event_type.as_str(),
        "id" => e.id.as_str(),
        "source" => e.source.as_str(),
        "correlationId" => e.correlation_id.as_str(),
        "version" => i64::from(e.version),
        "verifiedSource" => context.verified_source.clone().map_or(Value::Null, Value::from),
        "payload" => payload.clone(),
        "canonical" => payload.sorted().to_json_string(),
    };
    format!("RECEIVED {}", out.to_json_string())
}

async fn consume(d: &Dispatch) -> Result<(), String> {
    for event in ["it.user-created", "it.order-placed"] {
        let options = HandlerOptions { group: Some(var("CL_GROUP")), ..HandlerOptions::default() };
        d.handle(event, options, |payload: Value, context: ConsumeContext| async move {
            println!("{}", received(&payload, &context));
            Ok(())
        })
        .map_err(|e| e.to_string())?;
    }
    d.start(true).await.map_err(|e| e.to_string())?;
    println!("READY");
    // until standard input closes
    let _ = tokio::task::spawn_blocking(|| std::io::stdin().read_to_end(&mut Vec::new())).await;
    d.stop().await;
    Ok(())
}

async fn publish(d: &Dispatch) {
    let payload = match pso_json::parse(&var("CL_PAYLOAD")) {
        Ok(payload) => payload,
        Err(e) => return println!("ERROR PSO_INTEROP_PAYLOAD {e:?}"),
    };
    let options = PublishOptions { id: Some(var("CL_ID")), correlation_id: Some(var("CL_CORRELATION")), ..PublishOptions::default() };
    match d.start(false).await {
        Ok(()) => match d.publish(&var("CL_TYPE"), payload, options).await {
            Ok(_) => println!("PUBLISHED {}", var("CL_PROVIDER")),
            Err(e) => println!("ERROR {} {}", e.code, e.message),
        },
        Err(e) => println!("ERROR {} {}", e.code, e.message),
    }
    d.stop().await;
}

#[tokio::main]
async fn main() -> ExitCode {
    let d = match dispatch() {
        Ok(d) => d,
        Err(e) => {
            println!("ERROR PSO_INTEROP_START {e}");
            return ExitCode::FAILURE;
        }
    };
    if var("CL_MODE") == "consume" {
        if let Err(e) = consume(&d).await {
            println!("ERROR PSO_INTEROP_CONSUME {e}");
            return ExitCode::FAILURE;
        }
    } else {
        publish(&d).await;
    }
    ExitCode::SUCCESS
}
