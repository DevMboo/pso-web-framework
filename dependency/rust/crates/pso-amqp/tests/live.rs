//! Against a running `RabbitMQ`, when `PSO_TEST_RABBITMQ_URL` names one (`amqp://user:password@127.0.0.1:5672`); skipped otherwise.

use std::time::Duration;

use pso_amqp::{AmqpError, AmqpUrl, Confirm, Connection, FieldValue, Options, Properties};

fn url() -> Option<AmqpUrl> {
    std::env::var("PSO_TEST_RABBITMQ_URL").ok().and_then(|text| AmqpUrl::parse(&text).ok())
}

fn unique(label: &str) -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("pso-test.{label}.{nanos}")
}

const WAIT: Duration = Duration::from_secs(5);

#[tokio::test]
async fn publishes_with_confirms_and_consumes_with_acks() -> Result<(), AmqpError> {
    let Some(url) = url() else { return Ok(()) };
    let connection = Connection::connect(&url, &Options::default()).await?;
    let channel = connection.channel().await?;
    channel.confirm_select().await?;
    let exchange = unique("exchange");
    let queue = unique("queue");
    channel.exchange_declare(&exchange, "topic").await?;
    assert_eq!(channel.queue_declare(&queue, Vec::new()).await?, 0);
    channel.queue_bind(&queue, &exchange, "#").await?;

    let properties = Properties {
        content_type: Some("application/json".to_owned()),
        delivery_mode: Some(2),
        message_id: Some("m-1".to_owned()),
        headers: Some(vec![("x-pso-signature".to_owned(), FieldValue::LongStr(b"v1=abc".to_vec()))]),
        ..Properties::default()
    };
    let body = br#"{"type":"user.created"}"#;
    assert_eq!(channel.publish(&exchange, "user.created", true, properties.clone(), body, WAIT).await?, Confirm::Ack);
    // nothing bound for this routing key on the default exchange: the mandatory message comes back
    assert_eq!(channel.publish("", &unique("nowhere"), true, Properties::default(), b"x", WAIT).await?, Confirm::Returned);
    // the channel stays usable after a return
    assert_eq!(channel.publish(&exchange, "user.created", true, Properties::default(), b"second", WAIT).await?, Confirm::Ack);
    assert_eq!(channel.queue_depth(&queue).await?, 2);

    let consumer = connection.channel().await?;
    consumer.qos(1).await?;
    let (tag, mut deliveries) = consumer.consume(&queue).await?;
    let first = tokio::time::timeout(WAIT, deliveries.recv()).await.ok().flatten().ok_or(AmqpError::Timeout)?;
    assert_eq!(first.body, body);
    assert_eq!(first.routing_key, "user.created");
    assert_eq!(first.properties.message_id.as_deref(), Some("m-1"));
    assert_eq!(first.properties.delivery_mode, Some(2));
    let signature = first.properties.headers.as_ref().and_then(|h| h.iter().find(|(k, _)| k == "x-pso-signature")).map(|(_, v)| v.clone());
    assert_eq!(signature, Some(FieldValue::LongStr(b"v1=abc".to_vec())));
    assert!(!first.redelivered);
    // prefetch 1: the second waits until the first is settled; a nack with requeue delivers the first again
    consumer.nack(first.delivery_tag, true).await?;
    let again = tokio::time::timeout(WAIT, deliveries.recv()).await.ok().flatten().ok_or(AmqpError::Timeout)?;
    assert_eq!(again.body, body);
    assert!(again.redelivered);
    consumer.ack(again.delivery_tag).await?;
    let second = tokio::time::timeout(WAIT, deliveries.recv()).await.ok().flatten().ok_or(AmqpError::Timeout)?;
    assert_eq!(second.body, b"second");
    consumer.ack(second.delivery_tag).await?;
    consumer.cancel(&tag).await?;
    assert_eq!(channel.queue_depth(&queue).await?, 0);
    consumer.close().await;
    channel.close().await;
    connection.close().await;
    assert!(connection.closed().is_some());
    Ok(())
}

#[tokio::test]
async fn a_missing_queue_closes_only_its_channel() -> Result<(), AmqpError> {
    let Some(url) = url() else { return Ok(()) };
    let connection = Connection::connect(&url, &Options::default()).await?;
    let probe = connection.channel().await?;
    let missing = probe.queue_depth(&unique("missing")).await;
    assert!(missing.as_ref().is_err_and(AmqpError::is_not_found), "{missing:?}");
    assert!(probe.closed().is_some());
    // the connection and its other channels go on
    let other = connection.channel().await?;
    let queue = unique("after");
    other.queue_declare(&queue, Vec::new()).await?;
    // declaring it again with other arguments is refused (406) and ends that channel only
    let conflict = other.queue_declare(&queue, vec![("x-message-ttl".to_owned(), FieldValue::I32(1000))]).await;
    assert!(matches!(conflict, Err(AmqpError::ChannelClosed { code: 406, .. })), "{conflict:?}");
    assert!(connection.closed().is_none());
    connection.close().await;
    Ok(())
}

