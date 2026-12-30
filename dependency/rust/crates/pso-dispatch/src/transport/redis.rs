//! Redis Streams, wire-identical to the TypeScript, Java, .NET, PHP and Python transports.
//!
//! A stream entry holds `envelope` (the canonical bytes), `key` (optional) and `h:<header>` per transport header. Consumers read with
//! consumer groups (`XREADGROUP`), acknowledge with `XACK` only after the engine finished, and take over entries a crashed consumer left
//! pending with `XAUTOCLAIM`. Delayed redelivery uses the group's sorted set and retry stream with the scripts every runtime runs.
//! Never Pub/Sub.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use pso_core::log::Logger;
use pso_core::{Timestamp, Uuid};
use pso_json::Value;
use pso_redis::{Client, Connection, Options, RedisError, RedisUrl, Reply};
use tokio::sync::{Notify, Semaphore};

use super::{Delivery, Headers, Health, OnMessage, Outgoing, PublishResult, Subscription, SubscriptionHandle, Token};
use crate::DispatchError;
use crate::retry::{redis_delayed_key, redis_retry_stream};

const LOG: &str = "pso.dispatch";
const ACK: &str = "XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates";

/// Delayed redelivery, scheduling: `ZADD` into the group's delay set and `XACK` of the delivery, in one atomic step.
const SCHEDULE: &str = "redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
return redis.call('XACK', KEYS[2], ARGV[3], ARGV[4])";

/// Delayed redelivery, moving: due members of the delay set into the group's retry stream, each exactly once.
const MOVE: &str = "local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
local moved = 0
for _, m in ipairs(due) do
  if redis.call('ZREM', KEYS[1], m) == 1 then
    local a = cjson.decode(m)
    local args = {KEYS[2], 'MAXLEN', '~', ARGV[3], '*'}
    for i = 2, #a do args[#args + 1] = a[i] end
    redis.call('XADD', unpack(args))
    moved = moved + 1
  end
end
return moved";

fn connect_error(e: &RedisError) -> DispatchError {
    DispatchError::new("PSO_DISPATCH_CONNECT", format!("cannot connect to Redis ({})", kind(e)))
}

/// A short reason that is safe to log: the kind of failure, never an address or the server's text.
fn kind(e: &RedisError) -> &'static str {
    match e {
        RedisError::Unavailable(_) => "unavailable",
        RedisError::Timeout => "timeout",
        RedisError::Tls(_) => "tls",
        RedisError::Auth(_) => "authentication",
        RedisError::Protocol(_) => "protocol",
        RedisError::Server(_) => "server error",
    }
}

fn now_ms() -> u64 {
    u64::try_from(Timestamp::now().unix_millis()).unwrap_or(0)
}

/// Creates a consumer group from the start of its stream; `false` when it existed already.
async fn create_group(client: &Client, stream: &str, group: &str, mkstream: bool) -> Result<bool, DispatchError> {
    let mut args: Vec<&[u8]> = vec![b"XGROUP", b"CREATE", stream.as_bytes(), group.as_bytes(), b"0"];
    if mkstream {
        args.push(b"MKSTREAM");
    }
    match client.command(&args).await {
        Ok(_) => Ok(true),
        Err(e) if e.is_server("BUSYGROUP") => Ok(false),
        Err(RedisError::Server(m)) if m.contains("requires the key to exist") => Err(DispatchError::new(
            "PSO_DISPATCH_TOPOLOGY_MISSING",
            format!("stream \"{stream}\" does not exist and stream creation is \"require\""),
        )),
        Err(e) => Err(DispatchError::new("PSO_DISPATCH_SUBSCRIBE", format!("cannot create the consumer group ({})", kind(&e)))),
    }
}

/// The Redis Streams transport.
pub struct RedisTransport {
    client: Arc<Client>,
    consumer: String,
    max_length: u64,
    min_idle: Duration,
    block: Duration,
    create_streams: bool,
}

impl std::fmt::Debug for RedisTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RedisTransport").field("url", self.client.url()).field("consumer", &self.consumer).finish_non_exhaustive()
    }
}

