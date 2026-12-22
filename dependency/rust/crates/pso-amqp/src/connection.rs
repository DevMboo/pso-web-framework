//! One connection to a broker and its channels.
//!
//! A reader task owns the read side: it routes each frame to its channel (a reply to the call waiting on it, a publisher confirm,
//! a delivery to its consumer) and answers what the broker asks (`channel.close`, `channel.flow`, `connection.close`). Writes go
//! through one lock, so the frames of one message are never interleaved with another message on the same connection. When the
//! connection breaks, every waiting call fails at once with the reason, and every consumer's delivery stream ends.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard, PoisonError, Weak};
use std::time::{Duration, Instant};

use pso_http::tls::{ClientStream, ConnectError};
use tokio::io::{AsyncReadExt, AsyncWriteExt, ReadHalf, WriteHalf};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::wire::{
    self, CLASS_BASIC, ContentHeader, FRAME_BODY, FRAME_HEADER, FRAME_HEARTBEAT, FRAME_METHOD, FRAME_OVERHEAD, FieldValue, Frame, Limits,
    Method, PROTOCOL_HEADER, Properties, Table,
};
use crate::{AmqpError, AmqpUrl};

/// How connections are made and how long a call may take.
#[derive(Clone, Debug)]
pub struct Options {
    /// The deadline of the TCP connection, TLS handshake and AMQP handshake together.
    pub connect_timeout: Duration,
    /// The deadline of a call that waits for the broker's reply (a declare, a consume, a channel open).
    pub rpc_timeout: Duration,
    /// The heartbeat interval asked for, in seconds (0: none); `?heartbeat=` in the URL takes precedence.
    pub heartbeat: u16,
    /// A private certificate authority for `amqps://` (otherwise `SSL_CERT_FILE` or the system bundle).
    pub ca_file: Option<PathBuf>,
    /// The setting that names `ca_file`, for messages (`PSO_DISPATCH_RABBITMQ_CA_FILE`).
    pub ca_setting: &'static str,
    /// The name the management interface shows for the connection (the service name).
    pub connection_name: Option<String>,
    /// What may be read.
    pub limits: Limits,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            connect_timeout: Duration::from_secs(10),
            rpc_timeout: Duration::from_secs(10),
            heartbeat: 15,
            ca_file: None,
            ca_setting: "the RabbitMQ CA file",
            connection_name: None,
            limits: Limits::default(),
        }
    }
}

/// What the broker answered to a publish.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Confirm {
    /// Routed to at least one queue and accepted (persisted, for a persistent message on a durable queue).
    Ack,
    /// Accepted by no queue: a `mandatory` message with no queue bound for its routing key (`basic.return`).
    Returned,
    /// Refused by the broker (`basic.nack`: an internal error).
    Nack,
}

/// One message from a consumer.
#[derive(Clone, Debug, PartialEq)]
pub struct Delivery {
    /// The tag to acknowledge it with (on the channel that delivered it).
    pub delivery_tag: u64,
    /// Whether it was delivered before and not acknowledged.
    pub redelivered: bool,
    /// The exchange it was published to.
    pub exchange: String,
    /// The routing key it was published with.
    pub routing_key: String,
    /// Its properties.
    pub properties: Properties,
    /// Its body.
    pub body: Vec<u8>,
}

