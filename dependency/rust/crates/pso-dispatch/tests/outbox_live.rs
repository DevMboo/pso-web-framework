//! The transactional outbox against a real PostgreSQL. Run when `PSO_TEST_PG_PASSWORD` is set (user `postgres`, a server without
//! TLS on `PSO_TEST_PG_PLAIN_PORT`, default 55433); without it every test returns at once.
#![allow(clippy::unwrap_used, clippy::panic)]

use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use pso_core::config::{DatabaseSettings, LogFormat, LogLevel, Secret, SslMode};
use pso_core::log::Logger;
use pso_data::{ConnectOptions, Connection, Pool};
use pso_dispatch::events::EventRegistry;
use pso_dispatch::idempotency::Idempotency;
use pso_dispatch::outbox::{OutboxRelay, RelaySettings, TABLE_SQL, list_failed, replay_failed};
use pso_dispatch::transport::Transport;
use pso_dispatch::transport::memory::MemoryTransport;
use pso_dispatch::transport::redis::RedisTransport;
use pso_dispatch::trust::{DispatchTrust, TrustMode};
use pso_dispatch::{Dispatch, DispatchSettings, PublishOptions};
use pso_json::Value;

const DECLARATION: &str = r#"{"events": [{"name": "orders.placed", "version": 1, "channel": "orders", "key": "orderId",
  "schema": {"type": "object", "required": ["orderId"], "properties": {"orderId": {"type": "string"}}}}]}"#;
const KEY: &str = "outbox-test-signing-key-0123456789abcdef";