impl RedisTransport {
    /// A transport for `url`; `client_name` labels its connections in `CLIENT LIST`.
    ///
    /// # Errors
    /// `PSO_DISPATCH_CONNECT` when the URL cannot be used, or no random consumer name can be made.
    pub fn new(url: &str, ca_file: Option<&str>, client_name: &str) -> Result<RedisTransport, DispatchError> {
        let url = RedisUrl::parse(url).map_err(|e| DispatchError::new("PSO_DISPATCH_CONNECT", format!("PSO_DISPATCH_REDIS_URL: {e}")))?;
        let options = Options {
            ca_file: ca_file.map(Into::into),
            ca_setting: "PSO_DISPATCH_REDIS_CA_FILE",
            client_name: Some(client_name.to_owned()),
            ..Options::default()
        };
        let suffix = pso_core::ids::random_hex(4)
            .map_err(|_| DispatchError::new("PSO_DISPATCH_CONNECT", "the system random generator is unavailable"))?;
        Ok(RedisTransport {
            client: Arc::new(Client::new(url, options)),
            consumer: format!("c-{}-{suffix}", std::process::id()),
            max_length: 100_000,
            min_idle: Duration::from_secs(60),
            block: Duration::from_secs(2),
            create_streams: true,
        })
    }

    /// Entries pending longer than this in another consumer are taken over (a consumer that crashed).
    #[must_use]
    pub fn with_min_idle(mut self, min_idle: Duration) -> RedisTransport {
        self.min_idle = min_idle;
        self
    }

    pub(crate) async fn connect(&self) -> Result<(), DispatchError> {
        self.client.command(&[b"PING"]).await.map(|_| ()).map_err(|e| connect_error(&e))
    }

    pub(crate) async fn publish(
        &self,
        message: Outgoing<'_>,
        id: Option<&str>,
        timeout: Option<Duration>,
    ) -> Result<PublishResult, DispatchError> {
        let max = self.max_length.to_string();
        let mut args: Vec<Vec<u8>> =
            vec![b"XADD".to_vec(), message.channel.as_bytes().to_vec(), b"MAXLEN".to_vec(), b"~".to_vec(), max.into_bytes(), b"*".to_vec()];
        args.push(b"envelope".to_vec());
        args.push(message.body.to_vec());
        if let Some(key) = message.key.filter(|k| !k.is_empty()) {
            args.push(b"key".to_vec());
            args.push(key.as_bytes().to_vec());
        }
        for (name, value) in message.headers {
            args.push(format!("h:{name}").into_bytes());
            args.push(value.as_bytes().to_vec());
        }
        let refs: Vec<&[u8]> = args.iter().map(Vec::as_slice).collect();
        let sent = self.client.command(&refs);
        let reply = match timeout {
            Some(limit) => tokio::time::timeout(limit, sent)
                .await
                .map_err(|_| DispatchError::new("PSO_DISPATCH_TIMEOUT", format!("publish to {} timed out", message.channel)))?,
            None => sent.await,
        };
        let position = match reply {
            Ok(r) => r.as_text().map(str::to_owned),
            Err(RedisError::Timeout) => {
                return Err(DispatchError::new("PSO_DISPATCH_TIMEOUT", format!("publish to {} timed out", message.channel)));
            }
            Err(e) => {
                return Err(DispatchError::new(
                    "PSO_DISPATCH_PUBLISH_FAILED",
                    format!("publish to {} failed ({})", message.channel, kind(&e)),
                ));
            }
        };
        Ok(PublishResult {
            id: id.map(str::to_owned).or_else(|| position.clone()).unwrap_or_default(),
            channel: message.channel.to_owned(),
            provider: "redis",
            acknowledgement: ACK,
            position,
        })
    }