fn lock<T>(m: &StdMutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

fn connect_error(e: ConnectError) -> AmqpError {
    match e {
        ConnectError::Unavailable(m) => AmqpError::Unavailable(m),
        ConnectError::Tls(m) => AmqpError::Tls(m),
    }
}

fn io_error(e: &std::io::Error) -> AmqpError {
    AmqpError::Unavailable(e.kind().to_string())
}

// ------------------------------------------------------------------------------------------------------------------------- state

struct Confirms {
    enabled: bool,
    next: u64,
    pending: BTreeMap<u64, oneshot::Sender<Confirm>>,
    returned: bool,
}

struct Incoming {
    method: Method,
    header: Option<ContentHeader>,
    body: Vec<u8>,
}

struct ChannelState {
    id: u16,
    reply: StdMutex<Option<oneshot::Sender<Result<Method, AmqpError>>>>,
    confirms: StdMutex<Confirms>,
    incoming: StdMutex<Option<Incoming>>,
    consumers: StdMutex<HashMap<String, mpsc::UnboundedSender<Delivery>>>,
    closed: StdMutex<Option<AmqpError>>,
}

impl ChannelState {
    fn new(id: u16) -> ChannelState {
        ChannelState {
            id,
            reply: StdMutex::new(None),
            confirms: StdMutex::new(Confirms { enabled: false, next: 1, pending: BTreeMap::new(), returned: false }),
            incoming: StdMutex::new(None),
            consumers: StdMutex::new(HashMap::new()),
            closed: StdMutex::new(None),
        }
    }

    fn closed(&self) -> Option<AmqpError> {
        lock(&self.closed).clone()
    }

    /// Ends the channel: the waiting call gets `why`, waiting publishes fail, consumers' streams end.
    fn fail(&self, why: &AmqpError) {
        let mut closed = lock(&self.closed);
        if closed.is_none() {
            *closed = Some(why.clone());
        }
        drop(closed);
        if let Some(reply) = lock(&self.reply).take() {
            let _ = reply.send(Err(why.clone()));
        }
        lock(&self.confirms).pending.clear();
        lock(&self.consumers).clear();
        lock(&self.incoming).take();
    }

    fn confirm(&self, tag: u64, multiple: bool, ack: bool) {
        let mut c = lock(&self.confirms);
        let tags: Vec<u64> = if multiple { c.pending.range(..=tag).map(|(k, _)| *k).collect() } else { vec![tag] };
        let returned = std::mem::take(&mut c.returned);
        for t in tags {
            if let Some(tx) = c.pending.remove(&t) {
                let outcome = match (ack, returned) {
                    (true, true) => Confirm::Returned,
                    (true, false) => Confirm::Ack,
                    (false, _) => Confirm::Nack,
                };
                let _ = tx.send(outcome);
            }
        }
    }
}

struct Shared {
    writer: Mutex<WriteHalf<ClientStream>>,
    channels: StdMutex<HashMap<u16, Arc<ChannelState>>>,
    next_channel: StdMutex<u16>,
    channel_max: u16,
    frame_max: usize,
    limits: Limits,
    rpc_timeout: Duration,
    closed: StdMutex<Option<String>>,
    close_reply: StdMutex<Option<oneshot::Sender<()>>>,
    blocked: AtomicBool,
    last_write: StdMutex<Instant>,
    tasks: StdMutex<Vec<JoinHandle<()>>>,
    consumer_tags: AtomicU64,
    encrypted: bool,
}

impl Drop for Shared {
    fn drop(&mut self) {
        for task in lock(&self.tasks).drain(..) {
            task.abort();
        }
    }
}

impl Shared {
    fn closed(&self) -> Option<String> {
        lock(&self.closed).clone()
    }

    /// Marks the connection closed and ends every channel with the reason.
    fn shut(&self, why: &str) {
        {
            let mut closed = lock(&self.closed);
            if closed.is_some() {
                return;
            }
            *closed = Some(why.to_owned());
        }
        let channels: Vec<Arc<ChannelState>> = lock(&self.channels).drain().map(|(_, c)| c).collect();
        for c in channels {
            c.fail(&AmqpError::ConnectionClosed(why.to_owned()));
        }
        if let Some(tx) = lock(&self.close_reply).take() {
            let _ = tx.send(());
        }
    }

    /// Writes frames as one unit (the frames of one message stay together).
    async fn send(&self, frames: &[Vec<u8>]) -> Result<(), AmqpError> {
        if let Some(why) = self.closed() {
            return Err(AmqpError::ConnectionClosed(why));
        }
        let mut writer = self.writer.lock().await;
        let write = async {
            for frame in frames {
                writer.write_all(frame).await?;
            }
            writer.flush().await
        };
        match tokio::time::timeout(self.rpc_timeout, write).await {
            Ok(Ok(())) => {
                *lock(&self.last_write) = Instant::now();
                Ok(())
            }
            Ok(Err(e)) => {
                drop(writer);
                self.shut("the connection broke while writing");
                Err(io_error(&e))
            }
            Err(_) => {
                drop(writer);
                // part of a frame may be on the wire: the connection cannot be used again
                self.shut("a write did not complete in time");
                Err(AmqpError::Timeout)
            }
        }
    }

    async fn send_method(&self, channel: u16, method: &Method) -> Result<(), AmqpError> {
        self.send(&[wire::encode_frame(FRAME_METHOD, channel, &method.encode()?)?]).await
    }

    fn channel(&self, id: u16) -> Option<Arc<ChannelState>> {
        lock(&self.channels).get(&id).cloned()
    }
}

// ------------------------------------------------------------------------------------------------------------------------- reader

async fn read_frame(reader: &mut (impl AsyncReadExt + Unpin), buf: &mut Vec<u8>, limits: &Limits) -> Result<Frame, AmqpError> {
    loop {
        if let Some((frame, used)) = wire::decode_frame(buf, limits.max_frame)? {
            buf.drain(..used);
            return Ok(frame);
        }
        let n = reader.read_buf(buf).await.map_err(|e| io_error(&e))?;
        if n == 0 {
            return Err(AmqpError::ConnectionClosed("the broker closed the connection".to_owned()));
        }
    }
}

async fn run_reader(shared: Weak<Shared>, mut reader: ReadHalf<ClientStream>, mut buf: Vec<u8>, limits: Limits, heartbeat: u16) {
    // two missed heartbeats end the connection (the broker sends one every interval when it has nothing else to send)
    let silence = if heartbeat == 0 { None } else { Some(Duration::from_secs(u64::from(heartbeat) * 2)) };
    loop {
        let next = match silence {
            Some(limit) => match tokio::time::timeout(limit, read_frame(&mut reader, &mut buf, &limits)).await {
                Ok(r) => r,
                Err(_) => Err(AmqpError::ConnectionClosed("no heartbeat from the broker".to_owned())),
            },
            None => read_frame(&mut reader, &mut buf, &limits).await,
        };
        let Some(shared) = shared.upgrade() else { return };
        match next {
            Ok(frame) => {
                if let Err(e) = route(&shared, frame).await {
                    shared.shut(&e.to_string());
                    return;
                }
            }
            Err(e) => {
                let why = match e {
                    AmqpError::ConnectionClosed(m) => m,
                    other => other.to_string(),
                };
                shared.shut(&why);
                return;
            }
        }
    }
}

async fn route(shared: &Arc<Shared>, frame: Frame) -> Result<(), AmqpError> {
    if frame.kind == FRAME_HEARTBEAT {
        return Ok(());
    }
    if frame.channel == 0 {
        if frame.kind != FRAME_METHOD {
            return Err(AmqpError::Protocol("content on channel 0".to_owned()));
        }
        match Method::decode(&frame.payload, &shared.limits)? {
            Method::ConnectionClose { code, text, .. } => {
                let _ = shared.send_method(0, &Method::ConnectionCloseOk).await;
                shared.shut(&format!("{code} {text}"));
            }
            Method::ConnectionCloseOk => shared.shut("closed by the client"),
            Method::ConnectionBlocked { .. } => shared.blocked.store(true, Ordering::SeqCst),
            Method::ConnectionUnblocked => shared.blocked.store(false, Ordering::SeqCst),
            other => return Err(AmqpError::Protocol(format!("unexpected {:?} on channel 0", other.ids()))),
        }
        return Ok(());
    }
    let Some(channel) = shared.channel(frame.channel) else { return Ok(()) };
    match frame.kind {
        FRAME_METHOD => {
            let method = Method::decode(&frame.payload, &shared.limits)?;
            if method.has_content() {
                *lock(&channel.incoming) = Some(Incoming { method, header: None, body: Vec::new() });
                return Ok(());
            }
            channel_method(shared, &channel, method).await;
        }
        FRAME_HEADER => {
            let header = ContentHeader::decode(&frame.payload, &shared.limits)?;
            if header.body_size > shared.limits.max_body {
                return Err(AmqpError::Protocol(format!("a message of {} bytes is larger than the limit", header.body_size)));
            }
            let complete = {
                let mut incoming = lock(&channel.incoming);
                let Some(current) = incoming.as_mut() else {
                    return Err(AmqpError::Protocol("a content header without a method".to_owned()));
                };
                let done = header.body_size == 0;
                current.header = Some(header);
                if done { incoming.take() } else { None }
            };
            if let Some(done) = complete {
                content(&channel, done);
            }
        }
        FRAME_BODY => {
            let complete = {
                let mut incoming = lock(&channel.incoming);
                let Some(current) = incoming.as_mut() else { return Err(AmqpError::Protocol("a body without a method".to_owned())) };
                let Some(size) = current.header.as_ref().map(|h| h.body_size) else {
                    return Err(AmqpError::Protocol("a body before its content header".to_owned()));
                };
                current.body.extend_from_slice(&frame.payload);
                let received = u64::try_from(current.body.len()).unwrap_or(u64::MAX);
                if received > size {
                    return Err(AmqpError::Protocol("a body longer than its content header says".to_owned()));
                }
                if received == size { incoming.take() } else { None }
            };
            if let Some(done) = complete {
                content(&channel, done);
            }
        }
        _ => return Err(AmqpError::Protocol("an unexpected frame".to_owned())),
    }
    Ok(())
}

/// A method on a channel that has no content.
async fn channel_method(shared: &Arc<Shared>, channel: &Arc<ChannelState>, method: Method) {
    match method {
        Method::BasicAck { delivery_tag, multiple } => channel.confirm(delivery_tag, multiple, true),
        Method::BasicNack { delivery_tag, multiple, .. } => channel.confirm(delivery_tag, multiple, false),
        Method::ChannelClose { code, text, .. } => {
            lock(&shared.channels).remove(&channel.id);
            let _ = shared.send_method(channel.id, &Method::ChannelCloseOk).await;
            channel.fail(&AmqpError::ChannelClosed { code, text });
        }
        Method::ChannelFlow { active } => {
            let _ = shared.send_method(channel.id, &Method::ChannelFlowOk { active }).await;
        }
        Method::BasicCancel { consumer_tag, no_wait } => {
            // the broker cancelled the consumer (its queue was deleted): its delivery stream ends
            lock(&channel.consumers).remove(&consumer_tag);
            if !no_wait {
                let _ = shared.send_method(channel.id, &Method::BasicCancelOk { consumer_tag }).await;
            }
        }
        reply => {
            if let Some(tx) = lock(&channel.reply).take() {
                let _ = tx.send(Ok(reply));
            }
        }
    }
}

/// A complete message: a delivery for its consumer, or the return of a mandatory publish.
fn content(channel: &ChannelState, incoming: Incoming) {
    let Some(header) = incoming.header else { return };
    match incoming.method {
        Method::BasicDeliver { consumer_tag, delivery_tag, redelivered, exchange, routing_key } => {
            let consumers = lock(&channel.consumers);
            if let Some(tx) = consumers.get(&consumer_tag) {
                let _ = tx.send(Delivery {
                    delivery_tag,
                    redelivered,
                    exchange,
                    routing_key,
                    properties: header.properties,
                    body: incoming.body,
                });
            }
        }
        Method::BasicReturn { .. } => lock(&channel.confirms).returned = true,
        _ => {}
    }
}

// ------------------------------------------------------------------------------------------------------------------------- connect

fn client_properties(name: Option<&str>) -> Table {
    let capabilities = vec![
        ("publisher_confirms".to_owned(), FieldValue::Bool(true)),
        ("consumer_cancel_notify".to_owned(), FieldValue::Bool(true)),
        ("basic.nack".to_owned(), FieldValue::Bool(true)),
        ("connection.blocked".to_owned(), FieldValue::Bool(true)),
        ("authentication_failure_close".to_owned(), FieldValue::Bool(true)),
    ];
    let mut properties = vec![
        ("product".to_owned(), wire::text("PSO")),
        ("platform".to_owned(), wire::text("Rust")),
        ("version".to_owned(), wire::text(env!("CARGO_PKG_VERSION"))),
        ("capabilities".to_owned(), FieldValue::Table(capabilities)),
    ];
    if let Some(name) = name {
        properties.push(("connection_name".to_owned(), wire::text(name)));
    }
    properties
}

async fn expect_method(stream: &mut ClientStream, buf: &mut Vec<u8>, limits: &Limits, step: &str) -> Result<Method, AmqpError> {
    loop {
        let frame = match read_frame(stream, buf, limits).await {
            Ok(f) => f,
            // with authentication_failure_close the broker says why; an older one just closes the socket
            Err(AmqpError::ConnectionClosed(_)) => {
                return Err(AmqpError::Auth(format!(
                    "the broker closed the connection during {step} (wrong credentials or virtual host?)"
                )));
            }
            Err(e) => return Err(e),
        };
        match frame.kind {
            FRAME_HEARTBEAT => {}
            FRAME_METHOD if frame.channel == 0 => {
                return match Method::decode(&frame.payload, limits)? {
                    Method::ConnectionClose { code, text, .. } => Err(AmqpError::Auth(format!("{code} {text}"))),
                    m => Ok(m),
                };
            }
            _ => return Err(AmqpError::Protocol(format!("an unexpected frame during {step}"))),
        }
    }
}

/// The negotiated value of a limit where 0 means "none": the smaller of the two that are set.
fn negotiate<T: Ord + Copy + Default>(server: T, client: T) -> T {
    let zero = T::default();
    match (server == zero, client == zero) {
        (true, _) => client,
        (_, true) => server,
        _ => server.min(client),
    }
}

/// One connection.
#[derive(Clone)]
pub struct Connection {
    shared: Arc<Shared>,
}

impl std::fmt::Debug for Connection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Connection").field("tls", &self.shared.encrypted).field("closed", &self.shared.closed()).finish_non_exhaustive()
    }
}

