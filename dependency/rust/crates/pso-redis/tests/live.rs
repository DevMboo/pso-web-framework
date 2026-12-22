//! Against a real Redis: `PSO_TEST_REDIS_URL=redis://:password@127.0.0.1:port` (skipped, and said so, when it is not set).
#![allow(clippy::unwrap_used, clippy::panic, clippy::print_stderr)]

use std::time::Duration;

use pso_redis::{Client, Connection, Options, RedisError, RedisUrl, Reply};

fn url() -> Option<RedisUrl> {
    if let Ok(text) = std::env::var("PSO_TEST_REDIS_URL") {
        return Some(RedisUrl::parse(&text).unwrap());
    }
    eprintln!("PSO_TEST_REDIS_URL is not set: the live Redis tests are skipped");
    None
}

fn unique(prefix: &str) -> String {
    format!("pso-test:{prefix}:{}", std::process::id())
}

#[tokio::test]
async fn commands_round_trip_with_authentication() {
    let Some(url) = url() else { return };
    let client = Client::new(url, Options { client_name: Some("pso-redis-test".to_owned()), ..Options::default() });
    assert_eq!(client.command(&[b"PING"]).await.unwrap(), Reply::Status("PONG".to_owned()));
    let key = unique("kv");
    let value = vec![0u8, 13, 10, 255, b'x'];
    client.command(&[b"SET", key.as_bytes(), &value, b"PX", b"60000"]).await.unwrap();
    assert_eq!(client.command(&[b"GET", key.as_bytes()]).await.unwrap(), Reply::Bulk(value), "binary values survive");
    assert!(client.command(&[b"GET", b"pso-test:missing"]).await.unwrap().is_nil());
    let big = vec![b'a'; 2 * 1024 * 1024];
    client.command(&[b"SET", key.as_bytes(), &big]).await.unwrap();
    assert_eq!(client.command(&[b"STRLEN", key.as_bytes()]).await.unwrap(), Reply::Integer(2 * 1024 * 1024));
    assert_eq!(
        client.command(&[b"GET", key.as_bytes()]).await.unwrap().as_bytes().map(<[u8]>::len),
        Some(2 * 1024 * 1024),
        "a reply larger than one read"
    );
    let err = client.command(&[b"NOSUCHCOMMAND"]).await.unwrap_err();
    assert!(matches!(err, RedisError::Server(ref m) if m.starts_with("ERR")), "{err:?}");
    assert_eq!(client.command(&[b"PING"]).await.unwrap(), Reply::Status("PONG".to_owned()), "a server error leaves the connection usable");
    client.command(&[b"DEL", key.as_bytes()]).await.unwrap();
}

#[tokio::test]
async fn a_wrong_password_is_an_authentication_error() {
    let Some(url) = url() else { return };
    let wrong = RedisUrl::parse(&format!("redis://:not-the-password@{}:{}", url.host, url.port)).unwrap();
    let err = Connection::connect(&wrong, &Options::default()).await.unwrap_err();
    assert!(matches!(err, RedisError::Auth(_)), "{err:?}");
    assert!(!err.to_string().contains("not-the-password"));
    let none = RedisUrl::parse(&format!("redis://{}:{}", url.host, url.port)).unwrap();
    let mut connection = Connection::connect(&none, &Options::default()).await.unwrap();
    let err = connection.command(&[b"GET", b"x"]).await.unwrap_err();
    assert!(err.is_server("NOAUTH"), "{err:?}");
}

#[tokio::test]
async fn a_command_past_its_deadline_breaks_the_connection() {
    let Some(url) = url() else { return };
    let mut connection = Connection::connect(&url, &Options::default()).await.unwrap();
    let key = unique("blocked");
    let err = connection.command_within(&[b"BLPOP", key.as_bytes(), b"5"], Duration::from_millis(200)).await.unwrap_err();
    assert_eq!(err, RedisError::Timeout);
    assert!(connection.is_broken(), "the reply may still arrive: the connection is not used again");
    assert!(connection.command(&[b"PING"]).await.is_err());
}

#[tokio::test]
async fn the_database_number_is_selected() {
    let Some(url) = url() else { return };
    let base = format!("redis://:{}@{}:{}", "rust-test-pass", url.host, url.port);
    let db3 = Client::new(RedisUrl::parse(&format!("{base}/3")).unwrap(), Options::default());
    let db0 = Client::new(RedisUrl::parse(&base).unwrap(), Options::default());
    let key = unique("db");
    db3.command(&[b"SET", key.as_bytes(), b"three", b"PX", b"60000"]).await.unwrap();
    assert!(db0.command(&[b"GET", key.as_bytes()]).await.unwrap().is_nil());
    assert_eq!(db3.command(&[b"GET", key.as_bytes()]).await.unwrap().as_text(), Some("three"));
}

#[tokio::test]
async fn an_unreachable_server_fails_fast() {
    let url = RedisUrl::parse("redis://127.0.0.1:1").unwrap();
    let err = Connection::connect(&url, &Options { connect_timeout: Duration::from_secs(2), ..Options::default() }).await.unwrap_err();
    assert!(matches!(err, RedisError::Unavailable(_) | RedisError::Timeout), "{err:?}");
}