    pub(crate) async fn subscribe(&self, subscription: Subscription, on: OnMessage) -> Result<SubscriptionHandle, DispatchError> {
        create_group(&self.client, &subscription.channel, &subscription.group, self.create_streams).await?;
        let delayed = !subscription.retry_tiers.is_empty();
        let mut streams = vec![subscription.channel.clone()];
        if delayed {
            // the group also reads its retry stream, always created: it belongs to the group
            let retry_stream = redis_retry_stream(&subscription.channel, &subscription.group);
            create_group(&self.client, &retry_stream, &subscription.group, true).await?;
            streams.push(retry_stream);
        }
        let concurrency = subscription.concurrency.max(1);
        let permits = Arc::new(Semaphore::new(concurrency as usize));
        let running = Arc::new(AtomicBool::new(true));
        let wake = Arc::new(Notify::new());
        let reader = Reader {
            client: Arc::clone(&self.client),
            consumer: self.consumer.clone(),
            channel: subscription.channel.clone(),
            group: subscription.group.clone(),
            streams,
            batch: subscription.batch_size.max(1),
            min_idle: self.min_idle,
            block: self.block,
            permits: Arc::clone(&permits),
            running: Arc::clone(&running),
            wake: Arc::clone(&wake),
            create_streams: self.create_streams,
            logger: Arc::clone(&subscription.logger),
            on,
        };
        let mut tasks = vec![tokio::spawn(reader.run())];
        if delayed {
            let mover = Mover {
                client: Arc::clone(&self.client),
                delayed_key: redis_delayed_key(&subscription.channel, &subscription.group),
                retry_stream: redis_retry_stream(&subscription.channel, &subscription.group),
                max_length: self.max_length,
                running: Arc::clone(&running),
            };
            tasks.push(tokio::spawn(mover.run()));
        }
        Ok(SubscriptionHandle::new(running, wake, permits, concurrency, tasks))
    }

    pub(crate) async fn ack(&self, stream: &str, group: &str, entry: &str) -> Result<(), DispatchError> {
        self.client
            .command(&[b"XACK", stream.as_bytes(), group.as_bytes(), entry.as_bytes()])
            .await
            .map(|_| ())
            .map_err(|e| DispatchError::new("PSO_DISPATCH_ACK_FAILED", format!("the acknowledgement failed ({})", kind(&e))))
    }

    #[allow(clippy::too_many_arguments, reason = "the parts of one stream entry, kept apart to avoid copying the body")]
    pub(crate) async fn retry_later(
        &self,
        channel: &str,
        stream: &str,
        group: &str,
        entry: &str,
        key: Option<&str>,
        body: &[u8],
        headers: &Headers,
        delay_ms: u64,
    ) -> Result<(), DispatchError> {
        let envelope = std::str::from_utf8(body).map_err(|_| DispatchError::new("PSO_DISPATCH_RETRY", "the message is not UTF-8"))?;
        let id = Uuid::new_v4().map_err(|_| DispatchError::new("PSO_DISPATCH_RETRY", "the system random generator is unavailable"))?;
        let mut member = vec![Value::from(id.to_string()), Value::from("envelope"), Value::from(envelope)];
        if let Some(key) = key {
            member.push(Value::from("key"));
            member.push(Value::from(key));
        }
        for (name, value) in headers {
            member.push(Value::from(format!("h:{name}")));
            member.push(Value::from(value.as_str()));
        }
        let member = Value::Array(member).to_json_string();
        let due = (now_ms() + delay_ms).to_string();
        let delayed_key = redis_delayed_key(channel, group);
        let args: [&[u8]; 9] = [
            b"EVAL",
            SCHEDULE.as_bytes(),
            b"2",
            delayed_key.as_bytes(),
            stream.as_bytes(),
            due.as_bytes(),
            member.as_bytes(),
            group.as_bytes(),
            entry.as_bytes(),
        ];
        self.client
            .command(&args)
            .await
            .map(|_| ())
            .map_err(|e| DispatchError::new("PSO_DISPATCH_RETRY", format!("scheduling the retry failed ({})", kind(&e))))
    }

    pub(crate) async fn health(&self) -> Health {
        match self.client.command(&[b"PING"]).await {
            Ok(_) => Health { up: true, detail: "PING answered".to_owned() },
            Err(e) => Health { up: false, detail: format!("PING failed ({})", kind(&e)) },
        }
    }

    pub(crate) async fn consumer_backlog(&self, channel: &str, group: &str) -> Result<(Option<i64>, Option<i64>), DispatchError> {
        let reply = self
            .client
            .command(&[b"XINFO", b"GROUPS", channel.as_bytes()])
            .await
            .map_err(|e| DispatchError::new("PSO_DISPATCH_BACKLOG", format!("XINFO GROUPS failed ({})", kind(&e))))?;
        for info in reply.as_array().unwrap_or_default() {
            let fields = info.as_array().unwrap_or_default();
            let field = |name: &str| fields.chunks(2).find(|p| p.first().and_then(Reply::as_text) == Some(name)).and_then(|p| p.get(1));
            if field("name").and_then(Reply::as_text) == Some(group) {
                return Ok((field("lag").and_then(Reply::as_i64), field("pending").and_then(Reply::as_i64)));
            }
        }
        Err(DispatchError::new("PSO_DISPATCH_GROUP_MISSING", "the consumer group does not exist on the stream"))
    }