impl Connection {
    /// Connects, authenticates (`PLAIN`), tunes and opens the virtual host, within `options.connect_timeout`.
    ///
    /// # Errors
    /// [`AmqpError::Unavailable`], [`AmqpError::Tls`], [`AmqpError::Auth`], [`AmqpError::Protocol`] or [`AmqpError::Timeout`].
    pub async fn connect(url: &AmqpUrl, options: &Options) -> Result<Connection, AmqpError> {
        tokio::time::timeout(options.connect_timeout, Connection::open(url, options)).await.map_err(|_| AmqpError::Timeout)?
    }

    async fn open(url: &AmqpUrl, options: &Options) -> Result<Connection, AmqpError> {
        let mut stream = ClientStream::connect(&url.host, url.port, url.tls, options.ca_file.as_deref(), options.ca_setting)
            .await
            .map_err(connect_error)?;
        let encrypted = stream.is_tls();
        let limits = options.limits;
        let mut buf = Vec::with_capacity(16 * 1024);
        stream.write_all(PROTOCOL_HEADER).await.map_err(|e| io_error(&e))?;
        let Method::ConnectionStart { mechanisms, .. } = expect_method(&mut stream, &mut buf, &limits, "the handshake").await? else {
            return Err(AmqpError::Protocol("the broker did not start the AMQP 0-9-1 handshake".to_owned()));
        };
        if !String::from_utf8_lossy(&mechanisms).split(' ').any(|m| m == "PLAIN") {
            return Err(AmqpError::Auth("the broker does not offer PLAIN authentication".to_owned()));
        }
        let mut response = vec![0u8];
        response.extend_from_slice(url.username.as_bytes());
        response.push(0);
        response.extend_from_slice(url.password().as_bytes());
        let start_ok = Method::ConnectionStartOk {
            properties: client_properties(options.connection_name.as_deref()),
            mechanism: "PLAIN".to_owned(),
            response,
            locale: "en_US".to_owned(),
        };
        write_method(&mut stream, &start_ok).await?;
        let Method::ConnectionTune { channel_max, frame_max, heartbeat } =
            expect_method(&mut stream, &mut buf, &limits, "authentication").await?
        else {
            return Err(AmqpError::Protocol("the broker did not tune the connection".to_owned()));
        };
        let wanted_frame = u32::try_from(limits.max_frame).unwrap_or(u32::MAX);
        let frame_max = negotiate(frame_max, wanted_frame);
        let channel_max = negotiate(channel_max, 2047);
        let heartbeat = negotiate(heartbeat, url.heartbeat.unwrap_or(options.heartbeat));
        write_method(&mut stream, &Method::ConnectionTuneOk { channel_max, frame_max, heartbeat }).await?;
        write_method(&mut stream, &Method::ConnectionOpen { vhost: url.vhost.clone() }).await?;
        match expect_method(&mut stream, &mut buf, &limits, "opening the virtual host").await? {
            Method::ConnectionOpenOk => {}
            other => return Err(AmqpError::Protocol(format!("unexpected {:?} instead of connection.open-ok", other.ids()))),
        }
        let frame_max = usize::try_from(frame_max).unwrap_or(limits.max_frame);
        let (reader, writer) = tokio::io::split(stream);
        let shared = Arc::new(Shared {
            writer: Mutex::new(writer),
            channels: StdMutex::new(HashMap::new()),
            next_channel: StdMutex::new(0),
            channel_max,
            frame_max,
            limits: Limits { max_frame: frame_max, ..limits },
            rpc_timeout: options.rpc_timeout,
            closed: StdMutex::new(None),
            close_reply: StdMutex::new(None),
            blocked: AtomicBool::new(false),
            last_write: StdMutex::new(Instant::now()),
            tasks: StdMutex::new(Vec::new()),
            consumer_tags: AtomicU64::new(0),
            encrypted,
        });
        let reader_task = tokio::spawn(run_reader(Arc::downgrade(&shared), reader, buf, shared.limits, heartbeat));
        lock(&shared.tasks).push(reader_task);
        if heartbeat > 0 {
            let beat = tokio::spawn(run_heartbeat(Arc::downgrade(&shared), heartbeat));
            lock(&shared.tasks).push(beat);
        }
        Ok(Connection { shared })
    }