#[tokio::test]
async fn ttl_queues_dead_letter_to_the_main_queue() -> Result<(), AmqpError> {
    let Some(url) = url() else { return Ok(()) };
    let connection = Connection::connect(&url, &Options::default()).await?;
    let channel = connection.channel().await?;
    channel.confirm_select().await?;
    let main = unique("main");
    let retry = format!("{main}.retry.200");
    channel.queue_declare(&main, Vec::new()).await?;
    let arguments = vec![
        ("x-message-ttl".to_owned(), FieldValue::I32(200)),
        ("x-dead-letter-exchange".to_owned(), FieldValue::LongStr(Vec::new())),
        ("x-dead-letter-routing-key".to_owned(), FieldValue::LongStr(main.clone().into_bytes())),
    ];
    channel.queue_declare(&retry, arguments).await?;
    assert_eq!(channel.publish("", &retry, true, Properties::default(), b"later", WAIT).await?, Confirm::Ack);
    let (_, mut deliveries) = channel.consume(&main).await?;
    let back = tokio::time::timeout(WAIT, deliveries.recv()).await.ok().flatten().ok_or(AmqpError::Timeout)?;
    assert_eq!(back.body, b"later");
    channel.ack(back.delivery_tag).await?;
    connection.close().await;
    Ok(())
}

#[tokio::test]
async fn large_bodies_are_split_into_frames_and_joined_again() -> Result<(), AmqpError> {
    let Some(url) = url() else { return Ok(()) };
    let connection = Connection::connect(&url, &Options::default()).await?;
    let channel = connection.channel().await?;
    channel.confirm_select().await?;
    let queue = unique("large");
    channel.queue_declare(&queue, Vec::new()).await?;
    let body: Vec<u8> = (0..700_000u32).map(|i| u8::try_from(i % 251).unwrap_or(0)).collect();
    assert_eq!(channel.publish("", &queue, true, Properties::default(), &body, WAIT).await?, Confirm::Ack);
    let (_, mut deliveries) = channel.consume(&queue).await?;
    let got = tokio::time::timeout(WAIT, deliveries.recv()).await.ok().flatten().ok_or(AmqpError::Timeout)?;
    assert_eq!(got.body.len(), body.len());
    assert!(got.body == body);
    channel.ack(got.delivery_tag).await?;
    connection.close().await;
    Ok(())
}

#[tokio::test]
async fn concurrent_publishes_on_one_connection_are_all_confirmed() -> Result<(), AmqpError> {
    let Some(url) = url() else { return Ok(()) };
    let connection = Connection::connect(&url, &Options::default()).await?;
    let queue = unique("many");
    let setup = connection.channel().await?;
    setup.queue_declare(&queue, Vec::new()).await?;
    let mut tasks = Vec::new();
    for worker in 0..4 {
        let channel = connection.channel().await?;
        channel.confirm_select().await?;
        let queue = queue.clone();
        tasks.push(tokio::spawn(async move {
            for n in 0..50 {
                let body = format!("{worker}-{n}");
                let confirm = channel.publish("", &queue, true, Properties::default(), body.as_bytes(), WAIT).await?;
                if confirm != Confirm::Ack {
                    return Err(AmqpError::Protocol(format!("{confirm:?}")));
                }
            }
            Ok::<(), AmqpError>(())
        }));
    }
    for task in tasks {
        task.await.map_err(|e| AmqpError::Protocol(e.to_string()))??;
    }
    assert_eq!(setup.queue_depth(&queue).await?, 200);
    connection.close().await;
    Ok(())
}

#[tokio::test]
async fn wrong_credentials_and_hosts_fail_clearly() {
    let Some(url) = url() else { return };
    let text = format!("amqp://{}:wrong-password@{}:{}", url.username, url.host, url.port);
    let wrong = AmqpUrl::parse(&text).ok();
    let refused = match wrong {
        Some(u) => Connection::connect(&u, &Options::default()).await.err(),
        None => None,
    };
    assert!(matches!(refused, Some(AmqpError::Auth(_))), "{refused:?}");
    assert!(!refused.map_or_else(String::new, |e| e.to_string()).contains("wrong-password"));
    let vhost = AmqpUrl::parse(&format!("amqp://{}:{}/no-such-vhost", url.host, url.port)).ok();
    let missing = match vhost {
        Some(u) => Connection::connect(&u, &Options::default()).await.err(),
        None => None,
    };
    assert!(matches!(missing, Some(AmqpError::Auth(_))), "{missing:?}");
    let nobody = AmqpUrl::parse("amqp://127.0.0.1:1").ok();
    let unreachable = match nobody {
        Some(u) => Connection::connect(&u, &Options::default()).await.err(),
        None => None,
    };
    assert!(matches!(unreachable, Some(AmqpError::Unavailable(_))), "{unreachable:?}");
}

#[tokio::test]
async fn heartbeats_keep_an_idle_connection_open() -> Result<(), AmqpError> {
    let Some(base) = url() else { return Ok(()) };
    let Ok(url) = AmqpUrl::parse(&format!("{}?heartbeat=1", base_text())) else { return Ok(()) };
    let _ = base;
    let connection = Connection::connect(&url, &Options::default()).await?;
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert_eq!(connection.closed(), None);
    let channel = connection.channel().await?;
    channel.queue_declare(&unique("alive"), Vec::new()).await?;
    connection.close().await;
    Ok(())
}

fn base_text() -> String {
    std::env::var("PSO_TEST_RABBITMQ_URL").unwrap_or_default()
}