fn settings(database: &str) -> Option<DatabaseSettings> {
    let password = std::env::var("PSO_TEST_PG_PASSWORD").ok()?;
    let port = std::env::var("PSO_TEST_PG_PLAIN_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(55433);
    Some(DatabaseSettings {
        host: std::env::var("PSO_TEST_PG_PLAIN_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned()),
        port,
        name: database.to_owned(),
        user: "postgres".to_owned(),
        password: Secret::new(password.as_str()),
        ssl_mode: SslMode::Disable,
        pool_size: 4,
    })
}

/// A database of its own with the outbox table (tests run in parallel), or `None` without a server.
async fn database() -> Option<Pool> {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let admin = settings("postgres")?;
    let name = format!("pso_outbox_{}_{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst));
    let mut db = Connection::connect(&ConnectOptions::new(&admin, "pso-outbox-test").unwrap()).await.unwrap();
    db.batch(&format!("DROP DATABASE IF EXISTS {name}")).await.unwrap();
    db.batch(&format!("CREATE DATABASE {name}")).await.unwrap();
    let pool = Pool::new(ConnectOptions::new(&settings(&name).unwrap(), "pso-outbox-test").unwrap(), 4);
    pool.get().await.unwrap().batch(TABLE_SQL).await.unwrap();
    Some(pool)
}

fn quiet() -> Arc<Logger> {
    Arc::new(Logger::with_sink("test", LogLevel::Error, LogFormat::Json, Box::new(std::io::sink())))
}

fn dispatch(transport: Transport) -> Dispatch {
    let mut registry = EventRegistry::new();
    registry.add_document(&pso_json::parse(DECLARATION).unwrap(), "orders.events.json").unwrap();
    let trust = DispatchTrust::new(TrustMode::Permissive, Some(KEY), &[]);
    let settings = DispatchSettings { trust, ..DispatchSettings::default() };
    Dispatch::new("orders", settings, transport, registry, Idempotency::memory(), quiet())
}

fn fast(max_attempts: u32) -> RelaySettings {
    RelaySettings { batch_size: 50, max_attempts, poll: Duration::from_millis(20), backoff: Duration::from_millis(1) }
}

async fn store(d: &Dispatch, pool: &Pool, order: &str, commit: bool) -> String {
    let mut db = pool.get().await.unwrap();
    let mut tx = db.transaction().await.unwrap();
    let id = d.store(&mut tx, "orders.placed", pso_json::object! { "orderId" => order }, &PublishOptions::default()).await.unwrap();
    if commit {
        tx.commit().await.unwrap();
    } else {
        tx.rollback().await.unwrap();
    }
    id
}

async fn scalar(pool: &Pool, sql: &str) -> i64 {
    pool.get().await.unwrap().query_one(sql, &[]).await.unwrap().get(0).unwrap()
}

#[tokio::test]
async fn a_committed_event_is_relayed_once_with_its_stored_bytes_and_a_signature() {
    let Some(pool) = database().await else { return };
    let shared = Arc::new(MemoryTransport::new());
    let d = dispatch(Transport::Memory(Arc::clone(&shared)));
    let id = store(&d, &pool, "o-1", true).await;

    let relay = OutboxRelay::new(d.clone(), pool.clone(), fast(20));
    assert_eq!(relay.relay_once().await.unwrap(), 1);
    assert_eq!(relay.relay_once().await.unwrap(), 0, "a published row is not published again");

    let published = shared.published();
    assert_eq!(published.len(), 1);
    let (channel, body, headers) = &published[0];
    assert_eq!(channel, "orders");
    let stored: String =
        pool.get().await.unwrap().query_one("SELECT envelope FROM pso_outbox WHERE id = $1", &[&id]).await.unwrap().get(0).unwrap();
    assert_eq!(body, stored.as_bytes(), "the relay sends the stored bytes, unchanged");
    assert_eq!(headers.get("x-pso-signature"), d.signature_headers("orders", body).get("x-pso-signature"));
    assert!(headers.contains_key("x-pso-signature"));
    let envelope = pso_dispatch::envelope::Envelope::parse(body, 1 << 20).unwrap();
    assert_eq!(envelope.id, id);
    assert_eq!(scalar(&pool, "SELECT count(*) FROM pso_outbox WHERE published_at IS NOT NULL").await, 1);
    assert_eq!(relay.counts().relayed, 1);
}

#[tokio::test]
async fn a_rolled_back_event_is_never_stored_nor_relayed() {
    let Some(pool) = database().await else { return };
    let shared = Arc::new(MemoryTransport::new());
    let d = dispatch(Transport::Memory(Arc::clone(&shared)));
    store(&d, &pool, "o-1", false).await;
    assert_eq!(scalar(&pool, "SELECT count(*) FROM pso_outbox").await, 0);
    assert_eq!(OutboxRelay::new(d, pool, fast(20)).relay_once().await.unwrap(), 0);
    assert_eq!(shared.published().len(), 0);
}

#[tokio::test]
async fn an_undeclared_event_is_refused_before_anything_is_written() {
    let Some(pool) = database().await else { return };
    let d = dispatch(Transport::Memory(Arc::new(MemoryTransport::new())));
    let mut db = pool.get().await.unwrap();
    let mut tx = db.transaction().await.unwrap();
    let e = d.store(&mut tx, "orders.lost", Value::Null, &PublishOptions::default()).await.unwrap_err();
    assert_eq!(e.code, "PSO_DISPATCH_UNKNOWN_EVENT");
    let e = d.store(&mut tx, "orders.placed", pso_json::object! { "total" => 1_i64 }, &PublishOptions::default()).await.unwrap_err();
    assert_eq!(e.code, "PSO_DISPATCH_SCHEMA");
}

#[tokio::test]
async fn failures_back_off_then_give_up_and_an_operator_replays_the_row() {
    let Some(pool) = database().await else { return };
    // a broker nobody listens on: every publish fails
    let unreachable = RedisTransport::new("redis://127.0.0.1:1", None, "outbox-test").unwrap();
    let d = dispatch(Transport::Redis(unreachable));
    let id = store(&d, &pool, "o-1", true).await;

    let relay = OutboxRelay::new(d.clone(), pool.clone(), fast(2));
    assert_eq!(relay.relay_once().await.unwrap(), 0);
    let row = pool
        .get()
        .await
        .unwrap()
        .query_one(
            "SELECT attempts, last_error, failed_at IS NULL AS pending, next_attempt_at > created_at AS later FROM pso_outbox WHERE id = $1",
            &[&id],
        )
        .await
        .unwrap();
    assert_eq!(row.get::<i32>("attempts").unwrap(), 1);
    assert!(row.get::<String>("last_error").unwrap().starts_with("PSO_DISPATCH_"));
    assert!(row.get::<bool>("pending").unwrap());
    assert!(row.get::<bool>("later").unwrap(), "the next attempt is backed off");

    tokio::time::sleep(Duration::from_millis(20)).await; // the 2 ms back-off is due
    relay.relay_once().await.unwrap();
    assert_eq!(relay.counts().gave_up, 1);
    let failed = list_failed(&mut pool.get().await.unwrap(), 10).await.unwrap();
    assert_eq!(failed.len(), 1);
    assert_eq!((failed[0].id.as_str(), failed[0].channel.as_str(), failed[0].attempts), (id.as_str(), "orders", 2));
    assert!(failed[0].failed_at >= failed[0].created_at);
    assert_eq!(relay.relay_once().await.unwrap(), 0, "a failed row is not retried");

    let result = replay_failed(&mut pool.get().await.unwrap(), Some(&[id.clone(), "unknown".to_owned()]), &quiet()).await.unwrap();
    assert_eq!(result.replayed, vec![id.clone()]);
    assert_eq!(result.skipped, vec!["unknown".to_owned()]);
    assert_eq!(scalar(&pool, "SELECT count(*) FROM pso_outbox WHERE attempts = 0 AND failed_at IS NULL AND last_error IS NULL").await, 1);
    assert_eq!(list_failed(&mut pool.get().await.unwrap(), 10).await.unwrap().len(), 0);
    let again = replay_failed(&mut pool.get().await.unwrap(), None, &quiet()).await.unwrap();
    assert!(again.replayed.is_empty(), "a pending row is not replayed");
}

#[tokio::test]
async fn concurrent_relays_never_publish_a_row_twice() {
    let Some(pool) = database().await else { return };
    let shared = Arc::new(MemoryTransport::new());
    let d = dispatch(Transport::Memory(Arc::clone(&shared)));
    let mut ids = BTreeSet::new();
    for i in 0..40 {
        ids.insert(store(&d, &pool, &format!("o-{i}"), true).await);
    }
    let small = RelaySettings { batch_size: 7, ..fast(20) };
    let relays: Vec<OutboxRelay> = (0..3).map(|_| OutboxRelay::new(d.clone(), pool.clone(), small)).collect();
    for r in &relays {
        r.start();
    }
    for _ in 0..500 {
        if shared.published().len() >= 40 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for r in &relays {
        r.stop().await;
    }
    let published: Vec<String> =
        shared.published().iter().map(|(_, body, _)| pso_dispatch::envelope::Envelope::parse(body, 1 << 20).unwrap().id).collect();
    assert_eq!(published.len(), 40, "every row exactly once");
    assert_eq!(published.iter().cloned().collect::<BTreeSet<_>>(), ids);
    assert_eq!(scalar(&pool, "SELECT count(*) FROM pso_outbox WHERE published_at IS NULL").await, 0);
    assert_eq!(relays.iter().map(|r| r.counts().relayed).sum::<u64>(), 40);
}

#[tokio::test]
async fn a_durable_channel_event_commits_with_the_data_and_is_relayed_with_its_id() {
    const CHANNELS: &str = r#"{"events": [{"name": "channels.publish", "version": 1, "channel": "channels-events", "key": "channel",
      "schema": {"type": "object", "required": ["v", "id", "type", "channel", "ts", "source", "payload"]}}]}"#;
    let Some(pool) = database().await else { return };
    let shared = Arc::new(MemoryTransport::new());
    let mut registry = EventRegistry::new();
    registry.add_document(&pso_json::parse(CHANNELS).unwrap(), "channels.events.json").unwrap();
    let d = Dispatch::new(
        "catalog",
        DispatchSettings::default(),
        Transport::Memory(Arc::clone(&shared)),
        registry,
        Idempotency::memory(),
        quiet(),
    );
    let payload = || pso_json::object! { "productId" => "p-1" };
    let mut db = pool.get().await.unwrap();
    // a rollback discards it
    let mut tx = db.transaction().await.unwrap();
    d.store_channel(&mut tx, "products", "product.updated", payload(), &PublishOptions::default()).await.unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(scalar(&pool, "SELECT count(*) FROM pso_outbox").await, 0);
    // a refused message writes nothing, and the transaction stays usable
    let mut tx = db.transaction().await.unwrap();
    let e = d.store_channel(&mut tx, "products", "product.updated", Value::Null, &PublishOptions::default()).await.unwrap_err();
    assert_eq!(e.code, "PSO_CHANNEL_INVALID_PAYLOAD");
    let options = PublishOptions { id: Some("evt-products-0001".to_owned()), ..PublishOptions::default() };
    let id = d.store_channel(&mut tx, "products", "product.updated", payload(), &options).await.unwrap();
    tx.commit().await.unwrap();
    drop(db);
    assert_eq!(id, "evt-products-0001");
    let key: String = pool.get().await.unwrap().query_one("SELECT event_key FROM pso_outbox", &[]).await.unwrap().get(0).unwrap();
    assert_eq!(key, "products", "the channel orders the events of one channel");

    assert_eq!(OutboxRelay::new(d, pool, fast(20)).relay_once().await.unwrap(), 1);
    let published = shared.published();
    let envelope = pso_dispatch::envelope::Envelope::parse(&published[0].1, 1 << 20).unwrap();
    assert_eq!(
        (published[0].0.as_str(), envelope.event_type.as_str(), envelope.source.as_str()),
        ("channels-events", "channels.publish", "catalog")
    );
    let m = &envelope.payload;
    assert_eq!(m.get("id").and_then(Value::as_str), Some("evt-products-0001"));
    assert_eq!(
        (m.get("channel").and_then(Value::as_str), m.get("type").and_then(Value::as_str)),
        (Some("products"), Some("product.updated"))
    );
    assert_eq!(m.get("payload"), Some(&payload()));
}