    /// Whether the connection can no longer be used, and why.
    pub fn closed(&self) -> Option<String> {
        self.shared.closed()
    }

    /// Whether the broker stopped reading publishes (a memory or disk alarm): publishes wait until it resumes.
    pub fn is_blocked(&self) -> bool {
        self.shared.blocked.load(Ordering::SeqCst)
    }

    /// Opens a channel.
    ///
    /// # Errors
    /// [`AmqpError::ConnectionClosed`], [`AmqpError::Timeout`], or no free channel number.
    pub async fn channel(&self) -> Result<Channel, AmqpError> {
        if let Some(why) = self.shared.closed() {
            return Err(AmqpError::ConnectionClosed(why));
        }
        let state = {
            let mut channels = lock(&self.shared.channels);
            let mut next = lock(&self.shared.next_channel);
            let max = self.shared.channel_max.max(1);
            let mut id = None;
            for _ in 0..max {
                *next = if *next >= max { 1 } else { *next + 1 };
                if !channels.contains_key(&*next) {
                    id = Some(*next);
                    break;
                }
            }
            let id = id.ok_or_else(|| AmqpError::Protocol(format!("all {max} channels are in use")))?;
            let state = Arc::new(ChannelState::new(id));
            channels.insert(id, Arc::clone(&state));
            state
        };
        let channel = Channel { connection: self.clone(), state, rpc: Arc::new(Mutex::new(())), publishing: Arc::new(Mutex::new(())) };
        match channel.call(Method::ChannelOpen).await {
            Ok(Method::ChannelOpenOk) => Ok(channel),
            Ok(other) => Err(unexpected(&other, "channel.open-ok")),
            Err(e) => {
                lock(&self.shared.channels).remove(&channel.state.id);
                Err(e)
            }
        }
    }