    pub(crate) async fn dead_letter_depth(&self, dead_letter_channel: &str) -> Result<i64, DispatchError> {
        self.client
            .command(&[b"XLEN", dead_letter_channel.as_bytes()])
            .await
            .map(|r| r.as_i64().unwrap_or(0))
            .map_err(|e| DispatchError::new("PSO_DISPATCH_BACKLOG", format!("XLEN failed ({})", kind(&e))))
    }

    pub(crate) fn close(&self) {
        self.client.close();
    }
}

/// The reading loop of one subscription, on a connection of its own (a blocking read would stall every other command).
struct Reader {
    client: Arc<Client>,
    consumer: String,
    channel: String,
    group: String,
    streams: Vec<String>,
    batch: u32,
    min_idle: Duration,
    block: Duration,
    permits: Arc<Semaphore>,
    running: Arc<AtomicBool>,
    wake: Arc<Notify>,
    create_streams: bool,
    logger: Arc<Logger>,
    on: OnMessage,
}

/// A stream entry: its id and its fields.
type Entry = (String, Vec<(String, Vec<u8>)>);

/// One entry: `[id, [field, value, ...]]` (fields are Nil for an entry deleted while it was pending).
fn entry_of(reply: &Reply) -> Option<Entry> {
    let parts = reply.as_array()?;
    let id = parts.first()?.as_text()?.to_owned();
    let fields = parts.get(1)?.as_array()?;
    let pairs = fields.chunks(2).filter_map(|p| Some((p.first()?.as_text()?.to_owned(), p.get(1)?.as_bytes()?.to_vec()))).collect();
    Some((id, pairs))
}

impl Reader {
    async fn run(self) {
        let mut connection: Option<Connection> = None;
        let mut last_claim: Option<Instant> = None;
        let mut reported = false;
        while self.running.load(Ordering::SeqCst) {
            let free = self.permits.available_permits();
            if free == 0 {
                // every permit is held: wait for a handler to finish (or for stop)
                tokio::select! {
                    permit = self.permits.acquire() => drop(permit),
                    () = self.wake.notified() => {}
                }
                continue;
            }
            let count = u32::try_from(free).unwrap_or(u32::MAX).min(self.batch);
            let mut conn = match connection.take() {
                Some(c) if !c.is_broken() => c,
                _ => {
                    let Ok(c) = self.client.dedicated().await else {
                        self.pause().await;
                        continue;
                    };
                    c
                }
            };
            let claim_every = (self.min_idle / 2).max(Duration::from_millis(500));
            if last_claim.is_none_or(|t| t.elapsed() > claim_every) {
                last_claim = Some(Instant::now());
                for stream in &self.streams {
                    if self.claim(&mut conn, stream, count).await.is_err() {
                        break;
                    }
                }
                if self.permits.available_permits() == 0 {
                    connection = Some(conn);
                    continue;
                }
            }
            if conn.is_broken() {
                self.pause().await;
                continue;
            }
            let read = self.read(&mut conn, count).await;
            if let Err(e) = read
                && self.running.load(Ordering::SeqCst)
                && !(e.is_server("NOGROUP") && self.recreate(&mut reported).await)
            {
                self.pause().await;
            }
            connection = Some(conn);
        }
    }

    /// Redis lost the group (it restarted without its data, failed over to an empty replica, or the stream was deleted): every read fails
    /// from then on. The groups are created again from the start of the stream, so what was published meanwhile is still delivered.
    async fn recreate(&self, reported: &mut bool) -> bool {
        let mut created = false;
        for stream in &self.streams {
            match create_group(&self.client, stream, &self.group, self.create_streams || *stream != self.channel).await {
                Ok(new) => created |= new,
                Err(e) => {
                    if !*reported {
                        *reported = true;
                        self.logger.error(
                            LOG,
                            "the consumer group does not exist in Redis any more and cannot be created again yet; nothing is consumed until it is",
                            &[
                                ("channel", Value::from(self.channel.as_str())),
                                ("group", Value::from(self.group.as_str())),
                                ("error", Value::from(e.code)),
                            ],
                        );
                    }
                    return false;
                }
            }
        }
        *reported = false;
        if created {
            self.logger.warn(
                LOG,
                "the consumer group did not exist in Redis any more and was created again: Redis lost its data or the stream was deleted, and events that were not consumed before that are lost",
                &[("channel", Value::from(self.channel.as_str())), ("group", Value::from(self.group.as_str()))],
            );
        }
        true
    }

