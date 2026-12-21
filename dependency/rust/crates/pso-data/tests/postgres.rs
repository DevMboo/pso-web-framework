//! Against a real PostgreSQL. Run when `PSO_TEST_PG_PASSWORD` is set (user `postgres`):
//!
//! * `PSO_TEST_PG_PORT`: a server with TLS on, its certificate issued by the authority in `PSO_TEST_PG_CA` for `localhost` and
//!   `127.0.0.1`;
//! * `PSO_TEST_PG_PLAIN_PORT` (and `PSO_TEST_PG_PLAIN_HOST`, default `127.0.0.1`): a server without TLS.
//!
//! Without them every test returns at once (a machine without Docker still runs the rest of the suite).
#![allow(clippy::unwrap_used, clippy::panic)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use pso_core::config::{DatabaseSettings, Secret, SslMode};
use pso_core::{Decimal, Timestamp, Uuid};
use pso_data::migrate::{Migration, load_dir, migrate};
use pso_data::{ConnectOptions, Connection, DataError, Pool};
use pso_http::app::ReadinessCheck;
use pso_json::Value;

struct Env {
    password: String,
    port: u16,
    plain_port: u16,
    plain_host: String,
    ca: PathBuf,
}

fn env() -> Option<Env> {
    let password = std::env::var("PSO_TEST_PG_PASSWORD").ok()?;
    let port = |name: &str, default: u16| std::env::var(name).ok().and_then(|p| p.parse().ok()).unwrap_or(default);
    Some(Env {
        password,
        port: port("PSO_TEST_PG_PORT", 55432),
        plain_port: port("PSO_TEST_PG_PLAIN_PORT", 55433),
        plain_host: std::env::var("PSO_TEST_PG_PLAIN_HOST").unwrap_or_else(|_| "127.0.0.1".to_owned()),
        ca: PathBuf::from(std::env::var("PSO_TEST_PG_CA").unwrap_or_default()),
    })
}

fn settings(env: &Env, host: &str, port: u16, database: &str, ssl_mode: SslMode) -> DatabaseSettings {
    DatabaseSettings {
        host: host.to_owned(),
        port,
        name: database.to_owned(),
        user: "postgres".to_owned(),
        password: Secret::new(env.password.as_str()),
        ssl_mode,
        pool_size: 2,
    }
}

async fn connect(env: &Env, mode: SslMode, ca: Option<&std::path::Path>) -> Result<Connection, DataError> {
    let options = ConnectOptions::with_root_cert(&settings(env, "localhost", env.port, "postgres", mode), "pso-data-test", ca)?;
    Connection::connect(&options).await
}