    /// Closes the connection: the broker is told, every channel ends.
    pub async fn close(&self) {
        if self.shared.closed().is_some() {
            return;
        }
        let (tx, rx) = oneshot::channel();
        *lock(&self.shared.close_reply) = Some(tx);
        let close = Method::ConnectionClose { code: 200, text: "OK".to_owned(), class_id: 0, method_id: 0 };
        if self.shared.send_method(0, &close).await.is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(2), rx).await;
        }
        self.shared.shut("closed by the client");
        for task in lock(&self.shared.tasks).drain(..) {
            task.abort();
        }
    }
}

async fn write_method(stream: &mut ClientStream, method: &Method) -> Result<(), AmqpError> {
    let frame = wire::encode_frame(FRAME_METHOD, 0, &method.encode()?)?;
    stream.write_all(&frame).await.map_err(|e| io_error(&e))?;
    stream.flush().await.map_err(|e| io_error(&e))
}

async fn run_heartbeat(shared: Weak<Shared>, heartbeat: u16) {
    let every = Duration::from_secs(u64::from(heartbeat)) / 2;
    loop {
        tokio::time::sleep(every).await;
        let Some(shared) = shared.upgrade() else { return };
        if shared.closed().is_some() {
            return;
        }
        let idle = lock(&shared.last_write).elapsed();
        if idle >= every {
            let _ = shared.send(&[vec![FRAME_HEARTBEAT, 0, 0, 0, 0, 0, 0, wire::FRAME_END]]).await;
        }
    }
}