    async fn pause(&self) {
        tokio::select! {
            () = tokio::time::sleep(Duration::from_millis(500)) => {}
            () = self.wake.notified() => {}
        }
    }

    async fn claim(&self, conn: &mut Connection, stream: &str, count: u32) -> Result<(), RedisError> {
        let idle = self.min_idle.as_millis().to_string();
        let count = count.to_string();
        let args: [&[u8]; 8] = [
            b"XAUTOCLAIM",
            stream.as_bytes(),
            self.group.as_bytes(),
            self.consumer.as_bytes(),
            idle.as_bytes(),
            b"0-0",
            b"COUNT",
            count.as_bytes(),
        ];
        let reply = conn.command(&args).await?;
        let entries = reply.as_array().and_then(|r| r.get(1)).and_then(Reply::as_array).unwrap_or_default().to_vec();
        for entry in &entries {
            if let Some((id, fields)) = entry_of(entry)
                && !fields.is_empty()
            {
                self.dispatch(stream, id, fields).await;
            }
        }
        Ok(())
    }

    async fn read(&self, conn: &mut Connection, count: u32) -> Result<(), RedisError> {
        let count = count.to_string();
        let block = self.block.as_millis().to_string();
        let mut args: Vec<&[u8]> = vec![
            b"XREADGROUP",
            b"GROUP",
            self.group.as_bytes(),
            self.consumer.as_bytes(),
            b"COUNT",
            count.as_bytes(),
            b"BLOCK",
            block.as_bytes(),
            b"STREAMS",
        ];
        for stream in &self.streams {
            args.push(stream.as_bytes());
        }
        args.extend(std::iter::repeat_n(b">".as_slice(), self.streams.len()));
        let reply = conn.command_within(&args, self.block + Duration::from_secs(5)).await?;
        for stream_reply in reply.as_array().unwrap_or_default() {
            let Some(parts) = stream_reply.as_array() else { continue };
            let Some(name) = parts.first().and_then(Reply::as_text).map(str::to_owned) else { continue };
            for entry in parts.get(1).and_then(Reply::as_array).unwrap_or_default() {
                if let Some((id, fields)) = entry_of(entry) {
                    self.dispatch(&name, id, fields).await;
                }
            }
        }
        Ok(())
    }

    async fn dispatch(&self, stream: &str, entry: String, fields: Vec<(String, Vec<u8>)>) {
        let Ok(permit) = Arc::clone(&self.permits).acquire_owned().await else { return };
        let mut body = Vec::new();
        let mut key = None;
        let mut headers = Headers::new();
        for (name, value) in fields {
            if name == "envelope" {
                body = value;
            } else if name == "key" {
                key = Some(String::from_utf8_lossy(&value).into_owned());
            } else if let Some(header) = name.strip_prefix("h:") {
                headers.insert(header.to_owned(), String::from_utf8_lossy(&value).into_owned());
            }
        }
        let delivery = Delivery {
            channel: self.channel.clone(),
            body,
            headers,
            token: Token::Redis { stream: stream.to_owned(), group: self.group.clone(), entry, key },
        };
        let on = Arc::clone(&self.on);
        tokio::spawn(async move {
            on(delivery).await;
            drop(permit);
        });
    }
}

/// Moves due retries into the retry stream about every 250 ms (several movers in parallel are safe: each member moves once).
struct Mover {
    client: Arc<Client>,
    delayed_key: String,
    retry_stream: String,
    max_length: u64,
    running: Arc<AtomicBool>,
}

impl Mover {
    async fn run(self) {
        let max = self.max_length.to_string();
        while self.running.load(Ordering::SeqCst) {
            loop {
                let now = now_ms().to_string();
                let args: [&[u8]; 8] = [
                    b"EVAL",
                    MOVE.as_bytes(),
                    b"2",
                    self.delayed_key.as_bytes(),
                    self.retry_stream.as_bytes(),
                    now.as_bytes(),
                    b"100",
                    max.as_bytes(),
                ];
                match self.client.command(&args).await.map(|r| r.as_i64().unwrap_or(0)) {
                    Ok(moved) if moved >= 100 => {}
                    _ => break,
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }
}