/// A database of its own for a test (tests run in parallel).
async fn database(env: &Env, label: &str) -> String {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let name = format!("pso_test_{label}_{}_{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst));
    let mut admin = connect(env, SslMode::Disable, None).await.unwrap();
    admin.batch(&format!("DROP DATABASE IF EXISTS {name}")).await.unwrap();
    admin.batch(&format!("CREATE DATABASE {name}")).await.unwrap();
    name
}

async fn open(env: &Env, name: &str) -> Connection {
    let options =
        ConnectOptions::with_root_cert(&settings(env, "127.0.0.1", env.port, name, SslMode::Disable), "pso-data-test", None).unwrap();
    Connection::connect(&options).await.unwrap()
}

#[tokio::test]
async fn every_ssl_mode_behaves_like_libpq() {
    let Some(env) = env() else { return };
    assert!(!connect(&env, SslMode::Disable, None).await.unwrap().is_encrypted());
    assert!(connect(&env, SslMode::Prefer, None).await.unwrap().is_encrypted());
    assert!(connect(&env, SslMode::Require, None).await.unwrap().is_encrypted());
    assert!(connect(&env, SslMode::VerifyCa, Some(&env.ca)).await.unwrap().is_encrypted());
    assert!(connect(&env, SslMode::VerifyFull, Some(&env.ca)).await.unwrap().is_encrypted());

    let stranger = pso_test_pki::Pki::new("pg-stranger");
    let error = connect(&env, SslMode::VerifyFull, Some(&stranger.path("ca.pem"))).await.unwrap_err();
    assert!(matches!(error, DataError::Tls(_)), "a certificate of another authority: {error}");
    assert!(matches!(connect(&env, SslMode::VerifyCa, Some(&stranger.path("ca.pem"))).await, Err(DataError::Tls(_))));

    let plain =
        |mode| ConnectOptions::with_root_cert(&settings(&env, &env.plain_host, env.plain_port, "postgres", mode), "t", None).unwrap();
    assert!(!Connection::connect(&plain(SslMode::Prefer)).await.unwrap().is_encrypted());
    assert!(matches!(Connection::connect(&plain(SslMode::Require)).await, Err(DataError::Tls(_))));
}

#[tokio::test]
async fn a_wrong_password_is_an_authentication_failure() {
    let Some(env) = env() else { return };
    let mut s = settings(&env, "127.0.0.1", env.port, "postgres", SslMode::Disable);
    s.password = Secret::new("wrong");
    let error = Connection::connect(&ConnectOptions::with_root_cert(&s, "t", None).unwrap()).await.unwrap_err();
    assert!(matches!(error, DataError::Auth(_)), "{error}");
    assert!(!error.to_string().contains("wrong"), "the password never appears in a message");
}

#[tokio::test]
async fn values_round_trip_and_parameters_stay_data() {
    let Some(env) = env() else { return };
    let mut db = open(&env, "postgres").await;
    db.batch(
        "CREATE TEMP TABLE t (id uuid, name text, price numeric(12,2), active boolean, n bigint, small smallint, at timestamptz, \
         doc jsonb, raw bytea, ratio double precision, note text)",
    )
    .await
    .unwrap();
    let id = Uuid::new_v4().unwrap();
    let name = "Robert'); DROP TABLE t;--";
    let price: Decimal = "12.50".parse().unwrap();
    let at: Timestamp = "2026-12-21T10:00:00.123Z".parse().unwrap();
    let doc = pso_json::object! { "a" => vec![1_i64, 2], "b" => "é" };
    let raw = vec![0u8, 1, 255];
    let none: Option<String> = None;
    let inserted = db
        .execute(
            "INSERT INTO t VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
            &[&id, &name, &price, &true, &9_007_199_254_740_993_i64, &7_i16, &at, &doc, &raw, &0.1_f64, &none],
        )
        .await
        .unwrap();
    assert_eq!(inserted, 1);
    let row = db.query_one("SELECT * FROM t WHERE name = $1", &[&name]).await.unwrap();
    assert_eq!(row.get::<Uuid>("id").unwrap(), id);
    assert_eq!(row.get::<String>("name").unwrap(), name, "the injection attempt is stored as text");
    assert_eq!(row.get::<Decimal>("price").unwrap().to_string(), "12.50");
    assert!(row.get::<bool>("active").unwrap());
    assert_eq!(row.get::<i64>("n").unwrap(), 9_007_199_254_740_993, "beyond 2^53 exactly");
    assert_eq!(row.get::<i16>("small").unwrap(), 7);
    assert_eq!(row.get::<Timestamp>("at").unwrap(), at);
    assert_eq!(row.get::<Value>("doc").unwrap(), doc);
    assert_eq!(row.get::<Vec<u8>>("raw").unwrap(), raw);
    assert!((row.get::<f64>("ratio").unwrap() - 0.1).abs() < f64::EPSILON);
    assert_eq!(row.get::<Option<String>>("note").unwrap(), None);
    assert!(row.get::<String>("note").is_err(), "NULL into a non-Option");
    assert!(row.get::<i64>("name").is_err(), "a text column is not an integer");
    assert!(row.get::<String>("missing").is_err());
    assert_eq!(db.query("SELECT 1 FROM t", &[]).await.unwrap().len(), 1, "the table survived");
}

#[tokio::test]
async fn errors_leave_the_session_usable_and_map_to_problems() {
    let Some(env) = env() else { return };
    let mut db = open(&env, "postgres").await;
    db.batch("CREATE TEMP TABLE u (sku text CONSTRAINT uk_u_sku UNIQUE)").await.unwrap();
    db.execute("INSERT INTO u VALUES ($1)", &[&"A"]).await.unwrap();
    let duplicate = db.execute("INSERT INTO u VALUES ($1)", &[&"A"]).await.unwrap_err();
    assert!(duplicate.is_unique_violation());
    assert_eq!(duplicate.constraint(), Some("uk_u_sku"));
    assert_eq!(duplicate.to_problem().status(), 409);
    let syntax = db.query("SELEC 1", &[]).await.unwrap_err();
    assert_eq!(syntax.code(), Some("42601"));
    assert_eq!(syntax.to_problem().status(), 500);
    assert!(!db.is_broken());
    assert_eq!(db.query_one("SELECT count(*) AS n FROM u", &[]).await.unwrap().get::<i64>("n").unwrap(), 1);
    assert!(matches!(db.query_one("SELECT 1 WHERE false", &[]).await, Err(DataError::NoRows)));
    assert!(matches!(db.query_opt("SELECT 1 UNION ALL SELECT 2", &[]).await, Err(DataError::TooManyRows)));
}

#[tokio::test]
async fn transactions_commit_or_roll_back() {
    let Some(env) = env() else { return };
    let mut db = open(&env, "postgres").await;
    db.batch("CREATE TEMP TABLE x (n int)").await.unwrap();
    let mut tx = db.transaction().await.unwrap();
    tx.execute("INSERT INTO x VALUES (1)", &[]).await.unwrap();
    tx.commit().await.unwrap();
    {
        let mut tx = db.transaction().await.unwrap();
        tx.execute("INSERT INTO x VALUES (2)", &[]).await.unwrap();
        // dropped without commit (an early return with `?`)
    }
    let mut tx = db.transaction().await.unwrap();
    tx.execute("INSERT INTO x VALUES (3)", &[]).await.unwrap();
    tx.rollback().await.unwrap();
    let rows = db.query("SELECT n FROM x ORDER BY n", &[]).await.unwrap();
    let values: Vec<i32> = rows.iter().map(|r| r.get("n").unwrap()).collect();
    assert_eq!(values, [1]);
}

#[tokio::test]
async fn the_pool_bounds_the_sessions_and_reports_readiness() {
    let Some(env) = env() else { return };
    let options =
        ConnectOptions::with_root_cert(&settings(&env, "127.0.0.1", env.port, "postgres", SslMode::Prefer), "pool", None).unwrap();
    let pool = Pool::new(options, 2).with_acquire_timeout(Duration::from_millis(300));
    let a = pool.get().await.unwrap();
    let b = pool.get().await.unwrap();
    assert!(matches!(pool.get().await, Err(DataError::PoolTimeout)));
    drop(a);
    let mut c = pool.get().await.unwrap();
    assert!(c.is_encrypted(), "a reused or new session, over TLS");
    assert_eq!(c.query_one("SELECT 2 AS n", &[]).await.unwrap().get::<i32>("n").unwrap(), 2);
    drop((b, c));
    assert_eq!(pool.check().await, (true, "ok".to_owned()));

    let dead = ConnectOptions::with_root_cert(&settings(&env, "127.0.0.1", 9, "postgres", SslMode::Disable), "pool", None).unwrap();
    let (up, detail) = Pool::new(dead, 1).check().await;
    assert!(!up);
    assert_eq!(detail, "the database is unavailable", "no internal detail in the readiness body");
}

fn write(dir: &std::path::Path, file: &str, sql: &str) {
    std::fs::write(dir.join(file), sql).unwrap();
}

#[tokio::test]
async fn migrations_are_applied_once_and_append_only() {
    let Some(env) = env() else { return };
    let name = database(&env, "migrate").await;
    let dir = std::env::temp_dir().join(&name);
    std::fs::create_dir_all(&dir).unwrap();
    write(&dir, "V1__create_items.sql", "CREATE TABLE items (id bigint PRIMARY KEY, name text NOT NULL);\r\n");
    write(&dir, "V2__add_price.sql", "ALTER TABLE items ADD COLUMN price numeric(12,2);\nCREATE INDEX ix_items_name ON items (name);");
    write(&dir, "README.md", "ignored");
    let mut db = open(&env, &name).await;
    assert_eq!(migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap(), [1, 2]);
    assert_eq!(migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap(), Vec::<i64>::new(), "nothing twice");

    write(&dir, "V3__broken.sql", "CREATE TABLE ok_part (n int); SELECT * FROM missing_table;");
    let error = migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap_err();
    assert!(error.to_string().contains("V3__broken failed"), "{error}");
    assert!(db.query("SELECT 1 FROM ok_part", &[]).await.is_err(), "a failed migration leaves nothing behind");
    std::fs::remove_file(dir.join("V3__broken.sql")).unwrap();

    write(&dir, "V1__create_items.sql", "CREATE TABLE items (id bigint PRIMARY KEY);");
    let error = migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap_err();
    assert!(error.to_string().contains("append-only"), "{error}");
    write(&dir, "V1__create_items.sql", "CREATE TABLE items (id bigint PRIMARY KEY, name text NOT NULL);\n");

    write(&dir, "V4__later.sql", "SELECT 1;");
    assert_eq!(migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap(), [4]);
    write(&dir, "V3__late.sql", "SELECT 1;");
    let error = migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap_err();
    assert!(error.to_string().contains("older than the last applied"), "{error}");
    std::fs::remove_file(dir.join("V3__late.sql")).unwrap();
    std::fs::remove_file(dir.join("V4__later.sql")).unwrap();
    let error = migrate(&mut db, &load_dir(&dir).unwrap()).await.unwrap_err();
    assert!(error.to_string().contains("file is missing"), "{error}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn replicas_starting_together_apply_each_migration_once() {
    let Some(env) = env() else { return };
    let name = database(&env, "replicas").await;
    let migrations: Vec<Migration> = (1..=5)
        .map(|v| Migration::new(&format!("V{v}__step.sql"), &format!("CREATE TABLE step_{v} (n int); SELECT pg_sleep(0.05);")).unwrap())
        .collect();
    let (mut a, mut b) = (open(&env, &name).await, open(&env, &name).await);
    let (ra, rb) = tokio::join!(migrate(&mut a, &migrations), migrate(&mut b, &migrations));
    let mut all = [ra.unwrap(), rb.unwrap()].concat();
    all.sort_unstable();
    assert_eq!(all, [1, 2, 3, 4, 5], "every version applied exactly once between the two");
}