fn unexpected(method: &Method, wanted: &str) -> AmqpError {
    AmqpError::Protocol(format!("unexpected {:?} instead of {wanted}", method.ids()))
}

// ------------------------------------------------------------------------------------------------------------------------- channel

/// One channel: declares, publishes and consumes. Cheap to clone; every clone is the same channel.
#[derive(Clone)]
pub struct Channel {
    connection: Connection,
    state: Arc<ChannelState>,
    rpc: Arc<Mutex<()>>,
    publishing: Arc<Mutex<()>>,
}

impl std::fmt::Debug for Channel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Channel").field("id", &self.state.id).field("closed", &self.state.closed()).finish_non_exhaustive()
    }
}

impl Channel {
    /// Whether the channel can no longer be used, and why.
    pub fn closed(&self) -> Option<AmqpError> {
        self.state.closed().or_else(|| self.connection.closed().map(AmqpError::ConnectionClosed))
    }

    /// Sends a method and waits for the broker's reply. A call that gets no reply in time leaves the connection in an unknown state,
    /// so the connection is closed.
    async fn call(&self, method: Method) -> Result<Method, AmqpError> {
        let _one = self.rpc.lock().await;
        if let Some(e) = self.closed() {
            return Err(e);
        }
        let (tx, rx) = oneshot::channel();
        *lock(&self.state.reply) = Some(tx);
        self.connection.shared.send_method(self.state.id, &method).await?;
        match tokio::time::timeout(self.connection.shared.rpc_timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err(self.closed().unwrap_or_else(|| AmqpError::ConnectionClosed("the channel ended".to_owned()))),
            Err(_) => {
                self.connection.shared.shut("the broker did not answer in time");
                Err(AmqpError::Timeout)
            }
        }
    }

    /// Asks the broker to confirm every publish of this channel.
    ///
    /// # Errors
    /// The broker's refusal or a closed channel.
    pub async fn confirm_select(&self) -> Result<(), AmqpError> {
        match self.call(Method::ConfirmSelect).await? {
            Method::ConfirmSelectOk => {
                lock(&self.state.confirms).enabled = true;
                Ok(())
            }
            other => Err(unexpected(&other, "confirm.select-ok")),
        }
    }

    /// At most `prefetch` unacknowledged deliveries on this channel.
    ///
    /// # Errors
    /// The broker's refusal or a closed channel.
    pub async fn qos(&self, prefetch: u16) -> Result<(), AmqpError> {
        match self.call(Method::BasicQos { prefetch_count: prefetch }).await? {
            Method::BasicQosOk => Ok(()),
            other => Err(unexpected(&other, "basic.qos-ok")),
        }
    }

    /// Declares a durable exchange of `kind` (`topic`).
    ///
    /// # Errors
    /// [`AmqpError::ChannelClosed`] when it exists with other settings (406), or a closed channel.
    pub async fn exchange_declare(&self, exchange: &str, kind: &str) -> Result<(), AmqpError> {
        let method = Method::ExchangeDeclare {
            exchange: exchange.to_owned(),
            kind: kind.to_owned(),
            passive: false,
            durable: true,
            auto_delete: false,
            internal: false,
            arguments: Vec::new(),
        };
        match self.call(method).await? {
            Method::ExchangeDeclareOk => Ok(()),
            other => Err(unexpected(&other, "exchange.declare-ok")),
        }
    }

    /// Declares a durable queue with `arguments`; returns the messages ready in it.
    ///
    /// # Errors
    /// [`AmqpError::ChannelClosed`] when it exists with other arguments (406), or a closed channel.
    pub async fn queue_declare(&self, queue: &str, arguments: Table) -> Result<u32, AmqpError> {
        self.declare_queue(queue, false, arguments).await
    }

    /// The messages ready in an existing queue. The broker closes the channel when the queue does not exist (404), so use a
    /// channel of its own.
    ///
    /// # Errors
    /// [`AmqpError::ChannelClosed`] with 404 when it does not exist.
    pub async fn queue_depth(&self, queue: &str) -> Result<u32, AmqpError> {
        self.declare_queue(queue, true, Vec::new()).await
    }

    async fn declare_queue(&self, queue: &str, passive: bool, arguments: Table) -> Result<u32, AmqpError> {
        let method =
            Method::QueueDeclare { queue: queue.to_owned(), passive, durable: true, exclusive: false, auto_delete: false, arguments };
        match self.call(method).await? {
            Method::QueueDeclareOk { message_count, .. } => Ok(message_count),
            other => Err(unexpected(&other, "queue.declare-ok")),
        }
    }

    /// Binds `queue` to `exchange` for `routing_key` (`#`: everything).
    ///
    /// # Errors
    /// The broker's refusal (404 when one of them does not exist), or a closed channel.
    pub async fn queue_bind(&self, queue: &str, exchange: &str, routing_key: &str) -> Result<(), AmqpError> {
        let method = Method::QueueBind {
            queue: queue.to_owned(),
            exchange: exchange.to_owned(),
            routing_key: routing_key.to_owned(),
            arguments: Vec::new(),
        };
        match self.call(method).await? {
            Method::QueueBindOk => Ok(()),
            other => Err(unexpected(&other, "queue.bind-ok")),
        }
    }

    /// Publishes one message and waits for the broker's confirm (needs [`Channel::confirm_select`]). Publishes of one channel are
    /// sent one at a time, so a `basic.return` always belongs to the message being confirmed.
    ///
    /// # Errors
    /// [`AmqpError::Timeout`] (the channel is closed: a late confirm cannot be matched), a closed channel or connection.
    pub async fn publish(
        &self,
        exchange: &str,
        routing_key: &str,
        mandatory: bool,
        properties: Properties,
        body: &[u8],
        timeout: Duration,
    ) -> Result<Confirm, AmqpError> {
        let _one = self.publishing.lock().await;
        if let Some(e) = self.closed() {
            return Err(e);
        }
        let shared = &self.connection.shared;
        let rx = {
            let mut c = lock(&self.state.confirms);
            if !c.enabled {
                return Err(AmqpError::Protocol("publisher confirms are not enabled on this channel".to_owned()));
            }
            let seq = c.next;
            c.next += 1;
            c.returned = false;
            let (tx, rx) = oneshot::channel();
            c.pending.insert(seq, tx);
            rx
        };
        let id = self.state.id;
        let method = Method::BasicPublish { exchange: exchange.to_owned(), routing_key: routing_key.to_owned(), mandatory };
        let header = ContentHeader { class_id: CLASS_BASIC, body_size: u64::try_from(body.len()).unwrap_or(u64::MAX), properties };
        let mut frames =
            vec![wire::encode_frame(FRAME_METHOD, id, &method.encode()?)?, wire::encode_frame(FRAME_HEADER, id, &header.encode()?)?];
        let chunk = shared.frame_max.saturating_sub(FRAME_OVERHEAD).max(1);
        for part in body.chunks(chunk) {
            frames.push(wire::encode_frame(FRAME_BODY, id, part)?);
        }
        shared.send(&frames).await?;
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(confirm)) => Ok(confirm),
            Ok(Err(_)) => Err(self.closed().unwrap_or_else(|| AmqpError::ConnectionClosed("the channel ended".to_owned()))),
            Err(_) => {
                self.abandon().await;
                Err(AmqpError::Timeout)
            }
        }
    }

    /// Starts a consumer on `queue` with manual acknowledgements; deliveries arrive on the returned stream until the consumer is
    /// cancelled or the channel ends.
    ///
    /// # Errors
    /// The broker's refusal (404 when the queue does not exist), or a closed channel.
    pub async fn consume(&self, queue: &str) -> Result<(String, mpsc::UnboundedReceiver<Delivery>), AmqpError> {
        let n = self.connection.shared.consumer_tags.fetch_add(1, Ordering::Relaxed);
        let tag = format!("pso-{}-{n}", self.state.id);
        let (tx, rx) = mpsc::unbounded_channel();
        lock(&self.state.consumers).insert(tag.clone(), tx);
        let method = Method::BasicConsume {
            queue: queue.to_owned(),
            consumer_tag: tag.clone(),
            no_ack: false,
            exclusive: false,
            arguments: Vec::new(),
        };
        match self.call(method).await {
            Ok(Method::BasicConsumeOk { .. }) => Ok((tag, rx)),
            Ok(other) => Err(unexpected(&other, "basic.consume-ok")),
            Err(e) => {
                lock(&self.state.consumers).remove(&tag);
                Err(e)
            }
        }
    }

    /// Stops a consumer: no new delivery; the ones being handled can still be acknowledged.
    ///
    /// # Errors
    /// A closed channel.
    pub async fn cancel(&self, consumer_tag: &str) -> Result<(), AmqpError> {
        let result = self.call(Method::BasicCancel { consumer_tag: consumer_tag.to_owned(), no_wait: false }).await;
        lock(&self.state.consumers).remove(consumer_tag);
        match result? {
            Method::BasicCancelOk { .. } => Ok(()),
            other => Err(unexpected(&other, "basic.cancel-ok")),
        }
    }

    /// Acknowledges a delivery: the broker forgets it.
    ///
    /// # Errors
    /// A closed channel (the broker then delivers the message again).
    pub async fn ack(&self, delivery_tag: u64) -> Result<(), AmqpError> {
        self.no_reply(Method::BasicAck { delivery_tag, multiple: false }).await
    }

    /// Releases a delivery: with `requeue`, the broker delivers it again.
    ///
    /// # Errors
    /// A closed channel (the broker then delivers the message again).
    pub async fn nack(&self, delivery_tag: u64, requeue: bool) -> Result<(), AmqpError> {
        self.no_reply(Method::BasicNack { delivery_tag, multiple: false, requeue }).await
    }

    async fn no_reply(&self, method: Method) -> Result<(), AmqpError> {
        if let Some(e) = self.closed() {
            return Err(e);
        }
        self.connection.shared.send_method(self.state.id, &method).await
    }

    /// Closes the channel; deliveries not acknowledged go back to their queues.
    pub async fn close(&self) {
        if self.closed().is_none() {
            let close = Method::ChannelClose { code: 200, text: "OK".to_owned(), class_id: 0, method_id: 0 };
            let _ = self.call(close).await;
        }
        lock(&self.connection.shared.channels).remove(&self.state.id);
        self.state.fail(&AmqpError::ConnectionClosed("the channel was closed by the client".to_owned()));
    }

    /// Gives the channel up without waiting (a publish whose confirm never came): the broker is told, the number is not reused soon.
    async fn abandon(&self) {
        lock(&self.connection.shared.channels).remove(&self.state.id);
        self.state.fail(&AmqpError::ConnectionClosed("the channel was given up after a timeout".to_owned()));
        let close = Method::ChannelClose { code: 200, text: "OK".to_owned(), class_id: 0, method_id: 0 };
        let _ = self.connection.shared.send_method(self.state.id, &close).await;
    }
}
